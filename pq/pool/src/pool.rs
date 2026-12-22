//! The post-quantum pool for the chain's native coin: the V8.1 rules (`contracts/LatheonShieldedPoolV81Native.sol`)
//! with a Poseidon2 tree over KoalaBear and withdrawals proved with Plonky3 (`pq/latheon-pq`, statement 1),
//! checked by whatever verifier the registry names (`registry.rs`).
//!
//! Differences from V8.1, all forced by the new proof system or by Stylus:
//!   - digests are nine values below p (`uint32[9]`), not one BN254 field element;
//!   - the tree hash is Poseidon2-24 with the node tag (`hash.rs`), computed in WebAssembly;
//!   - the verifier is not immutable: the pool asks the registry on every withdrawal (decision of 22 December
//!     2026: replaceable through a multisig with a 7 to 14 day timelock, withdrawals never paused);
//!   - the parameters (denomination, registry, guardian, chain id at deployment) are written into storage by
//!     the deployment transaction itself (`tools/deploy.py`) and no function can change them. A Stylus program
//!     has no constructor; a pool deployed without them refuses every call.
//! Unchanged from V8.1: fixed denomination, a commitment the pool already holds is refused, every root ever
//! seen stays valid, ctx is fixed by the chain id at deployment, extDataHash is computed by the pool from the
//! call, the nullifier is recorded before any transfer, payouts get limited gas and copy no return data, a
//! failed payout reverts the whole withdrawal, the guardian can pause deposits (never withdrawals) and can
//! raise the payout gas (never lower it).
//! New: a call that re-enters the pool is refused (V8.1 relied on the order of effects alone).
use crate::abi::*;
use crate::hash::{D, DEPTH, Digest, TAG_NODE, ZEROS, hash, limbs};
use crate::host::{Address, Host, Word};
use alloc::vec::Vec;

pub const INITIAL_PAYOUT_GAS: u64 = 100_000;
pub const MAX_PAYOUT_GAS: u64 = 1_000_000;
/// Statement 1 of `pq/latheon-pq`: the withdrawal.
pub const STATEMENT_WITHDRAW: u8 = 1;

// Storage. Slots 0-3 are written once, by the deployment transaction.
pub const SLOT_DENOMINATION: u64 = 0;
pub const SLOT_REGISTRY: u64 = 1;
pub const SLOT_GUARDIAN: u64 = 2;
pub const SLOT_CHAIN_ID: u64 = 3;
const SLOT_NEXT_INDEX: u64 = 4;
const SLOT_PAUSED: u64 = 5;
const SLOT_PAYOUT_GAS: u64 = 6; // 0 means INITIAL_PAYOUT_GAS
const SLOT_ROOT: u64 = 7; // and 8
const SLOT_FILLED: u64 = 16; // level i: 16 + 2i and 17 + 2i
// Sets: key = keccak256(tag || nine big-endian u32), value 1.
const SET_ROOT: u8 = 1;
const SET_NULLIFIER: u8 = 2;
const SET_COMMITMENT: u8 = 3;

/// Selectors (`tests/abi.rs` checks them against keccak256 of the signatures).
pub mod sel {
    pub const DEPOSIT: [u8; 4] = [0xa0, 0xa9, 0xcf, 0xaf]; // deposit(uint32[9])
    pub const WITHDRAW: [u8; 4] = [0xfd, 0x78, 0x7e, 0xf6]; // withdraw(uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),bytes)
    pub const DENOMINATION: [u8; 4] = [0x8b, 0xca, 0x6d, 0x16]; // denomination()
    pub const REGISTRY: [u8; 4] = [0x7b, 0x10, 0x39, 0x99]; // registry()
    pub const GUARDIAN: [u8; 4] = [0x45, 0x2a, 0x93, 0x20]; // guardian()
    pub const DEPLOY_CHAIN_ID: [u8; 4] = [0x9b, 0x17, 0x62, 0xd9]; // deployChainId()
    pub const TOKEN: [u8; 4] = [0xfc, 0x0c, 0x54, 0x6a]; // token()
    pub const NEXT_INDEX: [u8; 4] = [0xfc, 0x7e, 0x9c, 0x6f]; // nextIndex()
    pub const CURRENT_ROOT: [u8; 4] = [0xfd, 0xab, 0x46, 0x3d]; // currentRoot()
    pub const IS_KNOWN_ROOT: [u8; 4] = [0x91, 0x0e, 0xc2, 0xf2]; // isKnownRoot(uint32[9])
    pub const IS_SPENT: [u8; 4] = [0x32, 0xf9, 0x01, 0x97]; // isSpent(uint32[9])
    pub const COMMITMENT_IN_POOL: [u8; 4] = [0xbd, 0x56, 0xc3, 0x3d]; // commitmentInPool(uint32[9])
    pub const CTX: [u8; 4] = [0x27, 0x78, 0x38, 0xdf]; // ctx()
    pub const EXT_DATA_HASH: [u8; 4] = [0x44, 0x7d, 0x3a, 0x23]; // extDataHash((address,address,uint256,bytes32,uint256))
    pub const DEPOSITS_PAUSED: [u8; 4] = [0x60, 0xda, 0x3e, 0x83]; // depositsPaused()
    pub const PAYOUT_GAS: [u8; 4] = [0x25, 0x4e, 0x2a, 0xd8]; // payoutGas()
    pub const SET_DEPOSITS_PAUSED: [u8; 4] = [0x1c, 0x48, 0x1e, 0x2d]; // setDepositsPaused(bool)
    pub const RAISE_PAYOUT_GAS: [u8; 4] = [0x7e, 0xab, 0xfa, 0x0b]; // raisePayoutGas(uint256)
    // Called on other programs.
    pub const REGISTRY_VERIFIER: [u8; 4] = [0x2b, 0x7a, 0xc3, 0xf3]; // verifier()
    pub const VERIFY_PROOF: [u8; 4] = [0x19, 0x5c, 0x69, 0x17]; // verifyProof(uint8,uint32[],bytes)
}

pub const EVENT_DEPOSIT: &[u8] = b"Deposit(uint32[9],uint32,uint256)";
pub const EVENT_WITHDRAWAL: &[u8] =
    b"Withdrawal(address,uint32[9],address,uint256,bytes32,uint256)";
pub const EVENT_DEPOSITS_PAUSED: &[u8] = b"DepositsPaused(bool)";
pub const EVENT_PAYOUT_GAS_RAISED: &[u8] = b"PayoutGasRaised(uint256)";

fn slot(n: u64) -> Word {
    word_u64(n)
}

struct Pool<'h, H: Host> {
    h: &'h mut H,
}

type R = Result<Vec<u8>, Vec<u8>>;

fn fail<T>(msg: &str) -> Result<T, Vec<u8>> {
    Err(error(msg))
}

fn require(ok: bool, msg: &str) -> Result<(), Vec<u8>> {
    if ok { Ok(()) } else { fail(msg) }
}

fn is_zero(w: &[u8]) -> bool {
    w.iter().all(|&b| b == 0)
}

/// a - b for big-endian 256-bit words with a >= b.
fn sub(a: &Word, b: &Word) -> Word {
    let mut out = [0u8; 32];
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut d = a[i] as i16 - b[i] as i16 - borrow;
        borrow = (d < 0) as i16;
        if d < 0 {
            d += 256;
        }
        out[i] = d as u8;
    }
    out
}

fn digest_bytes(d: &Digest) -> [u8; 4 * D] {
    let mut b = [0u8; 4 * D];
    for (i, x) in d.iter().enumerate() {
        put(&mut b, 4 * i, &x.to_be_bytes());
    }
    b
}

impl<H: Host> Pool<'_, H> {
    fn load_u64(&mut self, n: u64) -> u64 {
        let w = self.h.load(&slot(n));
        u64::from_be_bytes(take(&w, 24))
    }
    fn load_address(&mut self, n: u64) -> Address {
        take(&self.h.load(&slot(n)), 12)
    }
    fn set_key(&self, tag: u8, d: &Digest) -> Word {
        let mut b = [0u8; 1 + 4 * D];
        b[0] = tag;
        put(&mut b, 1, &digest_bytes(d));
        self.h.keccak(&b)
    }
    fn in_set(&mut self, tag: u8, d: &Digest) -> bool {
        let k = self.set_key(tag, d);
        !is_zero(&self.h.load(&k))
    }
    fn add_to_set(&mut self, tag: u8, d: &Digest) {
        let k = self.set_key(tag, d);
        self.h.store(&k, &word_u64(1));
    }
    /// A digest in two slots: limbs 0-7 in the first, limb 8 in the second.
    fn load_digest(&mut self, n: u64) -> Digest {
        let (a, b) = (self.h.load(&slot(n)), self.h.load(&slot(n + 1)));
        let mut d = [0u32; D];
        for (i, x) in d.iter_mut().take(8).enumerate() {
            *x = u32::from_be_bytes(take(&a, 4 * i));
        }
        d[8] = u32::from_be_bytes(take(&b, 28));
        d
    }
    fn store_digest(&mut self, n: u64, d: &Digest) {
        let mut a = [0u8; 32];
        for (i, x) in d.iter().take(8).enumerate() {
            put(&mut a, 4 * i, &x.to_be_bytes());
        }
        self.h.store(&slot(n), &a);
        self.h.store(&slot(n + 1), &word_u64(d[8] as u64));
    }

    fn denomination(&mut self) -> Word {
        self.h.load(&slot(SLOT_DENOMINATION))
    }
    fn payout_gas(&mut self) -> u64 {
        match self.load_u64(SLOT_PAYOUT_GAS) {
            0 => INITIAL_PAYOUT_GAS,
            g => g,
        }
    }
    fn next_index(&mut self) -> u32 {
        self.load_u64(SLOT_NEXT_INDEX) as u32
    }
    fn current_root(&mut self) -> Digest {
        if self.next_index() == 0 {
            ZEROS[DEPTH]
        } else {
            self.load_digest(SLOT_ROOT)
        }
    }
    fn is_known_root(&mut self, r: &Digest) -> bool {
        *r == ZEROS[DEPTH] || self.in_set(SET_ROOT, r)
    }

    /// limbs(keccak256(abi.encode("latheon.pq.ctx", deployChainId, address(this)))), as `latheon_pq::encode::ctx`.
    fn ctx(&mut self) -> Digest {
        const TAG: &[u8] = b"latheon.pq.ctx";
        let chain = self.h.load(&slot(SLOT_CHAIN_ID));
        let mut e = [0u8; 160];
        put(&mut e, 0, &word_u64(0x60));
        put(&mut e, 32, &chain);
        put(&mut e, 64, &word_address(&self.h.this()));
        put(&mut e, 96, &word_u64(TAG.len() as u64));
        put(&mut e, 128, TAG);
        limbs(&self.h.keccak(&e))
    }

    fn insert(&mut self, leaf: &Digest) -> Result<u32, Vec<u8>> {
        let idx = self.next_index();
        require((idx as u64) < 1u64 << DEPTH, "Tree is full")?;
        let mut cur = *leaf;
        for i in 0..DEPTH {
            let filled = SLOT_FILLED + 2 * i as u64;
            cur = if idx >> i & 1 == 0 {
                self.store_digest(filled, &cur);
                hash(TAG_NODE, &cur, &ZEROS[i])
            } else {
                let left = self.load_digest(filled);
                hash(TAG_NODE, &left, &cur)
            };
        }
        self.store_digest(SLOT_ROOT, &cur);
        self.add_to_set(SET_ROOT, &cur);
        self.h
            .store(&slot(SLOT_NEXT_INDEX), &word_u64(idx as u64 + 1));
        Ok(idx)
    }

    fn deposit(&mut self, a: &Args) -> R {
        require(a.len_is(D), "Bad calldata")?;
        let c = a
            .digest(0)
            .ok_or_else(|| error("Commitment out of range"))?;
        require(self.load_u64(SLOT_PAUSED) == 0, "Deposits paused")?;
        require(self.h.value() == self.denomination(), "Wrong amount")?;
        require(c != [0; D], "Commitment out of range")?;
        require(
            !self.in_set(SET_COMMITMENT, &c),
            "Commitment already in this pool",
        )?;
        self.add_to_set(SET_COMMITMENT, &c);
        let idx = self.insert(&c)?;
        let mut data = Vec::with_capacity(32 * (D + 2));
        encode_digest(&mut data, &c);
        data.extend(word_u64(idx as u64));
        data.extend(word_u64(self.h.timestamp()));
        let topic = self.h.keccak(EVENT_DEPOSIT);
        self.h.log(&[topic], &data);
        Ok(Vec::new())
    }

    /// Words 0..5 of `a`: (recipient, relayer, fee, paymentRef, destChainId), already checked.
    fn ext_data_hash(&self, ext: &[u8]) -> Digest {
        limbs(&self.h.keccak(ext))
    }

    fn verifier(&mut self) -> Result<Address, Vec<u8>> {
        let registry = self.load_address(SLOT_REGISTRY);
        let ret = self
            .h
            .static_call(&registry, &sel::REGISTRY_VERIFIER)
            .ok_or_else(|| error("Registry call failed"))?;
        let r = Args { data: &ret };
        let v = r
            .address(0)
            .filter(|_| r.len_is(1))
            .ok_or_else(|| error("Registry call failed"))?;
        require(!is_zero(&v), "No verifier")?;
        Ok(v)
    }

    fn verify(&mut self, public: &[u32], proof: &[u8]) -> Result<bool, Vec<u8>> {
        let verifier = self.verifier()?;
        let n = public.len();
        let mut call = Vec::with_capacity(4 + 32 * (6 + n) + proof.len() + 32);
        call.extend(sel::VERIFY_PROOF);
        call.extend(word_u64(STATEMENT_WITHDRAW as u64));
        call.extend(word_u64(0x60));
        call.extend(word_u64(0x60 + 32 * (1 + n as u64)));
        call.extend(word_u64(n as u64));
        for &x in public {
            call.extend(word_u64(x as u64));
        }
        call.extend(word_u64(proof.len() as u64));
        call.extend(proof);
        call.resize(call.len() + (32 - proof.len() % 32) % 32, 0);
        let Some(ret) = self.h.static_call(&verifier, &call) else {
            return Ok(false);
        };
        Ok(ret == word_bool(true))
    }

    fn withdraw(&mut self, a: &Args) -> R {
        let bad = || error("Bad calldata");
        let root = a.digest(0).ok_or_else(bad)?;
        let nullifier = a.digest(D).ok_or_else(bad)?;
        let e = 2 * D; // ext: recipient, relayer, fee, paymentRef, destChainId
        let recipient = a.address(e).ok_or_else(bad)?;
        let relayer = a.address(e + 1).ok_or_else(bad)?;
        let fee = a.word(e + 2).ok_or_else(bad)?;
        let payment_ref = a.word(e + 3).ok_or_else(bad)?;
        let dest_chain = a.u64(e + 4).ok_or_else(bad)?;
        require(a.u64(e + 5) == Some(32 * (e as u64 + 6)), "Bad calldata")?; // proof right after the head
        let proof = a.bytes(e + 5).ok_or_else(bad)?;

        let denomination = self.denomination();
        require(!is_zero(&recipient), "Zero recipient")?;
        require(fee <= denomination, "Fee exceeds denomination")?;
        require(is_zero(&fee) || !is_zero(&relayer), "Fee without relayer")?;
        require(dest_chain == self.h.chain_id(), "Wrong destination chain")?;
        require(self.is_known_root(&root), "Unknown root")?;
        require(
            !self.in_set(SET_NULLIFIER, &nullifier),
            "Note already spent",
        )?;

        let ctx = self.ctx();
        let ext = self.ext_data_hash(a.data.get(32 * e..32 * (e + 5)).ok_or_else(bad)?);
        let mut public = [0u32; 4 * D];
        for (p, x) in public
            .iter_mut()
            .zip(root.iter().chain(&nullifier).chain(&ctx).chain(&ext))
        {
            *p = *x;
        }
        require(self.verify(&public, proof)?, "Invalid proof")?;

        // Effect before the transfers, written through before the first outgoing call.
        self.add_to_set(SET_NULLIFIER, &nullifier);
        self.h.flush();

        let gas = self.payout_gas();
        require(
            self.h.pay(&recipient, &sub(&denomination, &fee), gas),
            "Native transfer failed",
        )?;
        if !is_zero(&fee) {
            require(self.h.pay(&relayer, &fee, gas), "Fee transfer failed")?;
        }

        let mut data = Vec::with_capacity(32 * (D + 3));
        encode_digest(&mut data, &nullifier);
        data.extend(fee);
        data.extend(payment_ref);
        data.extend(word_u64(self.h.timestamp()));
        let topics = [
            self.h.keccak(EVENT_WITHDRAWAL),
            word_address(&recipient),
            word_address(&relayer),
        ];
        self.h.log(&topics, &data);
        Ok(Vec::new())
    }

    fn only_guardian(&mut self) -> Result<(), Vec<u8>> {
        let g = self.load_address(SLOT_GUARDIAN);
        require(!is_zero(&g) && self.h.sender() == g, "Not the guardian")
    }

    fn set_deposits_paused(&mut self, a: &Args) -> R {
        let paused = a
            .bool(0)
            .filter(|_| a.len_is(1))
            .ok_or_else(|| error("Bad calldata"))?;
        self.only_guardian()?;
        self.h.store(&slot(SLOT_PAUSED), &word_bool(paused));
        let topic = self.h.keccak(EVENT_DEPOSITS_PAUSED);
        self.h.log(&[topic], &word_bool(paused));
        Ok(Vec::new())
    }

    fn raise_payout_gas(&mut self, a: &Args) -> R {
        let g = a
            .u64(0)
            .filter(|_| a.len_is(1))
            .ok_or_else(|| error("Bad calldata"))?;
        self.only_guardian()?;
        require(
            g > self.payout_gas() && g <= MAX_PAYOUT_GAS,
            "Payout gas can only go up, to at most 1,000,000",
        )?;
        self.h.store(&slot(SLOT_PAYOUT_GAS), &word_u64(g));
        let topic = self.h.keccak(EVENT_PAYOUT_GAS_RAISED);
        self.h.log(&[topic], &word_u64(g));
        Ok(Vec::new())
    }
}

fn one_digest(a: &Args) -> Result<Digest, Vec<u8>> {
    a.digest(0)
        .filter(|_| a.len_is(D))
        .ok_or_else(|| error("Bad calldata"))
}

fn empty(a: &Args) -> Result<(), Vec<u8>> {
    require(a.len_is(0), "Bad calldata")
}

/// The pool's entry point: calldata in, return data out (Err = revert data).
pub fn run<H: Host>(h: &mut H, input: &[u8]) -> R {
    let mut p = Pool { h };
    // A pool deployed without its parameters accepts nothing.
    require(
        !is_zero(&p.denomination())
            && !is_zero(&p.load_address(SLOT_REGISTRY))
            && p.load_u64(SLOT_CHAIN_ID) != 0,
        "Not initialised",
    )?;
    require(input.len() >= 4, "Unknown function")?;
    let s: [u8; 4] = take(input, 0);
    let a = Args {
        data: input.get(4..).unwrap_or(&[]),
    };
    if s != sel::DEPOSIT {
        require(is_zero(&p.h.value()), "Not payable")?;
    }
    let state_changing = matches!(
        s,
        sel::DEPOSIT | sel::WITHDRAW | sel::SET_DEPOSITS_PAUSED | sel::RAISE_PAYOUT_GAS
    );
    if state_changing {
        require(!p.h.reentrant(), "Reentrant call")?;
    }
    let out = match s {
        sel::DEPOSIT => p.deposit(&a),
        sel::WITHDRAW => p.withdraw(&a),
        sel::SET_DEPOSITS_PAUSED => p.set_deposits_paused(&a),
        sel::RAISE_PAYOUT_GAS => p.raise_payout_gas(&a),
        sel::DENOMINATION => empty(&a).map(|_| p.denomination().to_vec()),
        sel::REGISTRY => empty(&a).map(|_| word_address(&p.load_address(SLOT_REGISTRY)).to_vec()),
        sel::GUARDIAN => empty(&a).map(|_| word_address(&p.load_address(SLOT_GUARDIAN)).to_vec()),
        sel::DEPLOY_CHAIN_ID => empty(&a).map(|_| word_u64(p.load_u64(SLOT_CHAIN_ID)).to_vec()),
        sel::TOKEN => empty(&a).map(|_| word_address(&[0; 20]).to_vec()),
        sel::NEXT_INDEX => empty(&a).map(|_| word_u64(p.next_index() as u64).to_vec()),
        sel::DEPOSITS_PAUSED => empty(&a).map(|_| word_bool(p.load_u64(SLOT_PAUSED) != 0).to_vec()),
        sel::PAYOUT_GAS => empty(&a).map(|_| word_u64(p.payout_gas()).to_vec()),
        sel::CURRENT_ROOT | sel::CTX => empty(&a).map(|_| {
            let d = if s == sel::CTX {
                p.ctx()
            } else {
                p.current_root()
            };
            let mut out = Vec::new();
            encode_digest(&mut out, &d);
            out
        }),
        sel::IS_KNOWN_ROOT => one_digest(&a).map(|d| word_bool(p.is_known_root(&d)).to_vec()),
        sel::IS_SPENT => one_digest(&a).map(|d| word_bool(p.in_set(SET_NULLIFIER, &d)).to_vec()),
        sel::COMMITMENT_IN_POOL => {
            one_digest(&a).map(|d| word_bool(p.in_set(SET_COMMITMENT, &d)).to_vec())
        }
        sel::EXT_DATA_HASH => {
            let ok = a.len_is(5) && a.address(0).is_some() && a.address(1).is_some();
            require(ok, "Bad calldata").map(|_| {
                let mut out = Vec::new();
                encode_digest(&mut out, &p.ext_data_hash(a.data));
                out
            })
        }
        _ => fail("Unknown function"),
    }?;
    p.h.flush();
    Ok(out)
}
