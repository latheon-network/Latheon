//! Payments V3 (`docs/pq-payments-v3-design.md`): notes in, notes out, in one transaction, on the fast path.
//!
//! The buyer's notes are claimed in their pools (`claimBatch`, fronted from the relayer's vault, paid to this
//! contract) and the same total becomes new notes: some are the shop's, the rest is the buyer's change. The
//! contract is not told which. It checks that
//!   - every claim pays this contract, with no fee, and carries the reference computed here from the outputs and the
//!     payer key; the buyer's proofs are made for that reference, so nobody can change an output;
//!   - value in = value out;
//!   - no output was used by an earlier payment (and a pool refuses a commitment it already holds), so an order,
//!     whose outputs are fixed, is paid once.
//!
//! Outputs that do not fit the transaction are left for `complete`, which anyone can call. Until then only a hash
//! of each is public: if the commitments were, someone could put one of them into the pool first, with another
//! second part, and the money kept here for it could never become a note.
//!
//! Only a relayer that made this contract its operator in a pool can use it there, and only with its own vault. A
//! claim whose proofs are false is the relayer's loss, as on the whole fast path: it checks them before sending.
//! The contract has no owner and no way to take money out except into the outputs' pools.
//!
//! Not reviewed, not audited, not deployed, not for real funds.
use crate::abi::*;
use crate::hash::{D, Digest, canonical};
use crate::host::{Address, Host, Word};
use crate::hybrid;
use crate::hybrid_fast::{self, CLAIM_BYTES, MAX_CLAIMS, parse_claim};
use alloc::vec::Vec;

/// Slot 0: how many pools; slots 1..: their addresses. Written by the deployment transaction, never changed.
pub const SLOT_COUNT: u64 = 0;
pub const SLOT_POOLS: u64 = 1;
pub const MAX_POOLS: usize = 32;
const TAG_OUTPUT: u8 = 1;
const TAG_REFERENCE: &[u8] = b"latheon.pay.v3";

/// A claim with its pool: pool index (1), claim (78).
pub const IN_BYTES: usize = 1 + CLAIM_BYTES;
/// An output: pool index (1), classic commitment (32), post-quantum commitment (nine big-endian u32).
pub const OUT_BYTES: usize = 1 + 32 + 4 * D;
/// An output not yet shown: pool index (1), keccak256 of its OUT_BYTES.
pub const LATER_BYTES: usize = 1 + 32;
pub const MAX_OUTPUTS: usize = 64;

// States of an output's hash.
pub const OUT_UNKNOWN: u64 = 0;
pub const OUT_DONE: u64 = 1;
pub const OUT_WAITING: u64 = 2;

pub mod sel {
    pub const PAY: [u8; 4] = [0x59, 0x88, 0x97, 0x2b]; // pay(bytes,bytes,bytes,bytes32)
    pub const COMPLETE: [u8; 4] = [0xdd, 0x87, 0x24, 0xce]; // complete(bytes)
    pub const REFERENCE: [u8; 4] = [0x0a, 0xe2, 0xc4, 0x1b]; // reference(bytes32,bytes32)
    pub const OUTPUT_STATE: [u8; 4] = [0x58, 0xb0, 0x37, 0x89]; // outputState(bytes32)
    pub const POOLS: [u8; 4] = [0xac, 0x4a, 0xfa, 0x38]; // pools(uint256)
    pub const POOL_COUNT: [u8; 4] = [0xf5, 0x25, 0xcb, 0x68]; // poolCount()
}

/// Payment(reference, payerKey, outputs still to be completed).
pub const EVENT_PAYMENT: &[u8] = b"Payment(bytes32,bytes32,uint256)";

type R = Result<Vec<u8>, Vec<u8>>;

fn fail<T>(msg: &str) -> Result<T, Vec<u8>> {
    Err(error(msg))
}

fn require(ok: bool, msg: &str) -> Result<(), Vec<u8>> {
    if ok { Ok(()) } else { fail(msg) }
}

fn bad() -> Vec<u8> {
    error("Bad calldata")
}

fn word_u128(v: u128) -> Word {
    let mut w = [0u8; 32];
    put(&mut w, 16, &v.to_be_bytes());
    w
}

fn u128_of(w: &Word) -> Option<u128> {
    w.iter().take(16).all(|&b| b == 0).then(|| u128::from_be_bytes(take(w, 16)))
}

/// `bytes` arguments one after another, canonically encoded, the first at `off`, ending with the calldata.
fn all_bytes<'a, const N: usize>(a: &Args<'a>, mut off: usize) -> Option<[&'a [u8]; N]> {
    let mut out: [&[u8]; N] = [&[]; N];
    for (i, o) in out.iter_mut().enumerate() {
        if a.u64(i)? as usize != off {
            return None;
        }
        let len = Args { data: a.data.get(off..)? }.u64(0)? as usize;
        let start = off.checked_add(32)?;
        let end = start.checked_add(len)?;
        off = start.checked_add(len.div_ceil(32) * 32)?;
        if a.data.get(end..off)?.iter().any(|&b| b != 0) {
            return None;
        }
        *o = a.data.get(start..end)?;
    }
    (off == a.data.len()).then_some(out)
}

/// The pools a call uses, read once each.
struct Pools {
    count: usize,
    known: [Option<(Address, u128)>; MAX_POOLS],
}

impl Pools {
    fn new<H: Host>(h: &mut H) -> Result<Pools, Vec<u8>> {
        let n = u64::from_be_bytes(take(&h.load(&word_u64(SLOT_COUNT)), 24)) as usize;
        require(n >= 1 && n <= MAX_POOLS, "Not initialised")?;
        Ok(Pools { count: n, known: [None; MAX_POOLS] })
    }
    /// (address, denomination) of pool `i`.
    fn get<H: Host>(&mut self, h: &mut H, i: u8) -> Result<(Address, u128), Vec<u8>> {
        let i = i as usize;
        require(i < self.count, "Unknown pool")?;
        if let Some(Some(p)) = self.known.get(i) {
            return Ok(*p);
        }
        let at: Address = take(&h.load(&word_u64(SLOT_POOLS + i as u64)), 12);
        let ret = h.static_call(&at, &hybrid::sel::DENOMINATION).filter(|r| r.len() == 32);
        let d = ret.and_then(|r| u128_of(&take(&r, 0))).filter(|&d| d > 0);
        let p = (at, d.ok_or_else(|| error("Pool call failed"))?);
        if let Some(k) = self.known.get_mut(i) {
            *k = Some(p);
        }
        Ok(p)
    }
}

fn output_key<H: Host>(h: &H, hash: &Word) -> Word {
    let mut b = [0u8; 33];
    b[0] = TAG_OUTPUT;
    put(&mut b, 1, hash);
    h.keccak(&b)
}

fn state<H: Host>(h: &mut H, hash: &Word) -> u64 {
    let k = output_key(h, hash);
    u64::from_be_bytes(take(&h.load(&k), 24))
}

fn set_state<H: Host>(h: &mut H, hash: &Word, s: u64) {
    let k = output_key(h, hash);
    h.store(&k, &word_u64(s));
}

/// The first 16 bytes of keccak256(tag as bytes32, chain, this contract, outputsHash, payerKey), then zeros, as
/// path C's references are.
fn reference<H: Host>(h: &H, outputs_hash: &Word, payer: &Word) -> Word {
    let mut b = [0u8; 160];
    put(&mut b, 0, TAG_REFERENCE);
    put(&mut b, 32, &word_u64(h.chain_id()));
    put(&mut b, 64, &word_address(&h.this()));
    put(&mut b, 96, outputs_hash);
    put(&mut b, 128, payer);
    let k = h.keccak(&b);
    let mut w = [0u8; 32];
    put(&mut w, 0, &take::<16>(&k, 0));
    w
}

/// Puts one output into its pool.
fn deposit<H: Host>(h: &mut H, pools: &mut Pools, out: &[u8]) -> Result<(), Vec<u8>> {
    let (at, denom) = pools.get(h, take::<1>(out, 0)[0])?;
    let mut pq: Digest = [0; D];
    for (k, x) in pq.iter_mut().enumerate() {
        *x = u32::from_be_bytes(take(out, 33 + 4 * k));
    }
    require(canonical(&pq), "Commitment out of range")?;
    let mut call = Vec::with_capacity(4 + 32 * (1 + D));
    call.extend(hybrid::sel::DEPOSIT);
    call.extend(take::<32>(out, 1));
    encode_digest(&mut call, &pq);
    // The pool's own reason is passed on as it is.
    h.call(&at, &word_u128(denom), &call).map(|_| ())
}

/// pay(bytes claims, bytes outputs, bytes later, bytes32 payerKey)
fn pay<H: Host>(h: &mut H, a: &Args) -> R {
    let [claims, outputs, later] = all_bytes::<3>(a, 0x80).ok_or_else(bad)?;
    let payer = a.word(3).ok_or_else(bad)?;
    let n_in = claims.len() / IN_BYTES;
    let n_out = outputs.len() / OUT_BYTES + later.len() / LATER_BYTES;
    require(claims.len() % IN_BYTES == 0 && outputs.len() % OUT_BYTES == 0 && later.len() % LATER_BYTES == 0, "Bad calldata")?;
    require(n_in >= 1 && n_in <= MAX_CLAIMS, "Between 1 and 32 notes")?;
    require(n_out >= 1 && n_out <= MAX_OUTPUTS, "Between 1 and 64 outputs")?;
    let mut pools = Pools::new(h)?;

    // Outputs: their hash, their sum, and none used before (which also refuses one twice in this list).
    let mut list = Vec::with_capacity(LATER_BYTES * n_out);
    let mut value_out = 0u128;
    let add = |sum: u128, d: u128| sum.checked_add(d).ok_or_else(|| error("Amount too large"));
    for o in outputs.chunks_exact(OUT_BYTES) {
        list.push(take::<1>(o, 0)[0]);
        list.extend(h.keccak(o));
    }
    list.extend(later);
    let shown = outputs.len() / OUT_BYTES;
    for (i, e) in list.chunks_exact(LATER_BYTES).enumerate() {
        let hash: Word = take(e, 1);
        value_out = add(value_out, pools.get(h, take::<1>(e, 0)[0])?.1)?;
        require(state(h, &hash) == OUT_UNKNOWN, "Output already used")?;
        set_state(h, &hash, if i < shown { OUT_DONE } else { OUT_WAITING });
    }
    let outputs_hash = h.keccak(&list);
    let reference = reference(h, &outputs_hash, &payer);

    // Claims: grouped by pool, all for this contract and this reference, by the relayer who sends.
    let sender = h.sender();
    let this = h.this();
    let mut value_in = 0u128;
    let mut runs: Vec<(Address, Vec<u8>)> = Vec::new();
    let mut last: Option<(u8, u16)> = None;
    for e in claims.chunks_exact(IN_BYTES) {
        let i = take::<1>(e, 0)[0];
        let raw = e.get(1..).unwrap_or(&[]);
        let c = parse_claim(raw);
        let (at, denom) = pools.get(h, i)?;
        require(c.recipient == this, "Claim pays someone else")?;
        require(c.fee_units == 0, "A payment has no fee")?;
        require(c.reference == take::<16>(&reference, 0), "Claim is for another payment")?;
        value_in = add(value_in, denom)?;
        match last {
            Some((p, r)) if p == i => {
                require(c.relayer == r, "Claim names another relayer")?;
                if let Some((_, run)) = runs.last_mut() {
                    run.extend(raw);
                }
            }
            _ => {
                require(last.is_none_or(|(p, _)| p < i), "Claims must be sorted by pool")?;
                let mut q = hybrid_fast::sel::RELAYER.to_vec();
                q.extend(word_u64(c.relayer as u64));
                let who = h.static_call(&at, &q).filter(|r| r.len() == 160).ok_or_else(|| error("Pool call failed"))?;
                require(take::<32>(&who, 0) == word_address(&sender), "Not this relayer")?;
                last = Some((i, c.relayer));
                runs.push((at, raw.to_vec()));
            }
        }
    }
    require(value_in == value_out, "The outputs do not add up to the notes")?;

    h.flush();
    for (at, run) in &runs {
        let mut call = Vec::with_capacity(4 + 96 + run.len() + 32);
        call.extend(hybrid_fast::sel::CLAIM_BATCH);
        call.extend(word_u64(0x40));
        call.extend(word_bool(true));
        call.extend(word_u64(run.len() as u64));
        call.extend(run);
        call.resize(call.len() + (32 - run.len() % 32) % 32, 0);
        h.call(at, &[0; 32], &call)?;
    }
    for o in outputs.chunks_exact(OUT_BYTES) {
        deposit(h, &mut pools, o)?;
    }
    let mut data = payer.to_vec();
    data.extend(word_u64((n_out - shown) as u64));
    let topics = [h.keccak(EVENT_PAYMENT), reference];
    h.log(&topics, &data);
    Ok(Vec::new())
}

/// complete(bytes outputs): puts waiting outputs into their pools. All or nothing; any part of them may be chosen.
fn complete<H: Host>(h: &mut H, a: &Args) -> R {
    let [outputs] = all_bytes::<1>(a, 0x20).ok_or_else(bad)?;
    require(!outputs.is_empty() && outputs.len() % OUT_BYTES == 0, "Bad calldata")?;
    let mut pools = Pools::new(h)?;
    for o in outputs.chunks_exact(OUT_BYTES) {
        let hash = h.keccak(o);
        require(state(h, &hash) == OUT_WAITING, "Not a waiting output")?;
        set_state(h, &hash, OUT_DONE);
    }
    h.flush();
    for o in outputs.chunks_exact(OUT_BYTES) {
        deposit(h, &mut pools, o)?;
    }
    Ok(Vec::new())
}

/// The payment contract's entry point: calldata in, return data out (Err = revert data).
pub fn run<H: Host>(h: &mut H, input: &[u8]) -> R {
    if input.is_empty() {
        // The pools' coin, which comes only while a payment runs. Nobody else can leave money here.
        return require(h.reentrant(), "Not payable").map(|_| Vec::new());
    }
    require(input.len() >= 4, "Unknown function")?;
    let s: [u8; 4] = take(input, 0);
    let a = Args { data: input.get(4..).unwrap_or(&[]) };
    require(h.value() == [0; 32], "Not payable")?;
    let out = match s {
        sel::PAY | sel::COMPLETE => {
            require(!h.reentrant(), "Reentrant call")?;
            if s == sel::PAY { pay(h, &a) } else { complete(h, &a) }
        }
        sel::REFERENCE => {
            let w = |i: usize| a.word(i).filter(|_| a.len_is(2)).ok_or_else(bad);
            Ok(reference(h, &w(0)?, &w(1)?).to_vec())
        }
        sel::OUTPUT_STATE => {
            let hash = a.word(0).filter(|_| a.len_is(1)).ok_or_else(bad)?;
            Ok(word_u64(state(h, &hash)).to_vec())
        }
        sel::POOL_COUNT => require(a.len_is(0), "Bad calldata").map(|_| h.load(&word_u64(SLOT_COUNT)).to_vec()),
        sel::POOLS => {
            let i = a.u64(0).filter(|&i| a.len_is(1) && i < MAX_POOLS as u64).ok_or_else(bad)?;
            Ok(h.load(&word_u64(SLOT_POOLS + i)).to_vec())
        }
        _ => fail("Unknown function"),
    }?;
    h.flush();
    Ok(out)
}
