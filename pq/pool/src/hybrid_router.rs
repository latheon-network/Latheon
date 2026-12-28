//! The deposit router of V9 (`docs/pq-release-design.md` §3.4): an amount becomes hybrid notes of four pools
//! (descending denominations, each dividing the one before, e.g. 100, 50, 10, 1) in one transaction, as the V8
//! router (`contracts/LatheonDistributionPoolV8Native.sol`) does for V8 notes.
//!
//! Rules kept from V8: the canonical greedy split; at most 24 notes (V8: 32, see MAX_NOTES); `amount` must equal msg.value and the sum of
//! the notes, so the router keeps no balance (and has no way to receive the coin otherwise); no commitment twice
//! in one deposit (per part); any pool refusing a note reverts the whole deposit with the pool's reason.
//! Withdrawals go to each pool directly, one note per transaction (§3.5: a batch of hybrid proofs does not fit
//! one transaction), so the router has no `withdrawMany`.
//!
//! The four pool addresses are written by the deployment transaction (slots 0-3) and never change. A raw Stylus
//! program has no constructor, so the router reads the pools' denominations on every call and refuses to work
//! if they are not descending and dividing each other.
//!
//! Not reviewed, not audited, not deployed, not for real funds.
use crate::abi::*;
use crate::hash::D;
use crate::host::{Address, Host, Word};
use crate::hybrid;
use alloc::vec::Vec;

pub const POOL_COUNT: usize = 4;
/// At most 24 notes a deposit. Measured on local Nitro, 28 December 2026: with all four pools empty (the first
/// deposit of a pool costs 2.38 M L2 gas, later ones 1.26-1.28 M) 27 notes took 31.59 M of the 32 M a
/// transaction may use, 28 did not fit. 24 leaves about 4 M for later changes to the pool.
pub const MAX_NOTES: usize = 24;

pub mod sel {
    pub const DEPOSIT: [u8; 4] = [0x60, 0x36, 0x9a, 0x8b]; // deposit(uint256,uint256[],uint32[9][])
    pub const SPLIT: [u8; 4] = [0xdb, 0xce, 0xb0, 0x05]; // split(uint256) returns (uint256[4] counts, uint256 total)
    pub const POOLS: [u8; 4] = [0xac, 0x4a, 0xfa, 0x38]; // pools(uint256)
    pub const DENOMINATIONS: [u8; 4] = [0xf3, 0xce, 0x61, 0xad]; // denominations(uint256)
    pub const TOKEN: [u8; 4] = [0xfc, 0x0c, 0x54, 0x6a]; // token()
}

pub const EVENT_DISTRIBUTED: &[u8] = b"Distributed(address,uint256,uint256)";

type R = Result<Vec<u8>, Vec<u8>>;

fn fail<T>(msg: &str) -> Result<T, Vec<u8>> {
    Err(error(msg))
}

fn require(ok: bool, msg: &str) -> Result<(), Vec<u8>> {
    if ok { Ok(()) } else { fail(msg) }
}

fn word_u128(v: u128) -> Word {
    let mut w = [0u8; 32];
    put(&mut w, 16, &v.to_be_bytes());
    w
}

/// A uint256 that fits in 128 bits.
fn u128_of(w: &Word) -> Option<u128> {
    w.iter().take(16).all(|&b| b == 0).then(|| u128::from_be_bytes(take(w, 16)))
}

struct Pools {
    at: [Address; POOL_COUNT],
    denom: [u128; POOL_COUNT],
}

fn pools<H: Host>(h: &mut H) -> Result<Pools, Vec<u8>> {
    let mut at = [[0u8; 20]; POOL_COUNT];
    let mut denom = [0u128; POOL_COUNT];
    for i in 0..POOL_COUNT {
        at[i] = take(&h.load(&word_u64(i as u64)), 12);
        require(at[i] != [0; 20], "Not initialised")?;
        let ret = h.static_call(&at[i], &hybrid::sel::DENOMINATION).ok_or_else(|| error("Pool call failed"))?;
        let d = (ret.len() == 32).then(|| u128_of(&take(&ret, 0))).flatten();
        let d = d.ok_or_else(|| error("Pool call failed"))?;
        require(d > 0, "Zero denomination")?;
        if i > 0 {
            require(denom[i - 1] > d && denom[i - 1] % d == 0, "Denominations must be descending and divide each other")?;
        }
        denom[i] = d;
    }
    Ok(Pools { at, denom })
}

fn split(p: &Pools, amount: u128) -> Result<([usize; POOL_COUNT], usize), Vec<u8>> {
    require(amount > 0, "Zero amount")?;
    require(amount % p.denom[POOL_COUNT - 1] == 0, "Amount is not a multiple of the smallest denomination")?;
    let mut counts = [0usize; POOL_COUNT];
    let mut rest = amount;
    let mut total = 0usize;
    for i in 0..POOL_COUNT {
        let n = rest / p.denom[i];
        // More than MAX_NOTES notes is refused anyway; the cap keeps the count in a usize.
        counts[i] = n.min(MAX_NOTES as u128 + 1) as usize;
        rest -= n * p.denom[i];
        total += counts[i];
    }
    require(rest == 0, "Amount is not a multiple of the smallest denomination")?;
    Ok((counts, total))
}

/// deposit(uint256 amount, uint256[] classic, uint32[9][] pq), canonically encoded and nothing after it.
fn deposit<H: Host>(h: &mut H, a: &Args) -> R {
    let bad = || error("Bad calldata");
    let amount = a.word(0).ok_or_else(bad)?;
    let n = a.u64(3).ok_or_else(bad)? as usize;
    require(n <= MAX_NOTES, "Too many notes")?;
    require(a.u64(1) == Some(0x60) && a.u64(2) == Some(0x60 + 32 * (1 + n as u64)), "Bad calldata")?;
    require(a.u64(4 + n) == Some(n as u64), "Wrong number of commitments")?;
    require(a.len_is(5 + n + D * n), "Bad calldata")?;
    let classic: Vec<Word> = (0..n).map(|k| a.word(4 + k).ok_or_else(bad)).collect::<Result<_, _>>()?;
    let pq: Vec<[u32; D]> =
        (0..n).map(|k| a.digest(5 + n + D * k).ok_or_else(|| error("Commitment out of range"))).collect::<Result<_, _>>()?;

    require(h.value() == amount, "msg.value must equal amount")?;
    let amount = u128_of(&amount).ok_or_else(|| error("Too many notes"))?;
    let p = pools(h)?;
    let (counts, total) = split(&p, amount)?;
    require(total <= MAX_NOTES, "Too many notes")?;
    require(n == total, "Wrong number of commitments")?;
    for i in 0..n {
        for j in i + 1..n {
            require(classic[i] != classic[j], "Duplicate classic commitment")?;
            require(pq[i] != pq[j], "Duplicate commitment")?;
        }
    }

    h.flush();
    let mut k = 0;
    for (i, &count) in counts.iter().enumerate() {
        let value = word_u128(p.denom[i]);
        for _ in 0..count {
            let mut call = Vec::with_capacity(4 + 32 * (1 + D));
            call.extend(hybrid::sel::DEPOSIT);
            call.extend(classic[k]);
            encode_digest(&mut call, &pq[k]);
            // The pool's own reason (e.g. "Deposits paused") is passed on as it is.
            h.call(&p.at[i], &value, &call)?;
            k += 1;
        }
    }
    let mut data = Vec::with_capacity(64);
    data.extend(word_u128(amount));
    data.extend(word_u64(total as u64));
    let topics = [h.keccak(EVENT_DISTRIBUTED), word_address(&h.sender())];
    h.log(&topics, &data);
    Ok(Vec::new())
}

fn index(a: &Args) -> Result<usize, Vec<u8>> {
    let i = a.u64(0).filter(|_| a.len_is(1)).ok_or_else(|| error("Bad calldata"))?;
    require(i < POOL_COUNT as u64, "Unknown pool")?;
    Ok(i as usize)
}

/// The router's entry point: calldata in, return data out (Err = revert data).
pub fn run<H: Host>(h: &mut H, input: &[u8]) -> R {
    require(input.len() >= 4, "Unknown function")?;
    let s: [u8; 4] = take(input, 0);
    let a = Args { data: input.get(4..).unwrap_or(&[]) };
    if s != sel::DEPOSIT {
        require(h.value() == [0; 32], "Not payable")?;
    }
    let out = match s {
        sel::DEPOSIT => {
            require(!h.reentrant(), "Reentrant call")?;
            deposit(h, &a)
        }
        sel::SPLIT => {
            let amount = a.word(0).filter(|_| a.len_is(1)).ok_or_else(|| error("Bad calldata"))?;
            let amount = u128_of(&amount).ok_or_else(|| error("Too many notes"))?;
            let p = pools(h)?;
            split(&p, amount).map(|(counts, total)| {
                let mut out = Vec::with_capacity(32 * (POOL_COUNT + 1));
                for c in counts {
                    out.extend(word_u64(c as u64));
                }
                out.extend(word_u64(total as u64));
                out
            })
        }
        sel::POOLS => index(&a).map(|i| {
            let w = h.load(&word_u64(i as u64));
            word_address(&take(&w, 12)).to_vec()
        }),
        sel::DENOMINATIONS => {
            let i = index(&a)?;
            pools(h).map(|p| word_u128(p.denom[i]).to_vec())
        }
        sel::TOKEN => require(a.len_is(0), "Bad calldata").map(|_| word_address(&[0; 20]).to_vec()),
        _ => fail("Unknown function"),
    }?;
    h.flush();
    Ok(out)
}
