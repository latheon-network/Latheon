//! The hybrid pool of the next generation (V9, `docs/pq-release-design.md` §3.2): every note has a classic part
//! (a BN254 commitment, as in V8.1) and a post-quantum part (a Poseidon2 digest, as in `pool.rs`), deposited
//! together at the same leaf index of two trees. A withdrawal spends a nullifier in each part's own set, with
//! the proofs that the registry's mode asks for:
//!   - BOTH: a Groth16 proof (V8.1 circuit `withdraw_v6`) and a STARK proof (`pq/latheon-pq`, statement 1);
//!   - PQ or CLASSIC: one of them; the other part's fields must then be zero.
//!
//! In mode BOTH, whoever forges one kind of proof still needs a genuine unspent part of the other kind, which only
//! their own deposits give them, so they cannot take out more than they put in.
//!
//! Both proofs are bound to the same call: the pool computes the classic `extDataHash` (keccak mod p, as V8.1)
//! and the post-quantum one (limbs of the same keccak) from the one `ext` in the calldata. Each part has its own
//! ctx: V8.1's "latheon.v8.ctx" and stage 2's "latheon.pq.ctx", both over (chain id at deployment, this pool).
//!
//! Kept from V8.1 and stage 2: fixed denomination; a commitment the pool already holds is refused (per part);
//! every root ever seen stays valid; nullifiers recorded before any transfer; payouts with limited gas that copy
//! no return data; a failed payout reverts everything; the guardian pauses deposits only and raises payout gas
//! only; re-entry refused; parameters written by the deployment transaction, never changed.
//!
//! Not reviewed, not audited, not deployed, not for real funds.
use crate::abi::*;
use crate::bn254;
use crate::classic_constants::ZEROS as C_ZEROS;
use crate::hash::{D, DEPTH, Digest, TAG_NODE, ZEROS, hash, limbs};
use crate::host::{Address, Host, Word};
use crate::hybrid_registry::{MODE_BOTH, MODE_CLASSIC, MODE_PQ};
use alloc::vec::Vec;

pub const INITIAL_PAYOUT_GAS: u64 = 100_000;
pub const MAX_PAYOUT_GAS: u64 = 1_000_000;
pub const STATEMENT_WITHDRAW: u8 = 1;

// Storage. Slots 0-3 are written once, by the deployment transaction.
pub const SLOT_DENOMINATION: u64 = 0;
pub const SLOT_REGISTRY: u64 = 1;
pub const SLOT_GUARDIAN: u64 = 2;
pub const SLOT_CHAIN_ID: u64 = 3;
const SLOT_NEXT_INDEX: u64 = 4;
const SLOT_PAUSED: u64 = 5;
const SLOT_PAYOUT_GAS: u64 = 6; // 0 means INITIAL_PAYOUT_GAS
const SLOT_ROOT: u64 = 7; // and 8: the post-quantum root
const SLOT_C_ROOT: u64 = 9; // the classic root
/// The classic hash, written by the deployment transaction: a deployed `contracts/PoseidonT3.sol`, called with
/// `hash(uint256[2])`. Its EVM code costs about a fifth of the same hash in Stylus WebAssembly, which has no
/// 64x64->128 multiply (local Nitro run of 28 December 2026: 3.5 M L2 gas a deposit with the hash in Rust).
pub const SLOT_CLASSIC_HASHER: u64 = 10;
const SLOT_FILLED: u64 = 16; // post-quantum level i: 16 + 2i and 17 + 2i
const SLOT_C_FILLED: u64 = 64; // classic level i: 64 + i
// Sets: key = keccak256(tag || value), value 1. Post-quantum values are nine big-endian u32, classic ones a word.
const SET_ROOT: u8 = 1;
const SET_COMMITMENT: u8 = 3;
const SET_C_ROOT: u8 = 4;
const SET_C_COMMITMENT: u8 = 6;

pub mod sel {
    pub const DEPOSIT: [u8; 4] = [0x13, 0xc1, 0xde, 0xf5]; // deposit(uint256,uint32[9])
    pub const WITHDRAW: [u8; 4] = [0xc0, 0x00, 0x6a, 0xd4]; // withdraw(uint256,uint256,uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),uint256[8],bytes)
    pub const DENOMINATION: [u8; 4] = [0x8b, 0xca, 0x6d, 0x16]; // denomination()
    pub const REGISTRY: [u8; 4] = [0x7b, 0x10, 0x39, 0x99]; // registry()
    pub const GUARDIAN: [u8; 4] = [0x45, 0x2a, 0x93, 0x20]; // guardian()
    pub const DEPLOY_CHAIN_ID: [u8; 4] = [0x9b, 0x17, 0x62, 0xd9]; // deployChainId()
    pub const TOKEN: [u8; 4] = [0xfc, 0x0c, 0x54, 0x6a]; // token()
    pub const NEXT_INDEX: [u8; 4] = [0xfc, 0x7e, 0x9c, 0x6f]; // nextIndex()
    pub const MODE: [u8; 4] = [0x29, 0x5a, 0x52, 0x12]; // mode()
    pub const CURRENT_ROOT: [u8; 4] = [0xfd, 0xab, 0x46, 0x3d]; // currentRoot()
    pub const IS_KNOWN_ROOT: [u8; 4] = [0x91, 0x0e, 0xc2, 0xf2]; // isKnownRoot(uint32[9])
    pub const IS_SPENT: [u8; 4] = [0x32, 0xf9, 0x01, 0x97]; // isSpent(uint32[9])
    pub const COMMITMENT_IN_POOL: [u8; 4] = [0xbd, 0x56, 0xc3, 0x3d]; // commitmentInPool(uint32[9])
    pub const CTX: [u8; 4] = [0x27, 0x78, 0x38, 0xdf]; // ctx()
    pub const EXT_DATA_HASH: [u8; 4] = [0x44, 0x7d, 0x3a, 0x23]; // extDataHash((address,address,uint256,bytes32,uint256))
    pub const CLASSIC_ROOT: [u8; 4] = [0xa2, 0x7d, 0x42, 0xd5]; // classicRoot()
    pub const IS_KNOWN_CLASSIC_ROOT: [u8; 4] = [0xce, 0xc2, 0x36, 0x7a]; // isKnownClassicRoot(uint256)
    pub const IS_CLASSIC_SPENT: [u8; 4] = [0x7c, 0xaa, 0x2b, 0xb1]; // isClassicSpent(uint256)
    pub const CLASSIC_COMMITMENT_IN_POOL: [u8; 4] = [0x79, 0x6f, 0xc6, 0xbf]; // classicCommitmentInPool(uint256)
    pub const CLASSIC_CTX: [u8; 4] = [0x40, 0x25, 0x6d, 0xd8]; // classicCtx()
    pub const CLASSIC_EXT_DATA_HASH: [u8; 4] = [0x1f, 0xff, 0x16, 0x53]; // classicExtDataHash((address,address,uint256,bytes32,uint256))
    pub const DEPOSITS_PAUSED: [u8; 4] = [0x60, 0xda, 0x3e, 0x83]; // depositsPaused()
    pub const PAYOUT_GAS: [u8; 4] = [0x25, 0x4e, 0x2a, 0xd8]; // payoutGas()
    pub const SET_DEPOSITS_PAUSED: [u8; 4] = [0x1c, 0x48, 0x1e, 0x2d]; // setDepositsPaused(bool)
    pub const RAISE_PAYOUT_GAS: [u8; 4] = [0x7e, 0xab, 0xfa, 0x0b]; // raisePayoutGas(uint256)
    // Called on other programs.
    pub const REGISTRY_VERIFIERS: [u8; 4] = [0x26, 0x77, 0x97, 0x76]; // verifiers()
    pub const VERIFY_PQ: [u8; 4] = [0x19, 0x5c, 0x69, 0x17]; // verifyProof(uint8,uint32[],bytes)
    pub const VERIFY_CLASSIC: [u8; 4] = [0x5f, 0xe8, 0xc1, 0x3b]; // verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[4])
    pub const CLASSIC_HASH: [u8; 4] = [0x56, 0x15, 0x58, 0xfe]; // hash(uint256[2]) on PoseidonT3
    pub const CLASSIC_HASHER: [u8; 4] = [0xd2, 0xed, 0x19, 0x0e]; // classicHasher()
}

pub const EVENT_DEPOSIT: &[u8] = b"Deposit(uint256,uint32[9],uint32,uint256)";
pub const EVENT_WITHDRAWAL: &[u8] =
    b"Withdrawal(address,uint256,uint32[9],address,uint256,bytes32,uint8,uint256)";
pub const EVENT_DEPOSITS_PAUSED: &[u8] = b"DepositsPaused(bool)";
pub const EVENT_PAYOUT_GAS_RAISED: &[u8] = b"PayoutGasRaised(uint256)";

/// Words of the withdrawal calldata (after the selector).
const W_C_ROOT: usize = 0;
const W_C_NULL: usize = 1;
const W_ROOT: usize = 2;
const W_NULL: usize = W_ROOT + D;
const W_EXT: usize = W_NULL + D;
const W_C_PROOF: usize = W_EXT + 5;
const W_PROOF_OFFSET: usize = W_C_PROOF + 8;

pub(crate) fn slot(n: u64) -> Word {
    word_u64(n)
}

pub(crate) type R = Result<Vec<u8>, Vec<u8>>;

pub(crate) fn fail<T>(msg: &str) -> Result<T, Vec<u8>> {
    Err(error(msg))
}

pub(crate) fn require(ok: bool, msg: &str) -> Result<(), Vec<u8>> {
    if ok { Ok(()) } else { fail(msg) }
}

pub(crate) fn is_zero(w: &[u8]) -> bool {
    w.iter().all(|&b| b == 0)
}

/// a - b for big-endian 256-bit words with a >= b.
pub(crate) fn sub(a: &Word, b: &Word) -> Word {
    let mut out = [0u8; 32];
    let mut borrow = 0i16;
    for (o, (x, y)) in out.iter_mut().zip(a.iter().zip(b)).rev() {
        let mut d = *x as i16 - *y as i16 - borrow;
        borrow = (d < 0) as i16;
        if d < 0 {
            d += 256;
        }
        *o = d as u8;
    }
    out
}

pub(crate) fn digest_bytes(d: &Digest) -> [u8; 4 * D] {
    let mut b = [0u8; 4 * D];
    for (i, x) in d.iter().enumerate() {
        put(&mut b, 4 * i, &x.to_be_bytes());
    }
    b
}

/// abi.encode(tag, chainId, address) for a tag of at most 32 bytes.
fn encode_ctx(tag: &[u8], chain: &Word, this: &Address) -> [u8; 160] {
    let mut e = [0u8; 160];
    put(&mut e, 0, &word_u64(0x60));
    put(&mut e, 32, chain);
    put(&mut e, 64, &word_address(this));
    put(&mut e, 96, &word_u64(tag.len() as u64));
    put(&mut e, 128, tag);
    e
}

pub(crate) struct Pool<'h, H: Host> {
    pub(crate) h: &'h mut H,
}

/// The public values and proofs of one withdrawal.
pub(crate) struct Parts<'a> {
    pub(crate) c_root: Word,
    pub(crate) c_null: Word,
    pub(crate) root: Digest,
    pub(crate) nullifier: Digest,
    pub(crate) c_proof: &'a [u8],
    pub(crate) proof: &'a [u8],
}

/// Nullifier keys (`docs/pq-fast-path-spec.md` §3): the first 16 bytes of keccak256 of the nullifier.
pub(crate) type Key = [u8; 16];
pub(crate) const KEY_PQ: u8 = 7;
pub(crate) const KEY_CLASSIC: u8 = 8;
/// Key states: free, pending in batch b (1 <= b < KEY_SPENT), spent.
pub(crate) const KEY_FREE: u64 = 0;
pub(crate) const KEY_SPENT: u64 = u64::MAX;

pub(crate) fn pq_key<H: Host>(h: &H, n: &Digest) -> Key {
    take(&h.keccak(&digest_bytes(n)), 0)
}

pub(crate) fn classic_key<H: Host>(h: &H, n: &Word) -> Key {
    take(&h.keccak(n), 0)
}

/// What the registry says, read once per withdrawal.
pub(crate) struct Settings {
    pub(crate) pq: Address,
    pub(crate) classic: Address,
    pub(crate) mode: u8,
}

impl<H: Host> Pool<'_, H> {
    pub(crate) fn load_u64(&mut self, n: u64) -> u64 {
        let w = self.h.load(&slot(n));
        u64::from_be_bytes(take(&w, 24))
    }
    pub(crate) fn load_address(&mut self, n: u64) -> Address {
        take(&self.h.load(&slot(n)), 12)
    }
    pub(crate) fn key(&self, tag: u8, value: &[u8]) -> Word {
        let mut b = [0u8; 1 + 4 * D];
        b[0] = tag;
        put(&mut b, 1, value);
        self.h.keccak(b.get(..1 + value.len()).unwrap_or(&b))
    }
    pub(crate) fn in_set(&mut self, tag: u8, value: &[u8]) -> bool {
        let k = self.key(tag, value);
        !is_zero(&self.h.load(&k))
    }
    pub(crate) fn add_to_set(&mut self, tag: u8, value: &[u8]) {
        let k = self.key(tag, value);
        self.h.store(&k, &word_u64(1));
    }
    fn key_slot(&self, tag: u8, k: &Key) -> Word {
        let mut b = [0u8; 17];
        b[0] = tag;
        put(&mut b, 1, k);
        self.h.keccak(&b)
    }
    pub(crate) fn key_state(&mut self, tag: u8, k: &Key) -> u64 {
        let s = self.key_slot(tag, k);
        u64::from_be_bytes(take(&self.h.load(&s), 24))
    }
    pub(crate) fn set_key(&mut self, tag: u8, k: &Key, state: u64) {
        let s = self.key_slot(tag, k);
        self.h.store(&s, &word_u64(state));
    }
    /// keccak256(9 || deposit index): the hash of both roots after that deposit (spec §4).
    fn roots_slot(&self, index: u64) -> Word {
        let mut b = [0u8; 9];
        b[0] = 9;
        put(&mut b, 1, &index.to_be_bytes());
        self.h.keccak(&b)
    }
    pub(crate) fn roots_hash(&mut self, index: u64) -> Word {
        let s = self.roots_slot(index);
        self.h.load(&s)
    }
    pub(crate) fn hash_roots(&self, c_root: &Word, root: &Digest) -> Word {
        let mut b = [0u8; 32 + 4 * D];
        put(&mut b, 0, c_root);
        put(&mut b, 32, &digest_bytes(root));
        self.h.keccak(&b)
    }

    pub(crate) fn load_digest(&mut self, n: u64) -> Digest {
        let (a, b) = (self.h.load(&slot(n)), self.h.load(&slot(n + 1)));
        let mut d = [0u32; D];
        for (i, x) in d.iter_mut().take(8).enumerate() {
            *x = u32::from_be_bytes(take(&a, 4 * i));
        }
        d[8] = u32::from_be_bytes(take(&b, 28));
        d
    }
    pub(crate) fn store_digest(&mut self, n: u64, d: &Digest) {
        let mut a = [0u8; 32];
        for (i, x) in d.iter().take(8).enumerate() {
            put(&mut a, 4 * i, &x.to_be_bytes());
        }
        self.h.store(&slot(n), &a);
        self.h.store(&slot(n + 1), &word_u64(d[8] as u64));
    }

    pub(crate) fn denomination(&mut self) -> Word {
        self.h.load(&slot(SLOT_DENOMINATION))
    }
    pub(crate) fn payout_gas(&mut self) -> u64 {
        match self.load_u64(SLOT_PAYOUT_GAS) {
            0 => INITIAL_PAYOUT_GAS,
            g => g,
        }
    }
    pub(crate) fn next_index(&mut self) -> u32 {
        self.load_u64(SLOT_NEXT_INDEX) as u32
    }
    pub(crate) fn current_root(&mut self) -> Digest {
        if self.next_index() == 0 {
            ZEROS[DEPTH]
        } else {
            self.load_digest(SLOT_ROOT)
        }
    }
    pub(crate) fn classic_root(&mut self) -> Word {
        if self.next_index() == 0 {
            bn254::word_of(&C_ZEROS[bn254::DEPTH])
        } else {
            self.h.load(&slot(SLOT_C_ROOT))
        }
    }
    pub(crate) fn is_known_root(&mut self, r: &Digest) -> bool {
        *r == ZEROS[DEPTH] || self.in_set(SET_ROOT, &digest_bytes(r))
    }
    pub(crate) fn is_known_classic_root(&mut self, r: &Word) -> bool {
        *r == bn254::word_of(&C_ZEROS[bn254::DEPTH]) || self.in_set(SET_C_ROOT, r)
    }

    pub(crate) fn chain(&mut self) -> Word {
        self.h.load(&slot(SLOT_CHAIN_ID))
    }
    /// limbs(keccak256(abi.encode("latheon.pq.ctx", deployChainId, address(this)))), as stage 2.
    pub(crate) fn ctx(&mut self) -> Digest {
        let e = encode_ctx(b"latheon.pq.ctx", &self.chain(), &self.h.this());
        limbs(&self.h.keccak(&e))
    }
    /// keccak256(abi.encode("latheon.v8.ctx", deployChainId, address(this))) mod p, as V8.1.
    pub(crate) fn classic_ctx(&mut self) -> Word {
        let e = encode_ctx(b"latheon.v8.ctx", &self.chain(), &self.h.this());
        bn254::reduce(&self.h.keccak(&e))
    }

    /// Poseidon(a, b) over BN254 by the deployed hasher.
    pub(crate) fn classic_hash(&mut self, hasher: &Address, a: &Word, b: &Word) -> Result<Word, Vec<u8>> {
        let mut call = [0u8; 68];
        put(&mut call, 0, &sel::CLASSIC_HASH);
        put(&mut call, 4, a);
        put(&mut call, 36, b);
        match self.h.static_call(hasher, &call) {
            Some(ret) if ret.len() == 32 && bn254::below_p(&take(&ret, 0)) => Ok(take(&ret, 0)),
            _ => fail("Classic hash failed"),
        }
    }

    pub(crate) fn insert(&mut self, c_leaf: &Word, leaf: &Digest) -> Result<u32, Vec<u8>> {
        let idx = self.next_index();
        require((idx as u64) < 1u64 << DEPTH, "Tree is full")?;
        let hasher = self.load_address(SLOT_CLASSIC_HASHER);
        let mut cur = *leaf;
        let mut c_cur = *c_leaf;
        for i in 0..DEPTH {
            let filled = SLOT_FILLED + 2 * i as u64;
            let c_filled = SLOT_C_FILLED + i as u64;
            if idx >> i & 1 == 0 {
                self.store_digest(filled, &cur);
                cur = hash(TAG_NODE, &cur, &ZEROS[i]);
                self.h.store(&slot(c_filled), &c_cur);
                c_cur = self.classic_hash(&hasher, &c_cur, &bn254::word_of(&C_ZEROS[i]))?;
            } else {
                let left = self.load_digest(filled);
                cur = hash(TAG_NODE, &left, &cur);
                let c_left = self.h.load(&slot(c_filled));
                c_cur = self.classic_hash(&hasher, &c_left, &c_cur)?;
            }
        }
        self.store_digest(SLOT_ROOT, &cur);
        self.add_to_set(SET_ROOT, &digest_bytes(&cur));
        self.h.store(&slot(SLOT_C_ROOT), &c_cur);
        self.add_to_set(SET_C_ROOT, &c_cur);
        let rs = self.roots_slot(idx as u64);
        let rh = self.hash_roots(&c_cur, &cur);
        self.h.store(&rs, &rh);
        self.h
            .store(&slot(SLOT_NEXT_INDEX), &word_u64(idx as u64 + 1));
        Ok(idx)
    }

    pub(crate) fn deposit(&mut self, a: &Args) -> R {
        require(a.len_is(1 + D), "Bad calldata")?;
        let cc = a.word(0).ok_or_else(|| error("Bad calldata"))?;
        let c = a
            .digest(1)
            .ok_or_else(|| error("Commitment out of range"))?;
        require(self.load_u64(SLOT_PAUSED) == 0, "Deposits paused")?;
        require(self.h.value() == self.denomination(), "Wrong amount")?;
        require(
            !is_zero(&cc) && bn254::below_p(&cc),
            "Classic commitment out of range",
        )?;
        require(c != [0; D], "Commitment out of range")?;
        require(
            !self.in_set(SET_C_COMMITMENT, &cc),
            "Classic commitment already in this pool",
        )?;
        require(
            !self.in_set(SET_COMMITMENT, &digest_bytes(&c)),
            "Commitment already in this pool",
        )?;
        self.add_to_set(SET_C_COMMITMENT, &cc);
        self.add_to_set(SET_COMMITMENT, &digest_bytes(&c));
        let idx = self.insert(&cc, &c)?;
        let mut data = Vec::with_capacity(32 * (D + 3));
        data.extend(cc);
        encode_digest(&mut data, &c);
        data.extend(word_u64(idx as u64));
        data.extend(word_u64(self.h.timestamp()));
        let topic = self.h.keccak(EVENT_DEPOSIT);
        self.h.log(&[topic], &data);
        Ok(Vec::new())
    }

    pub(crate) fn settings(&mut self) -> Result<Settings, Vec<u8>> {
        let registry = self.load_address(SLOT_REGISTRY);
        let failed = || error("Registry call failed");
        let ret = self
            .h
            .static_call(&registry, &sel::REGISTRY_VERIFIERS)
            .ok_or_else(failed)?;
        let r = Args { data: &ret };
        require(r.len_is(3), "Registry call failed")?;
        let pq = r.address(0).ok_or_else(failed)?;
        let classic = r.address(1).ok_or_else(failed)?;
        let mode = r.u32(2).ok_or_else(failed)?;
        let mode = match mode {
            m if m == MODE_BOTH as u32 || m == MODE_PQ as u32 || m == MODE_CLASSIC as u32 => {
                m as u8
            }
            _ => return fail("No mode"),
        };
        Ok(Settings { pq, classic, mode })
    }

    pub(crate) fn verify_pq(&mut self, verifier: &Address, public: &[u32], proof: &[u8]) -> bool {
        let n = public.len();
        let mut call = Vec::with_capacity(4 + 32 * (6 + n) + proof.len() + 32);
        call.extend(sel::VERIFY_PQ);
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
        matches!(self.h.static_call(verifier, &call), Some(ret) if ret == word_bool(true))
    }

    /// verifyProof(pA, pB, pC, [root, nullifier, ctx, extDataHash]) on the V8.1 Groth16 verifier.
    pub(crate) fn verify_classic(&mut self, verifier: &Address, proof: &[u8], public: [&Word; 4]) -> bool {
        let mut call = Vec::with_capacity(4 + 32 * 12);
        call.extend(sel::VERIFY_CLASSIC);
        call.extend(proof);
        for p in public {
            call.extend(p);
        }
        matches!(self.h.static_call(verifier, &call), Some(ret) if ret == word_bool(true))
    }

    /// Verifies the parts the caller asks for, for these public values and this ext (five words), with the
    /// registry's verifiers: path A and the fast path's defence use exactly this.
    pub(crate) fn verify_parts(
        &mut self,
        s: &Settings,
        need_classic: bool,
        need_pq: bool,
        p: &Parts,
        ext_words: &[u8],
    ) -> Result<(), Vec<u8>> {
        // One keccak of the call's ext, read two ways: limbs for the STARK, mod p for Groth16.
        let ext_hash = self.h.keccak(ext_words);
        if need_classic {
            require(!is_zero(&s.classic), "No classic verifier")?;
            let ctx = self.classic_ctx();
            let ext = bn254::reduce(&ext_hash);
            require(
                self.verify_classic(&s.classic, p.c_proof, [&p.c_root, &p.c_null, &ctx, &ext]),
                "Invalid classic proof",
            )?;
        }
        if need_pq {
            require(!is_zero(&s.pq), "No post-quantum verifier")?;
            let ctx = self.ctx();
            let ext = limbs(&ext_hash);
            let mut public = [0u32; 4 * D];
            for (v, x) in public
                .iter_mut()
                .zip(p.root.iter().chain(&p.nullifier).chain(&ctx).chain(&ext))
            {
                *v = *x;
            }
            require(self.verify_pq(&s.pq, &public, p.proof), "Invalid proof")?;
        }

        Ok(())
    }

    fn withdraw(&mut self, a: &Args) -> R {
        let bad = || error("Bad calldata");
        let c_root = a.word(W_C_ROOT).ok_or_else(bad)?;
        let c_null = a.word(W_C_NULL).ok_or_else(bad)?;
        let root = a.digest(W_ROOT).ok_or_else(bad)?;
        let nullifier = a.digest(W_NULL).ok_or_else(bad)?;
        let recipient = a.address(W_EXT).ok_or_else(bad)?;
        let relayer = a.address(W_EXT + 1).ok_or_else(bad)?;
        let fee = a.word(W_EXT + 2).ok_or_else(bad)?;
        let payment_ref = a.word(W_EXT + 3).ok_or_else(bad)?;
        let dest_chain = a.u64(W_EXT + 4).ok_or_else(bad)?;
        let c_proof = a
            .data
            .get(32 * W_C_PROOF..32 * W_PROOF_OFFSET)
            .ok_or_else(bad)?;
        require(
            a.u64(W_PROOF_OFFSET) == Some(32 * (W_PROOF_OFFSET as u64 + 1)),
            "Bad calldata",
        )?;
        let proof = a.bytes(W_PROOF_OFFSET).ok_or_else(bad)?;

        let denomination = self.denomination();
        require(!is_zero(&recipient), "Zero recipient")?;
        require(fee <= denomination, "Fee exceeds denomination")?;
        require(is_zero(&fee) || !is_zero(&relayer), "Fee without relayer")?;
        require(dest_chain == self.h.chain_id(), "Wrong destination chain")?;

        let s = self.settings()?;
        let need_classic = s.mode != MODE_PQ;
        let need_pq = s.mode != MODE_CLASSIC;
        // A part the mode does not ask for must be absent, so every withdrawal has one encoding and nothing
        // that looks like a spent nullifier is passed over.
        if !need_classic {
            require(
                is_zero(&c_root) && is_zero(&c_null) && is_zero(c_proof),
                "Classic part not used in this mode",
            )?;
        }
        if !need_pq {
            require(
                root == [0; D] && nullifier == [0; D] && proof.is_empty(),
                "Post-quantum part not used in this mode",
            )?;
        }
        if need_classic {
            require(
                bn254::below_p(&c_root) && self.is_known_classic_root(&c_root),
                "Unknown classic root",
            )?;
            require(bn254::below_p(&c_null), "Classic nullifier out of range")?;
            let state = self.key_state(KEY_CLASSIC, &classic_key(self.h, &c_null));
            require(state != KEY_SPENT, "Note already spent (classic part)")?;
            require(state == KEY_FREE, "Note pending in a fast-path claim")?;
        }
        if need_pq {
            require(self.is_known_root(&root), "Unknown root")?;
            let state = self.key_state(KEY_PQ, &pq_key(self.h, &nullifier));
            require(state != KEY_SPENT, "Note already spent")?;
            require(state == KEY_FREE, "Note pending in a fast-path claim")?;
        }

        let ext_words = a.data.get(32 * W_EXT..32 * (W_EXT + 5)).ok_or_else(bad)?;
        let parts = Parts { c_root, c_null, root, nullifier, c_proof, proof };
        self.verify_parts(&s, need_classic, need_pq, &parts, ext_words)?;

        // Effects before the transfers, written through before the first outgoing call.
        if need_classic {
            let k = classic_key(self.h, &c_null);
            self.set_key(KEY_CLASSIC, &k, KEY_SPENT);
        }
        if need_pq {
            let k = pq_key(self.h, &nullifier);
            self.set_key(KEY_PQ, &k, KEY_SPENT);
        }
        self.h.flush();

        let gas = self.payout_gas();
        require(
            self.h.pay(&recipient, &sub(&denomination, &fee), gas),
            "Native transfer failed",
        )?;
        if !is_zero(&fee) {
            require(self.h.pay(&relayer, &fee, gas), "Fee transfer failed")?;
        }

        let mut data = Vec::with_capacity(32 * (D + 5));
        data.extend(c_null);
        encode_digest(&mut data, &nullifier);
        data.extend(fee);
        data.extend(payment_ref);
        data.extend(word_u64(s.mode as u64));
        data.extend(word_u64(self.h.timestamp()));
        let topics = [
            self.h.keccak(EVENT_WITHDRAWAL),
            word_address(&recipient),
            word_address(&relayer),
        ];
        self.h.log(&topics, &data);
        Ok(Vec::new())
    }

    pub(crate) fn only_guardian(&mut self) -> Result<(), Vec<u8>> {
        let g = self.load_address(SLOT_GUARDIAN);
        require(!is_zero(&g) && self.h.sender() == g, "Not the guardian")
    }

    pub(crate) fn set_deposits_paused(&mut self, a: &Args) -> R {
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

    pub(crate) fn raise_payout_gas(&mut self, a: &Args) -> R {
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

fn one_word(a: &Args) -> Result<Word, Vec<u8>> {
    a.word(0)
        .filter(|_| a.len_is(1))
        .ok_or_else(|| error("Bad calldata"))
}

fn empty(a: &Args) -> Result<(), Vec<u8>> {
    require(a.len_is(0), "Bad calldata")
}

fn ext_ok(a: &Args) -> Result<(), Vec<u8>> {
    let ok = a.len_is(5) && a.address(0).is_some() && a.address(1).is_some();
    require(ok, "Bad calldata")
}

/// The hybrid pool's entry point: calldata in, return data out (Err = revert data).
pub fn run<H: Host>(h: &mut H, input: &[u8]) -> R {
    let mut p = Pool { h };
    require(
        !is_zero(&p.denomination())
            && !is_zero(&p.load_address(SLOT_REGISTRY))
            && !is_zero(&p.load_address(SLOT_CLASSIC_HASHER))
            && p.load_u64(SLOT_CHAIN_ID) != 0,
        "Not initialised",
    )?;
    require(input.len() >= 4, "Unknown function")?;
    let s: [u8; 4] = take(input, 0);
    let a = Args {
        data: input.get(4..).unwrap_or(&[]),
    };
    if let Some(r) = crate::hybrid_fast::run(&mut p, s, &a) {
        let out = r?;
        p.h.flush();
        return Ok(out);
    }
    if s != sel::DEPOSIT {
        require(is_zero(&p.h.value()), "Not payable")?;
    }
    if matches!(
        s,
        sel::DEPOSIT | sel::WITHDRAW | sel::SET_DEPOSITS_PAUSED | sel::RAISE_PAYOUT_GAS
    ) {
        require(!p.h.reentrant(), "Reentrant call")?;
    }
    let digest_out = |d: Digest| {
        let mut out = Vec::new();
        encode_digest(&mut out, &d);
        out
    };
    let out = match s {
        sel::DEPOSIT => p.deposit(&a),
        sel::WITHDRAW => p.withdraw(&a),
        sel::SET_DEPOSITS_PAUSED => p.set_deposits_paused(&a),
        sel::RAISE_PAYOUT_GAS => p.raise_payout_gas(&a),
        sel::DENOMINATION => empty(&a).map(|_| p.denomination().to_vec()),
        sel::REGISTRY => empty(&a).map(|_| word_address(&p.load_address(SLOT_REGISTRY)).to_vec()),
        sel::CLASSIC_HASHER => empty(&a).map(|_| word_address(&p.load_address(SLOT_CLASSIC_HASHER)).to_vec()),
        sel::GUARDIAN => empty(&a).map(|_| word_address(&p.load_address(SLOT_GUARDIAN)).to_vec()),
        sel::DEPLOY_CHAIN_ID => empty(&a).map(|_| word_u64(p.load_u64(SLOT_CHAIN_ID)).to_vec()),
        sel::TOKEN => empty(&a).map(|_| word_address(&[0; 20]).to_vec()),
        sel::NEXT_INDEX => empty(&a).map(|_| word_u64(p.next_index() as u64).to_vec()),
        sel::MODE => empty(&a).and_then(|_| p.settings().map(|s| word_u64(s.mode as u64).to_vec())),
        sel::DEPOSITS_PAUSED => empty(&a).map(|_| word_bool(p.load_u64(SLOT_PAUSED) != 0).to_vec()),
        sel::PAYOUT_GAS => empty(&a).map(|_| word_u64(p.payout_gas()).to_vec()),
        sel::CURRENT_ROOT => empty(&a).map(|_| digest_out(p.current_root())),
        sel::CTX => empty(&a).map(|_| digest_out(p.ctx())),
        sel::CLASSIC_ROOT => empty(&a).map(|_| p.classic_root().to_vec()),
        sel::CLASSIC_CTX => empty(&a).map(|_| p.classic_ctx().to_vec()),
        sel::IS_KNOWN_ROOT => one_digest(&a).map(|d| word_bool(p.is_known_root(&d)).to_vec()),
        sel::IS_SPENT => {
            one_digest(&a).map(|d| {
                let k = pq_key(p.h, &d);
                word_bool(p.key_state(KEY_PQ, &k) == KEY_SPENT).to_vec()
            })
        }
        sel::COMMITMENT_IN_POOL => {
            one_digest(&a).map(|d| word_bool(p.in_set(SET_COMMITMENT, &digest_bytes(&d))).to_vec())
        }
        sel::IS_KNOWN_CLASSIC_ROOT => {
            one_word(&a).map(|w| word_bool(p.is_known_classic_root(&w)).to_vec())
        }
        sel::IS_CLASSIC_SPENT => {
            one_word(&a).map(|w| {
                let k = classic_key(p.h, &w);
                word_bool(p.key_state(KEY_CLASSIC, &k) == KEY_SPENT).to_vec()
            })
        }
        sel::CLASSIC_COMMITMENT_IN_POOL => {
            one_word(&a).map(|w| word_bool(p.in_set(SET_C_COMMITMENT, &w)).to_vec())
        }
        sel::EXT_DATA_HASH => ext_ok(&a).map(|_| digest_out(limbs(&p.h.keccak(a.data)))),
        sel::CLASSIC_EXT_DATA_HASH => {
            ext_ok(&a).map(|_| bn254::reduce(&p.h.keccak(a.data)).to_vec())
        }
        _ => fail("Unknown function"),
    }?;
    p.h.flush();
    Ok(out)
}
