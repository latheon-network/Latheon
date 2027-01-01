//! Path C of the hybrid pool: 78-byte claims, front vault, disputes through path A's verifiers, finalization.
//! Specification: `docs/pq-fast-path-spec.md`; mechanism: `docs/pq-compact-settlement.md`.
//!
//! Storage (besides `hybrid.rs`): nullifier keys (tags 7, 8) shared with path A; roots by deposit index (tag 9);
//! relayers (tags 10, 11, slot 100); batches (tag 12, slot 101); claim states (tag 13); parameters W, D, C, B in
//! W and D in slots 96-97, written by the deployment transaction; the bonds C, B and M come from the
//! registry (timelocked changes), and every batch and challenge keeps the bonds it started with (slots 16-55 and 64-83 hold the trees' filled nodes).
//! With W = 0 the fast path is off.
//!
//! Not reviewed, not audited, not deployed, not for real funds.
use crate::abi::*;
use crate::hash::D;
use crate::host::{Address, Host, Word};
use crate::hybrid::*;
use crate::hybrid_registry::{MODE_CLASSIC, MODE_PQ};
use alloc::vec::Vec;

pub const SLOT_W: u64 = 96;
pub const SLOT_D: u64 = 97;
const SLOT_RELAYER_COUNT: u64 = 100;
const SLOT_BATCH_COUNT: u64 = 101;
const TAG_RELAYER: u8 = 10;
const TAG_RELAYER_OF: u8 = 11;
const TAG_BATCH: u8 = 12;
const TAG_CLAIM: u8 = 13;
const TAG_OWED: u8 = 14;
const TAG_OPERATOR: u8 = 15;
// Relayer fields.
const F_ADDRESS: u8 = 0;
const F_STAKE: u8 = 1;
const F_LOCKED: u8 = 2;
const F_VAULT: u8 = 3;
const F_MISSING: u8 = 4; // challenges over a missing proof that were then defended
// Claim states.
pub const CLAIM_OPEN: u8 = 0;
pub const CLAIM_CHALLENGED: u8 = 1;
pub const CLAIM_DEFENDED: u8 = 2;
pub const CLAIM_CANCELLED: u8 = 3;
// Kinds of challenge (spec §8, decision of 28 December 2026).
/// The challenger has the proof and it does not verify: bond C, which goes to a successful defender.
pub const KIND_INVALID: u8 = 1;
/// The challenger found no proof: bond M, about the cost of posting the defence, which goes to the defender and
/// pays exactly that; the relayer's count of such challenges is public.
pub const KIND_MISSING: u8 = 2;

pub const CLAIM_BYTES: usize = 78;
pub const MAX_CLAIMS: usize = 32;
pub const FEE_UNITS: u128 = 1_000_000;
pub const MAX_URL: usize = 256;

pub mod sel {
    pub const REGISTER_RELAYER: [u8; 4] = [0x6f, 0x5a, 0x4e, 0x38]; // registerRelayer(string)
    pub const STAKE: [u8; 4] = [0x3a, 0x4b, 0x66, 0xf1]; // stake()
    pub const UNSTAKE: [u8; 4] = [0x2e, 0x17, 0xde, 0x78]; // unstake(uint256)
    pub const FUND: [u8; 4] = [0xb6, 0x0d, 0x42, 0x88]; // fund()
    pub const UNFUND: [u8; 4] = [0xd4, 0x13, 0x84, 0xf2]; // unfund(uint256)
    pub const CLAIM_BATCH: [u8; 4] = [0x75, 0xe3, 0x85, 0x2f]; // claimBatch(bytes,bool)
    pub const SET_OPERATOR: [u8; 4] = [0x55, 0x8a, 0x72, 0x97]; // setOperator(address,bool)
    pub const IS_OPERATOR: [u8; 4] = [0xa4, 0x80, 0x47, 0xba]; // isOperator(uint256,address)
    pub const CHALLENGE: [u8; 4] = [0x9d, 0x78, 0xa4, 0x15]; // challenge(uint256,bytes,uint256,uint8)
    pub const DEFEND: [u8; 4] = [0x81, 0x7e, 0x42, 0xc6]; // defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)
    pub const EXPIRE: [u8; 4] = [0x38, 0xce, 0x32, 0xf2]; // expire(uint256,bytes,uint256)
    pub const FINALIZE: [u8; 4] = [0x2a, 0x49, 0x95, 0x57]; // finalize(uint256,bytes,uint256)
    pub const COLLECT: [u8; 4] = [0x06, 0xec, 0x16, 0xf8]; // collect(address)
    pub const OWED: [u8; 4] = [0xdf, 0x18, 0xe0, 0x47]; // owed(address)
    pub const RELAYER: [u8; 4] = [0xb8, 0xae, 0x00, 0x02]; // relayer(uint256)
    pub const RELAYER_INDEX: [u8; 4] = [0xc2, 0x29, 0x27, 0xd4]; // relayerIndex(address)
    pub const BATCH: [u8; 4] = [0x0e, 0xaa, 0x75, 0xfe]; // batch(uint256)
    pub const CLAIM_STATE: [u8; 4] = [0xde, 0x5e, 0x80, 0xab]; // claimState(uint256,uint256)
    pub const FAST_PATH_PARAMS: [u8; 4] = [0x65, 0xd7, 0x86, 0xce]; // fastPathParams()
    pub const ROOTS_HASH: [u8; 4] = [0x70, 0xba, 0x5d, 0x34]; // rootsHash(uint256)
    pub const CLAIM_EXT_DATA_HASH: [u8; 4] = [0x43, 0xe1, 0x1c, 0xe0]; // claimExtDataHash(bytes)
}

pub const EVENT_RELAYER_REGISTERED: &[u8] = b"RelayerRegistered(uint256,address,string)";
pub const EVENT_RELAYER_FUNDS: &[u8] = b"RelayerFunds(uint256,uint256,uint256,uint256)";
pub const EVENT_OPERATOR: &[u8] = b"OperatorSet(uint256,address,bool)";
pub const EVENT_CLAIM_BATCH: &[u8] = b"ClaimBatch(uint256,uint256,bool,bytes)";
pub const EVENT_CHALLENGED: &[u8] = b"Challenged(uint256,uint256,address,uint8)";
pub const EVENT_DEFENDED: &[u8] = b"Defended(uint256,uint256,address)";
pub const EVENT_EXPIRED: &[u8] = b"Expired(uint256,uint256)";
/// Finalized(batch, mask of the claims settled by this call).
pub const EVENT_FINALIZED: &[u8] = b"Finalized(uint256,uint256)";
pub const EVENT_PAYOUT_OWED: &[u8] = b"PayoutOwed(address,uint256)";
pub const EVENT_COLLECTED: &[u8] = b"Collected(address,uint256)";

/// One parsed claim (spec §2).
pub struct Claim {
    pub pq: Key,
    pub classic: Key,
    pub index: u32,
    pub recipient: Address,
    pub fee_units: u32,
    pub relayer: u16,
    pub reference: [u8; 16],
}

pub fn parse_claim(b: &[u8]) -> Claim {
    Claim {
        pq: take(b, 0),
        classic: take(b, 16),
        index: u32::from_be_bytes(take(b, 32)),
        recipient: take(b, 36),
        fee_units: u32::from_be_bytes(take(b, 56)),
        relayer: u16::from_be_bytes(take(b, 60)),
        reference: take(b, 62),
    }
}

/// Batch record, packed in one word: relayer u16, time u64, mode u8, fronted u8, count u8, open u16, done u8,
/// settled u32 (bit k: claim k finalized or cancelled; done when every claim is).
#[derive(Clone, Copy)]
pub struct Batch {
    pub relayer: u16,
    pub time: u64,
    pub mode: u8,
    pub fronted: bool,
    pub count: u8,
    pub open: u16,
    pub done: bool,
    pub settled: u32,
}

impl Batch {
    fn pack(&self) -> Word {
        let mut w = [0u8; 32];
        put(&mut w, 0, &self.relayer.to_be_bytes());
        put(&mut w, 2, &self.time.to_be_bytes());
        w[10] = self.mode;
        w[11] = self.fronted as u8;
        w[12] = self.count;
        put(&mut w, 13, &self.open.to_be_bytes());
        w[15] = self.done as u8;
        put(&mut w, 16, &self.settled.to_be_bytes());
        w
    }
    fn unpack(w: &Word) -> Batch {
        Batch {
            relayer: u16::from_be_bytes(take(w, 0)),
            time: u64::from_be_bytes(take(w, 2)),
            mode: w[10],
            fronted: w[11] != 0,
            count: w[12],
            open: u16::from_be_bytes(take(w, 13)),
            done: w[15] != 0,
            settled: u32::from_be_bytes(take(w, 16)),
        }
    }
    fn settle(&mut self, k: u8) {
        self.settled |= 1u32 << k;
        self.done = self.settled.count_ones() == self.count as u32;
    }
}

fn word_u128(v: u128) -> Word {
    let mut w = [0u8; 32];
    put(&mut w, 16, &v.to_be_bytes());
    w
}

fn u128_of(w: &Word) -> Option<u128> {
    w.iter().take(16).all(|&b| b == 0).then(|| u128::from_be_bytes(take(w, 16)))
}

fn bad() -> Vec<u8> {
    error("Bad calldata")
}

/// A `bytes` argument whose offset word is `i` and whose data must start at `off` (canonical encoding).
/// Returns the data and the offset right after its padding.
fn bytes_at<'a>(a: &Args<'a>, i: usize, off: usize) -> Option<(&'a [u8], usize)> {
    if a.u64(i)? as usize != off {
        return None;
    }
    let len = Args { data: a.data.get(off..)? }.u64(0)? as usize;
    let start = off.checked_add(32)?;
    let end = start.checked_add(len)?;
    let padded = start.checked_add(len.div_ceil(32) * 32)?;
    if a.data.get(end..padded)?.iter().any(|&b| b != 0) {
        return None;
    }
    Some((a.data.get(start..end)?, padded))
}

impl<H: Host> Pool<'_, H> {
    fn tagged(&self, parts: &[&[u8]]) -> Word {
        let mut b = Vec::with_capacity(32);
        for p in parts {
            b.extend_from_slice(p);
        }
        self.h.keccak(&b)
    }
    fn load_at(&mut self, key: &Word) -> Word {
        self.h.load(key)
    }
    fn word_at_u64(&mut self, n: u64) -> u64 {
        u64::from_be_bytes(take(&self.h.load(&slot(n)), 24))
    }
    fn u128_at(&mut self, key: &Word) -> u128 {
        u128::from_be_bytes(take(&self.h.load(key), 16))
    }

    fn windows(&mut self) -> (u64, u64) {
        (self.word_at_u64(SLOT_W), self.word_at_u64(SLOT_D))
    }
    fn fast_path_on(&mut self) -> Result<(u64, u64), Vec<u8>> {
        let p = self.windows();
        require(p.0 > 0, "Fast path off")?;
        Ok(p)
    }
    /// (C, B, M) from the registry.
    fn bonds(&mut self) -> Result<(u128, u128, u128), Vec<u8>> {
        let registry = self.load_address(SLOT_REGISTRY);
        let ret = self
            .h
            .static_call(&registry, &crate::hybrid_registry::sel::BONDS)
            .filter(|r| r.len() == 96)
            .ok_or_else(|| error("Registry call failed"))?;
        let r = Args { data: &ret };
        let get = |i: usize| r.word(i).and_then(|w| u128_of(&w)).unwrap_or(0);
        Ok((get(0), get(1), get(2)))
    }
    fn bond_of(&mut self, kind: u8) -> Result<u128, Vec<u8>> {
        let (c, _, m) = self.bonds()?;
        Ok(if kind == KIND_MISSING { m } else { c })
    }
    /// The bond a challenge was paid with.
    fn paid_bond(&mut self, b: u64, k: u8) -> u128 {
        let key = self.tagged(&[&[TAG_CLAIM], &b.to_be_bytes(), &[k, 1]]);
        self.u128_at(&key)
    }
    fn set_paid_bond(&mut self, b: u64, k: u8, v: u128) {
        let key = self.tagged(&[&[TAG_CLAIM], &b.to_be_bytes(), &[k, 1]]);
        self.h.store(&key, &word_u128(v));
    }
    /// The stake per claim a batch locked.
    fn batch_bond(&mut self, b: u64) -> u128 {
        let key = self.batch_key(b, 2);
        self.u128_at(&key)
    }

    fn denom128(&mut self) -> Result<u128, Vec<u8>> {
        u128_of(&self.denomination()).ok_or_else(|| error("Denomination too large"))
    }

    // ---------- Relayers ----------

    fn relayer_key(&self, index: u16, field: u8) -> Word {
        self.tagged(&[&[TAG_RELAYER], &index.to_be_bytes(), &[field]])
    }
    fn relayer_field(&mut self, index: u16, field: u8) -> u128 {
        let k = self.relayer_key(index, field);
        self.u128_at(&k)
    }
    fn set_relayer_field(&mut self, index: u16, field: u8, v: u128) {
        let k = self.relayer_key(index, field);
        self.h.store(&k, &word_u128(v));
    }
    fn relayer_address(&mut self, index: u16) -> Address {
        let k = self.relayer_key(index, F_ADDRESS);
        take(&self.load_at(&k), 12)
    }
    fn index_of(&mut self, who: &Address) -> u16 {
        let k = self.tagged(&[&[TAG_RELAYER_OF], who]);
        u16::from_be_bytes(take(&self.load_at(&k), 30))
    }
    fn caller_index(&mut self) -> Result<u16, Vec<u8>> {
        let me = self.h.sender();
        let i = self.index_of(&me);
        require(i != 0, "Not a registered relayer")?;
        Ok(i)
    }
    fn log_funds(&mut self, index: u16) {
        let mut data = Vec::with_capacity(96);
        for f in [F_STAKE, F_LOCKED, F_VAULT] {
            data.extend(word_u128(self.relayer_field(index, f)));
        }
        let topics = [self.h.keccak(EVENT_RELAYER_FUNDS), word_u64(index as u64)];
        self.h.log(&topics, &data);
    }

    fn register_relayer(&mut self, a: &Args) -> R {
        self.fast_path_on()?;
        let url = a.bytes(0).filter(|_| a.u64(0) == Some(0x20)).ok_or_else(bad)?;
        require(url.len() <= MAX_URL, "URL too long")?;
        let me = self.h.sender();
        require(self.index_of(&me) == 0, "Already registered")?;
        let count = self.word_at_u64(SLOT_RELAYER_COUNT);
        require(count < u16::MAX as u64, "Too many relayers")?;
        let index = count as u16 + 1;
        self.h.store(&slot(SLOT_RELAYER_COUNT), &word_u64(index as u64));
        let k = self.relayer_key(index, F_ADDRESS);
        self.h.store(&k, &word_address(&me));
        let k = self.tagged(&[&[TAG_RELAYER_OF], &me]);
        self.h.store(&k, &word_u64(index as u64));
        let mut data = Vec::with_capacity(64 + url.len() + 32);
        data.extend(word_u64(0x20));
        data.extend(word_u64(url.len() as u64));
        data.extend(url);
        data.resize(data.len() + (32 - url.len() % 32) % 32, 0);
        let topics = [self.h.keccak(EVENT_RELAYER_REGISTERED), word_u64(index as u64), word_address(&me)];
        self.h.log(&topics, &data);
        Ok(word_u64(index as u64).to_vec())
    }

    // ---------- Operators: a contract that may claim in a relayer's name (the payment contract, hybrid_pay.rs) ----------

    fn operator_key(&self, index: u16, who: &Address) -> Word {
        self.tagged(&[&[TAG_OPERATOR], &index.to_be_bytes(), who])
    }
    fn is_operator(&mut self, index: u16, who: &Address) -> bool {
        let k = self.operator_key(index, who);
        !is_zero(&self.load_at(&k))
    }
    /// setOperator(who, on): `who` may call claimBatch with this relayer's stake and vault. It can do nothing else
    /// for the relayer, but false claims it makes cost the relayer's money, so only a contract that checks who
    /// calls it belongs here.
    fn set_operator(&mut self, a: &Args) -> R {
        let who = a.address(0).filter(|_| a.len_is(2)).ok_or_else(bad)?;
        let on = a.bool(1).ok_or_else(bad)?;
        let i = self.caller_index()?;
        let k = self.operator_key(i, &who);
        self.h.store(&k, &word_bool(on));
        let topics = [self.h.keccak(EVENT_OPERATOR), word_u64(i as u64), word_address(&who)];
        self.h.log(&topics, &word_bool(on));
        Ok(Vec::new())
    }

    /// stake() and fund(): coin in.
    fn add_funds(&mut self, a: &Args, field: u8) -> R {
        require(a.len_is(0), "Bad calldata")?;
        let i = self.caller_index()?;
        let v = u128_of(&self.h.value()).ok_or_else(|| error("Amount too large"))?;
        require(v > 0, "Zero amount")?;
        let cur = self.relayer_field(i, field);
        self.set_relayer_field(i, field, cur.checked_add(v).ok_or_else(|| error("Amount too large"))?);
        self.log_funds(i);
        Ok(Vec::new())
    }

    /// unstake(amount) and unfund(amount): coin out, only what no pending claim holds.
    fn take_funds(&mut self, a: &Args, field: u8) -> R {
        let amount = a.word(0).filter(|_| a.len_is(1)).ok_or_else(bad)?;
        let amount = u128_of(&amount).ok_or_else(|| error("Amount too large"))?;
        let i = self.caller_index()?;
        let cur = self.relayer_field(i, field);
        let held = if field == F_STAKE { self.relayer_field(i, F_LOCKED) } else { 0 };
        require(amount > 0 && amount <= cur - held, "More than is free")?;
        self.set_relayer_field(i, field, cur - amount);
        self.log_funds(i);
        self.h.flush();
        let me = self.h.sender();
        let gas = self.payout_gas();
        require(self.h.pay(&me, &word_u128(amount), gas), "Native transfer failed")?;
        Ok(Vec::new())
    }

    // ---------- Claims ----------

    fn batch_key(&self, b: u64, field: u8) -> Word {
        self.tagged(&[&[TAG_BATCH], &b.to_be_bytes(), &[field]])
    }
    fn load_batch(&mut self, b: u64) -> Result<(Word, Batch), Vec<u8>> {
        let hk = self.batch_key(b, 0);
        let mk = self.batch_key(b, 1);
        let hash = self.load_at(&hk);
        require(!is_zero(&hash), "Unknown batch")?;
        let meta = self.load_at(&mk);
        Ok((hash, Batch::unpack(&meta)))
    }
    fn store_batch(&mut self, b: u64, batch: &Batch) {
        let mk = self.batch_key(b, 1);
        self.h.store(&mk, &batch.pack());
    }
    /// The batch's claims, checked against its record.
    fn batch_claims(&mut self, b: u64, claims: &[u8]) -> Result<Batch, Vec<u8>> {
        let (hash, batch) = self.load_batch(b)?;
        require(self.h.keccak(claims) == hash, "Claims do not match the batch")?;
        Ok(batch)
    }
    fn claim_key(&self, b: u64, k: u8) -> Word {
        self.tagged(&[&[TAG_CLAIM], &b.to_be_bytes(), &[k]])
    }
    /// (challenger, challenge time, state, kind)
    fn claim_state(&mut self, b: u64, k: u8) -> (Address, u64, u8, u8) {
        let key = self.claim_key(b, k);
        let w = self.load_at(&key);
        (take(&w, 0), u64::from_be_bytes(take(&w, 20)), w[28], w[29])
    }
    fn set_claim_state(&mut self, b: u64, k: u8, who: &Address, time: u64, state: u8, kind: u8) {
        let mut w = [0u8; 32];
        put(&mut w, 0, who);
        put(&mut w, 20, &time.to_be_bytes());
        w[28] = state;
        w[29] = kind;
        let key = self.claim_key(b, k);
        self.h.store(&key, &w);
    }

    /// The five ext words the claim's proofs are made for (spec §2).
    pub(crate) fn claim_ext(&mut self, c: &Claim) -> Result<[u8; 160], Vec<u8>> {
        require(c.fee_units as u128 <= FEE_UNITS, "Fee exceeds denomination")?;
        let denom = self.denom128()?;
        let fee = denom.checked_mul(c.fee_units as u128).ok_or_else(|| error("Denomination too large"))? / FEE_UNITS;
        let relayer = self.relayer_address(c.relayer);
        require(!is_zero(&relayer), "Unknown relayer")?;
        let mut e = [0u8; 160];
        put(&mut e, 0, &word_address(&c.recipient));
        put(&mut e, 32, &word_address(&relayer));
        put(&mut e, 64, &word_u128(fee));
        put(&mut e, 96, &c.reference);
        put(&mut e, 128, &word_u64(self.h.chain_id()));
        Ok(e)
    }

    fn fee_of(&mut self, c: &Claim) -> Result<u128, Vec<u8>> {
        let denom = self.denom128()?;
        Ok(denom.checked_mul(c.fee_units as u128).ok_or_else(|| error("Denomination too large"))? / FEE_UNITS)
    }

    fn claim_batch(&mut self, a: &Args) -> R {
        self.fast_path_on()?;
        let (_, bond, _) = self.bonds()?;
        require(bond > 0, "Fast path off")?;
        let claims = a.bytes(0).filter(|_| a.u64(0) == Some(0x40)).ok_or_else(bad)?;
        let fronted = a.bool(1).ok_or_else(bad)?;
        let n = claims.len() / CLAIM_BYTES;
        require(claims.len() % CLAIM_BYTES == 0 && n >= 1, "Bad claims")?;
        require(n <= MAX_CLAIMS, "Too many claims")?;
        let sender = self.h.sender();
        let mut me = self.index_of(&sender);
        if me == 0 {
            // An operator claims for the relayer its claims name.
            me = parse_claim(claims).relayer;
            require(self.is_operator(me, &sender), "Not a registered relayer")?;
        }
        let s = self.settings()?;
        let need_c = s.mode != MODE_PQ;
        let need_pq = s.mode != MODE_CLASSIC;
        let next = self.next_index() as u64;
        let denom = self.denom128()?;

        let parsed: Vec<Claim> = claims.chunks_exact(CLAIM_BYTES).map(parse_claim).collect();
        let mut front = 0u128;
        for (i, c) in parsed.iter().enumerate() {
            require(c.relayer == me, "Claim names another relayer")?;
            require((c.index as u64) < next, "No such deposit")?;
            require(c.fee_units as u128 <= FEE_UNITS, "Fee exceeds denomination")?;
            require(c.recipient != [0; 20], "Zero recipient")?;
            // A contract learns what it is paid for only in the call that pays it. Without this rule a relayer could take a
            // payment's proofs past the payment contract: the coin, refused there, would be owed to it for ever.
            require(fronted || !self.h.has_code(&c.recipient), "A contract must be paid at once")?;
            require((c.classic != [0; 16]) == need_c, "Classic key does not fit the mode")?;
            require((c.pq != [0; 16]) == need_pq, "Post-quantum key does not fit the mode")?;
            if need_c {
                require(self.key_state(KEY_CLASSIC, &c.classic) == KEY_FREE, "Classic key not free")?;
            }
            if need_pq {
                require(self.key_state(KEY_PQ, &c.pq) == KEY_FREE, "Key not free")?;
            }
            for o in &parsed[..i] {
                require(!need_c || o.classic != c.classic, "Duplicate classic key")?;
                require(!need_pq || o.pq != c.pq, "Duplicate key")?;
            }
            front += denom - self.fee_of(c)?;
        }

        let stake = self.relayer_field(me, F_STAKE);
        let locked = self.relayer_field(me, F_LOCKED);
        let need = bond * n as u128;
        require(stake - locked >= need, "Not enough free stake")?;
        self.set_relayer_field(me, F_LOCKED, locked + need);
        if fronted {
            let vault = self.relayer_field(me, F_VAULT);
            require(vault >= front, "Not enough in the vault")?;
            self.set_relayer_field(me, F_VAULT, vault - front);
        }

        let b = self.word_at_u64(SLOT_BATCH_COUNT) + 1;
        require(b < KEY_SPENT, "Too many batches")?;
        self.h.store(&slot(SLOT_BATCH_COUNT), &word_u64(b));
        for c in &parsed {
            if need_c {
                self.set_key(KEY_CLASSIC, &c.classic, b);
            }
            if need_pq {
                self.set_key(KEY_PQ, &c.pq, b);
            }
        }
        let hk = self.batch_key(b, 0);
        let hash = self.h.keccak(claims);
        self.h.store(&hk, &hash);
        let time = self.h.timestamp();
        let batch = Batch { relayer: me, time, mode: s.mode, fronted, count: n as u8, open: 0, done: false, settled: 0, };
        self.store_batch(b, &batch);
        let bk = self.batch_key(b, 2);
        self.h.store(&bk, &word_u128(bond));
        self.log_funds(me);
        let mut data = Vec::with_capacity(96 + claims.len() + 32);
        data.extend(word_bool(fronted));
        data.extend(word_u64(0x40));
        data.extend(word_u64(claims.len() as u64));
        data.extend(claims);
        data.resize(data.len() + (32 - claims.len() % 32) % 32, 0);
        let topics = [self.h.keccak(EVENT_CLAIM_BATCH), word_u64(b), word_u64(me as u64)];
        self.h.log(&topics, &data);
        self.h.flush();

        if fronted {
            let gas = self.payout_gas();
            for c in &parsed {
                let amount = denom - self.fee_of(c)?;
                require(self.h.pay(&c.recipient, &word_u128(amount), gas), "Native transfer failed")?;
            }
        }
        Ok(word_u64(b).to_vec())
    }

    /// (batch, claims, k) for challenge and expire: uint256, bytes, uint256.
    fn batch_claim_args<'c>(a: &Args<'c>) -> Result<(u64, &'c [u8], u8), Vec<u8>> {
        let b = a.u64(0).ok_or_else(bad)?;
        let k = a.u64(2).ok_or_else(bad)?;
        let claims = a.bytes(1).filter(|_| a.u64(1) == Some(0x60)).ok_or_else(bad)?;
        require(k < MAX_CLAIMS as u64, "No such claim")?;
        Ok((b, claims, k as u8))
    }

    fn challenge(&mut self, a: &Args) -> R {
        let (w, _) = self.fast_path_on()?;
        // uint256 b, bytes claims, uint256 k, uint8 kind
        let b = a.u64(0).ok_or_else(bad)?;
        let k = a.u64(2).ok_or_else(bad)?;
        let kind = a.u64(3).ok_or_else(bad)?;
        let claims = a.bytes(1).filter(|_| a.u64(1) == Some(0x80)).ok_or_else(bad)?;
        require(k < MAX_CLAIMS as u64, "No such claim")?;
        require(kind == KIND_INVALID as u64 || kind == KIND_MISSING as u64, "Unknown kind of challenge")?;
        let (k, kind) = (k as u8, kind as u8);
        let mut batch = self.batch_claims(b, claims)?;
        let bond = self.bond_of(kind)?;
        require(bond > 0, "Challenge kind off")?;
        require(self.h.value() == word_u128(bond), "Wrong challenge bond")?;
        require((k as usize) < batch.count as usize, "No such claim")?;
        require(!batch.done && self.h.timestamp() < batch.time + w, "Challenge window over")?;
        let (_, _, state, _) = self.claim_state(b, k);
        require(state == CLAIM_OPEN, "Claim already challenged")?;
        let me = self.h.sender();
        let now = self.h.timestamp();
        self.set_claim_state(b, k, &me, now, CLAIM_CHALLENGED, kind);
        self.set_paid_bond(b, k, bond);
        batch.open += 1;
        self.store_batch(b, &batch);
        let topics = [self.h.keccak(EVENT_CHALLENGED), word_u64(b), word_address(&me)];
        self.h.log(&topics, &[word_u64(k as u64), word_u64(kind as u64)].concat());
        Ok(Vec::new())
    }

    fn defend(&mut self, a: &Args) -> R {
        let (_, window_d) = self.fast_path_on()?;
        // uint256 b, uint256 k, uint256 cRoot, uint256 cNull, uint32[9] root, uint32[9] nullifier,
        // uint256[8] cProof, bytes claims, bytes proof
        const W_ROOT: usize = 4;
        const W_NULL: usize = W_ROOT + D;
        const W_CPROOF: usize = W_NULL + D;
        const W_OFF: usize = W_CPROOF + 8;
        let b = a.u64(0).ok_or_else(bad)?;
        let k = a.u64(1).ok_or_else(bad)?;
        let c_root = a.word(2).ok_or_else(bad)?;
        let c_null = a.word(3).ok_or_else(bad)?;
        let root = a.digest(W_ROOT).ok_or_else(bad)?;
        let nullifier = a.digest(W_NULL).ok_or_else(bad)?;
        let c_proof = a.data.get(32 * W_CPROOF..32 * W_OFF).ok_or_else(bad)?;
        let (claims, next) = bytes_at(a, W_OFF, 32 * (W_OFF + 2)).ok_or_else(bad)?;
        let (proof, end) = bytes_at(a, W_OFF + 1, next).ok_or_else(bad)?;
        require(end == a.data.len(), "Bad calldata")?;
        require(k < MAX_CLAIMS as u64, "No such claim")?;
        let k = k as u8;

        let mut batch = self.batch_claims(b, claims)?;
        require((k as usize) < batch.count as usize, "No such claim")?;
        let (_, time, state, kind) = self.claim_state(b, k);
        require(state == CLAIM_CHALLENGED, "Claim not challenged")?;
        require(self.h.timestamp() < time + window_d, "Defence window over")?;
        let c = parse_claim(&claims[CLAIM_BYTES * k as usize..]);

        // The batch's mode says which parts the claim stands on. The registry never moves from one single mode
        // to the other, so the current mode is either the batch's or BOTH, and both still trust these parts.
        let need_c = batch.mode != MODE_PQ;
        let need_pq = batch.mode != MODE_CLASSIC;
        require(self.roots_hash(c.index as u64) == self.hash_roots(&c_root, &root), "Roots do not match the deposit")?;
        if need_c {
            require(classic_key(self.h, &c_null) == c.classic, "Classic nullifier does not match the claim")?;
        }
        if need_pq {
            require(pq_key(self.h, &nullifier) == c.pq, "Nullifier does not match the claim")?;
        }
        let ext = self.claim_ext(&c)?;
        let s = self.settings()?;
        let parts = Parts { c_root, c_null, root, nullifier, c_proof, proof };
        self.verify_parts(&s, need_c, need_pq, &parts, &ext)?;

        let me = self.h.sender();
        let now = self.h.timestamp();
        self.set_claim_state(b, k, &me, now, CLAIM_DEFENDED, kind);
        batch.open -= 1;
        self.store_batch(b, &batch);
        if kind == KIND_MISSING {
            // Public: how often this relayer's proofs had to be forced on chain.
            let r = batch.relayer;
            let n = self.relayer_field(r, F_MISSING);
            self.set_relayer_field(r, F_MISSING, n + 1);
        }
        let bond = self.paid_bond(b, k);
        let topics = [self.h.keccak(EVENT_DEFENDED), word_u64(b), word_address(&me)];
        self.h.log(&topics, &word_u64(k as u64));
        self.h.flush();
        let gas = self.payout_gas();
        require(self.h.pay(&me, &word_u128(bond), gas), "Native transfer failed")?;
        Ok(Vec::new())
    }

    fn expire(&mut self, a: &Args) -> R {
        let (_, window_d) = self.fast_path_on()?;
        let (b, claims, k) = Self::batch_claim_args(a)?;
        let mut batch = self.batch_claims(b, claims)?;
        require((k as usize) < batch.count as usize, "No such claim")?;
        let (challenger, time, state, kind) = self.claim_state(b, k);
        require(state == CLAIM_CHALLENGED, "Claim not challenged")?;
        require(self.h.timestamp() >= time + window_d, "Defence window not over")?;
        let bond_c = self.paid_bond(b, k);
        let bond_b = self.batch_bond(b);
        let c = parse_claim(&claims[CLAIM_BYTES * k as usize..]);
        // The note was never paid from the pool: its keys are free again.
        if batch.mode != MODE_PQ {
            self.set_key(KEY_CLASSIC, &c.classic, KEY_FREE);
        }
        if batch.mode != MODE_CLASSIC {
            self.set_key(KEY_PQ, &c.pq, KEY_FREE);
        }
        self.set_claim_state(b, k, &challenger, time, CLAIM_CANCELLED, kind);
        batch.open -= 1;
        batch.settle(k);
        self.store_batch(b, &batch);
        // The relayer's stake for this claim goes to the challenger.
        let r = batch.relayer;
        let stake = self.relayer_field(r, F_STAKE);
        let locked = self.relayer_field(r, F_LOCKED);
        self.set_relayer_field(r, F_STAKE, stake - bond_b);
        self.set_relayer_field(r, F_LOCKED, locked - bond_b);
        self.log_funds(r);
        let topics = [self.h.keccak(EVENT_EXPIRED), word_u64(b)];
        self.h.log(&topics, &word_u64(k as u64));
        self.h.flush();
        // A challenger that refuses the coin must not keep the claim open: the amount is owed instead.
        self.pay_or_owe(&challenger, bond_b + bond_c)?;
        Ok(Vec::new())
    }

    /// Pays, or records the amount as owed if the receiver refuses it. Used where one receiver's refusal would
    /// otherwise hold up other people's claims (finalize, expire). Call only after the effects are flushed.
    fn pay_or_owe(&mut self, to: &Address, amount: u128) -> Result<(), Vec<u8>> {
        let gas = self.payout_gas();
        if self.h.pay(to, &word_u128(amount), gas) {
            return Ok(());
        }
        let key = self.owed_key(to);
        let sum = self.u128_at(&key).checked_add(amount).ok_or_else(|| error("Amount too large"))?;
        self.h.store(&key, &word_u128(sum));
        let topics = [self.h.keccak(EVENT_PAYOUT_OWED), word_address(to)];
        self.h.log(&topics, &word_u128(amount));
        self.h.flush();
        Ok(())
    }
    fn owed_key(&self, who: &Address) -> Word {
        self.tagged(&[&[TAG_OWED], who])
    }

    /// collect(address who), by anyone: pays `who` what earlier refused payouts left owed to it, and only it.
    fn collect(&mut self, a: &Args) -> R {
        let who = a.address(0).filter(|_| a.len_is(1)).ok_or_else(bad)?;
        let key = self.owed_key(&who);
        let amount = self.u128_at(&key);
        require(amount > 0, "Nothing owed")?;
        self.h.store(&key, &[0u8; 32]);
        let topics = [self.h.keccak(EVENT_COLLECTED), word_address(&who)];
        self.h.log(&topics, &word_u128(amount));
        self.h.flush();
        let gas = self.payout_gas();
        require(self.h.pay(&who, &word_u128(amount), gas), "Native transfer failed")?;
        Ok(Vec::new())
    }

    /// finalize(uint256 b, bytes claims, uint256 mask), by anyone, after the challenge window: settles the claims
    /// chosen by the mask (bit k is claim k) that have no open challenge and are not settled yet. The others are
    /// passed over, so one dispute, or one receiver that refuses its coin, never holds up the rest of the batch.
    fn finalize(&mut self, a: &Args) -> R {
        let (w, _) = self.fast_path_on()?;
        let b = a.u64(0).ok_or_else(bad)?;
        let claims = a.bytes(1).filter(|_| a.u64(1) == Some(0x60)).ok_or_else(bad)?;
        let mask = a.u32(2).ok_or_else(bad)?;
        let mut batch = self.batch_claims(b, claims)?;
        require(!batch.done, "Batch already finalized")?;
        require(self.h.timestamp() >= batch.time + w, "Challenge window not over")?;
        let denom = self.denom128()?;
        let bond_b = self.batch_bond(b);
        let mut paid = Vec::with_capacity(batch.count as usize);
        let mut now_settled = 0u32;
        for k in 0..batch.count {
            let bit = 1u32 << k;
            if mask & bit == 0 || batch.settled & bit != 0 {
                continue;
            }
            let (_, _, state, _) = self.claim_state(b, k);
            if state != CLAIM_OPEN && state != CLAIM_DEFENDED {
                continue;
            }
            let c = parse_claim(&claims[CLAIM_BYTES * k as usize..]);
            if batch.mode != MODE_PQ {
                self.set_key(KEY_CLASSIC, &c.classic, KEY_SPENT);
            }
            if batch.mode != MODE_CLASSIC {
                self.set_key(KEY_PQ, &c.pq, KEY_SPENT);
            }
            batch.settle(k);
            now_settled |= bit;
            paid.push(c);
        }
        require(now_settled != 0, "Nothing to finalize")?;
        self.store_batch(b, &batch);
        let r = batch.relayer;
        let locked = self.relayer_field(r, F_LOCKED);
        self.set_relayer_field(r, F_LOCKED, locked - bond_b * paid.len() as u128);
        if batch.fronted {
            let vault = self.relayer_field(r, F_VAULT);
            self.set_relayer_field(r, F_VAULT, vault + denom * paid.len() as u128);
        }
        self.log_funds(r);
        let topics = [self.h.keccak(EVENT_FINALIZED), word_u64(b)];
        self.h.log(&topics, &word_u64(now_settled as u64));
        self.h.flush();
        if !batch.fronted {
            let mut fees = 0u128;
            for c in &paid {
                let fee = self.fee_of(c)?;
                fees += fee;
                self.pay_or_owe(&c.recipient, denom - fee)?;
            }
            if fees > 0 {
                let to = self.relayer_address(r);
                self.pay_or_owe(&to, fees)?;
            }
        }
        Ok(Vec::new())
    }

    // ---------- Views ----------

    fn view(&mut self, s: [u8; 4], a: &Args) -> Option<R> {
        let one = |a: &Args| a.u64(0).filter(|_| a.len_is(1)).ok_or_else(bad);
        Some(match s {
            sel::RELAYER => one(a).and_then(|i| {
                require(i >= 1 && i <= u16::MAX as u64, "Unknown relayer")?;
                let i = i as u16;
                let mut out = word_address(&self.relayer_address(i)).to_vec();
                for f in [F_STAKE, F_LOCKED, F_VAULT, F_MISSING] {
                    out.extend(word_u128(self.relayer_field(i, f)));
                }
                Ok(out)
            }),
            sel::RELAYER_INDEX => a
                .address(0)
                .filter(|_| a.len_is(1))
                .ok_or_else(bad)
                .map(|who| word_u64(self.index_of(&who) as u64).to_vec()),
            sel::IS_OPERATOR => a.address(1).filter(|_| a.len_is(2)).ok_or_else(bad).and_then(|who| {
                let i = a.u64(0).filter(|&i| i <= u16::MAX as u64).ok_or_else(bad)?;
                Ok(word_bool(self.is_operator(i as u16, &who)).to_vec())
            }),
            sel::BATCH => one(a).and_then(|b| {
                let (hash, x) = self.load_batch(b)?;
                let mut out = hash.to_vec();
                for v in [x.relayer as u64, x.time, x.mode as u64, x.fronted as u64, x.count as u64, x.open as u64, x.done as u64, x.settled as u64] {
                    out.extend(word_u64(v));
                }
                Ok(out)
            }),
            sel::CLAIM_STATE => {
                let b = a.u64(0).filter(|_| a.len_is(2)).ok_or_else(bad);
                let k = a.u64(1).filter(|&k| k < MAX_CLAIMS as u64).ok_or_else(bad);
                b.and_then(|b| {
                    let (who, time, state, kind) = self.claim_state(b, k? as u8);
                    Ok([word_address(&who), word_u64(time), word_u64(state as u64), word_u64(kind as u64)].concat())
                })
            }
            sel::FAST_PATH_PARAMS => require(a.len_is(0), "Bad calldata").and_then(|_| {
                let (w, d) = self.windows();
                let (c, b, m) = self.bonds()?;
                Ok([word_u64(w), word_u64(d), word_u128(c), word_u128(b), word_u128(m)].concat())
            }),
            sel::OWED => a.address(0).filter(|_| a.len_is(1)).ok_or_else(bad).map(|who| {
                let key = self.owed_key(&who);
                word_u128(self.u128_at(&key)).to_vec()
            }),
            sel::ROOTS_HASH => one(a).map(|i| self.roots_hash(i).to_vec()),
            sel::CLAIM_EXT_DATA_HASH => {
                let claim = a.bytes(0).filter(|c| a.u64(0) == Some(0x20) && c.len() == CLAIM_BYTES).ok_or_else(bad);
                claim.and_then(|c| {
                    let e = self.claim_ext(&parse_claim(c))?;
                    Ok(self.h.keccak(&e).to_vec())
                })
            }
            _ => return None,
        })
    }
}

/// Path C's part of the pool's entry point: None if the selector is not one of its calls.
pub(crate) fn run<H: Host>(p: &mut Pool<'_, H>, s: [u8; 4], a: &Args) -> Option<R> {
    let writes = matches!(
        s,
        sel::REGISTER_RELAYER
            | sel::STAKE
            | sel::UNSTAKE
            | sel::FUND
            | sel::UNFUND
            | sel::CLAIM_BATCH
            | sel::SET_OPERATOR
            | sel::CHALLENGE
            | sel::DEFEND
            | sel::EXPIRE
            | sel::FINALIZE
            | sel::COLLECT
    );
    let views = matches!(
        s,
        sel::RELAYER
            | sel::RELAYER_INDEX
            | sel::IS_OPERATOR
            | sel::BATCH
            | sel::CLAIM_STATE
            | sel::FAST_PATH_PARAMS
            | sel::ROOTS_HASH
            | sel::OWED
            | sel::CLAIM_EXT_DATA_HASH
    );
    if !writes && !views {
        return None;
    }
    if !matches!(s, sel::STAKE | sel::FUND | sel::CHALLENGE) && !is_zero(&p.h.value()) {
        return Some(fail("Not payable"));
    }
    if writes && p.h.reentrant() {
        return Some(fail("Reentrant call"));
    }
    Some(match s {
        sel::REGISTER_RELAYER => p.register_relayer(a),
        sel::STAKE => p.add_funds(a, F_STAKE),
        sel::FUND => p.add_funds(a, F_VAULT),
        sel::UNSTAKE => p.take_funds(a, F_STAKE),
        sel::UNFUND => p.take_funds(a, F_VAULT),
        sel::CLAIM_BATCH => p.claim_batch(a),
        sel::SET_OPERATOR => p.set_operator(a),
        sel::CHALLENGE => p.challenge(a),
        sel::DEFEND => p.defend(a),
        sel::EXPIRE => p.expire(a),
        sel::FINALIZE => p.finalize(a),
        sel::COLLECT => p.collect(a),
        _ => p.view(s, a)?,
    })
}
