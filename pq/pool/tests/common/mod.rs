//! A small in-memory chain for the native tests: accounts, balances, storage, logs, nested calls with
//! rollback on revert. Gas is not modelled (the local Nitro run in `tools/e2e.py` measures it).
#![allow(dead_code)]
use latheon_pq::{DEFAULT, Statement, Witness, codec, encode, prove_proof};
use latheon_pq_pool::abi::{self, Args, error_text, word_address, word_u64};
use latheon_pq_pool::hash::{D, DEPTH, Digest, TAG_NODE, ZEROS, hash};
use latheon_pq_pool::host::{Address, Host, Word};
use latheon_pq_pool::{hybrid, hybrid_pay, hybrid_registry, hybrid_router, pool, registry};
use p3_field::PrimeCharacteristicRing;
use std::collections::HashMap;

pub fn keccak(data: &[u8]) -> Word {
    use tiny_keccak::Hasher;
    let mut k = tiny_keccak::Keccak::v256();
    let mut out = [0u8; 32];
    k.update(data);
    k.finalize(&mut out);
    out
}

#[derive(Clone)]
pub enum Code {
    Pool,
    Registry,
    /// pq/verifier with the ABI of pq/stylus-verifier.
    Verifier,
    /// A verifier that says yes to everything (to show what a bad registry change would mean).
    YesVerifier,
    /// The hybrid pool and its registry (src/hybrid.rs, src/hybrid_registry.rs).
    Hybrid,
    HybridRegistry,
    HybridRouter,
    HybridPay,
    /// Stand-in for the V8.1 Groth16 verifier: accepts exactly the proofs made by `classic_mock_proof` for the
    /// public signals it is given, so a wrong order or binding of the public signals is refused.
    ClassicVerifier,
    /// Stand-in for a deployed `contracts/PoseidonT3.sol`: `hash(uint256[2])` by `src/bn254.rs`, which
    /// `tests/classic.rs` checks against poseidon-lite (the e2e on Nitro uses the Solidity library itself).
    ClassicHasher,
    /// A Groth16 verifier that says yes to everything: what a broken BN254 would mean.
    ClassicYes,
    /// A Groth16 verifier that refuses everything: a verifier that fails honest users.
    ClassicNo,
    /// A contract that refuses every coin.
    Refuser,
    /// A contract that, when paid, calls `to` with `data` and records the result.
    Reenter {
        to: Address,
        data: Vec<u8>,
    },
}

#[derive(Clone, Default)]
pub struct State {
    pub storage: HashMap<(Address, Word), Word>,
    pub balances: HashMap<Address, u128>,
    pub logs: Vec<(Address, Vec<Word>, Vec<u8>)>,
    /// Results of the calls made by `Reenter` contracts.
    pub reentry: Vec<Result<Vec<u8>, Vec<u8>>>,
}

pub struct World {
    pub s: State,
    pub code: HashMap<Address, Code>,
    pub time: u64,
    pub chain_id: u64,
    stack: Vec<Address>,
}

pub fn addr(n: u8) -> Address {
    let mut a = [0u8; 20];
    a[0] = 0xaa;
    a[19] = n;
    a
}

pub fn u128_word(v: u128) -> Word {
    let mut w = [0u8; 32];
    w[16..].copy_from_slice(&v.to_be_bytes());
    w
}

fn word_u128(w: &Word) -> u128 {
    assert!(w[..16].iter().all(|&b| b == 0));
    u128::from_be_bytes(w[16..].try_into().unwrap())
}

impl World {
    pub fn new() -> World {
        World {
            s: State::default(),
            code: HashMap::new(),
            time: 1_700_000_000,
            chain_id: 412346,
            stack: vec![],
        }
    }

    pub fn balance(&self, a: &Address) -> u128 {
        *self.s.balances.get(a).unwrap_or(&0)
    }

    pub fn fund(&mut self, a: &Address, v: u128) {
        *self.s.balances.entry(*a).or_default() += v;
    }

    /// Writes slots as a deployment transaction's init code would.
    pub fn deploy(&mut self, at: Address, code: Code, slots: &[(u64, Word)]) {
        self.code.insert(at, code);
        for (k, v) in slots {
            self.s.storage.insert((at, word_u64(*k)), *v);
        }
    }

    pub fn call(
        &mut self,
        from: Address,
        to: Address,
        value: u128,
        data: &[u8],
    ) -> Result<Vec<u8>, Vec<u8>> {
        let snapshot = self.s.clone();
        let r = self.call_inner(from, to, value, data);
        if r.is_err() {
            // Keep what the Reenter contracts recorded, so a test can see why a call failed.
            let reentry = std::mem::take(&mut self.s.reentry);
            self.s = snapshot;
            self.s.reentry = reentry;
        }
        r
    }

    fn call_inner(
        &mut self,
        from: Address,
        to: Address,
        value: u128,
        data: &[u8],
    ) -> Result<Vec<u8>, Vec<u8>> {
        if value > 0 {
            let b = self.balance(&from);
            if b < value {
                return Err(b"balance".to_vec());
            }
            self.s.balances.insert(from, b - value);
            self.fund(&to, value);
        }
        let Some(code) = self.code.get(&to).cloned() else {
            return Ok(vec![]);
        }; // an account without code
        let reentrant = self.stack.contains(&to);
        self.stack.push(to);
        let r = match code {
            Code::Pool | Code::Registry | Code::Hybrid | Code::HybridRegistry | Code::HybridRouter | Code::HybridPay => {
                let mut ctx = Ctx {
                    w: self,
                    this: to,
                    sender: from,
                    value,
                    reentrant,
                };
                match code {
                    Code::Pool => pool::run(&mut ctx, data),
                    Code::Registry => registry::run(&mut ctx, data),
                    Code::Hybrid => hybrid::run(&mut ctx, data),
                    Code::HybridRouter => hybrid_router::run(&mut ctx, data),
                    Code::HybridPay => hybrid_pay::run(&mut ctx, data),
                    _ => hybrid_registry::run(&mut ctx, data),
                }
            }
            Code::Verifier | Code::YesVerifier => {
                let ok = matches!(code, Code::YesVerifier) || verify_abi(data);
                Ok(abi::word_bool(ok).to_vec())
            }
            Code::ClassicHasher => {
                let ok = data.len() == 68 && data[..4] == hybrid::sel::CLASSIC_HASH;
                let a: [u8; 32] = data.get(4..36).and_then(|x| x.try_into().ok()).unwrap_or([0; 32]);
                let b: [u8; 32] = data.get(36..68).and_then(|x| x.try_into().ok()).unwrap_or([0; 32]);
                match latheon_pq_pool::bn254::poseidon2(&a, &b) {
                    Some(h) if ok => Ok(h.to_vec()),
                    _ => Err(vec![]),
                }
            }
            Code::ClassicVerifier | Code::ClassicYes | Code::ClassicNo => {
                let well_formed =
                    data.len() == 4 + 32 * 12 && data[..4] == hybrid::sel::VERIFY_CLASSIC;
                let ok = well_formed
                    && match code {
                        Code::ClassicYes => true,
                        Code::ClassicNo => false,
                        _ => data[4..4 + 32 * 8] == classic_mock_proof(&data[4 + 32 * 8..])[..],
                    };
                Ok(abi::word_bool(ok).to_vec())
            }
            Code::Refuser => Err(vec![]),
            Code::Reenter {
                to: target,
                data: inner,
            } => {
                let r = self.call(to, target, 0, &inner);
                self.s.reentry.push(r);
                Ok(vec![])
            }
        };
        self.stack.pop();
        r
    }
}

/// verifyProof(uint8,uint32[],bytes) as pq/stylus-verifier decodes it.
fn verify_abi(data: &[u8]) -> bool {
    let a = Args { data: &data[4..] };
    let st = a.u32(0).unwrap() as u8;
    let pubs_at = a.u64(1).unwrap() as usize / 32;
    let proof_at = a.u64(2).unwrap() as usize;
    let n = a.u64(pubs_at).unwrap() as usize;
    let public: Vec<u32> = (0..n).map(|i| a.u32(pubs_at + 1 + i).unwrap()).collect();
    let len = Args {
        data: &a.data[proof_at..],
    }
    .u64(0)
    .unwrap() as usize;
    let proof = &a.data[proof_at + 32..proof_at + 32 + len];
    latheon_pq_verifier::verify(st, &public, proof, &latheon_pq_verifier::NativeKeccak).is_ok()
}

struct Ctx<'w> {
    w: &'w mut World,
    this: Address,
    sender: Address,
    value: u128,
    reentrant: bool,
}

impl Host for Ctx<'_> {
    fn load(&mut self, key: &Word) -> Word {
        *self.w.s.storage.get(&(self.this, *key)).unwrap_or(&[0; 32])
    }
    fn store(&mut self, key: &Word, value: &Word) {
        self.w.s.storage.insert((self.this, *key), *value);
    }
    fn flush(&mut self) {}
    fn keccak(&self, data: &[u8]) -> Word {
        keccak(data)
    }
    fn sender(&self) -> Address {
        self.sender
    }
    fn this(&self) -> Address {
        self.this
    }
    fn value(&self) -> Word {
        u128_word(self.value)
    }
    fn chain_id(&self) -> u64 {
        self.w.chain_id
    }
    fn timestamp(&self) -> u64 {
        self.w.time
    }
    fn reentrant(&self) -> bool {
        self.reentrant
    }
    fn has_code(&self, a: &Address) -> bool {
        self.w.code.contains_key(a)
    }
    fn log(&mut self, topics: &[Word], data: &[u8]) {
        self.w
            .s
            .logs
            .push((self.this, topics.to_vec(), data.to_vec()));
    }
    fn pay(&mut self, to: &Address, value: &Word, _gas: u64) -> bool {
        self.w.call(self.this, *to, word_u128(value), &[]).is_ok()
    }
    fn static_call(&mut self, to: &Address, data: &[u8]) -> Option<Vec<u8>> {
        self.w.call(self.this, *to, 0, data).ok()
    }
    fn call(&mut self, to: &Address, value: &Word, data: &[u8]) -> Result<Vec<u8>, Vec<u8>> {
        self.w.call(self.this, *to, word_u128(value), data)
    }
}

// ---------- Fixture: a verifier, a registry, a pool ----------

pub const DENOM: u128 = 1_000_000_000_000_000_000;
pub const ADMIN: u8 = 1;
pub const GUARDIAN: u8 = 2;
pub const USER: u8 = 3;
pub const RECIPIENT: u8 = 4;
pub const RELAYER: u8 = 5;
pub const VERIFIER: u8 = 0x10;
pub const REGISTRY: u8 = 0x11;
pub const POOL: u8 = 0x12;
pub const POOL_B: u8 = 0x13;
pub const DELAY: u64 = 7 * 24 * 3600;

pub fn setup() -> World {
    let mut w = World::new();
    w.deploy(addr(VERIFIER), Code::Verifier, &[]);
    w.deploy(
        addr(REGISTRY),
        Code::Registry,
        &[
            (registry::SLOT_VERIFIER, word_address(&addr(VERIFIER))),
            (registry::SLOT_ADMIN, word_address(&addr(ADMIN))),
            (registry::SLOT_DELAY, word_u64(DELAY)),
        ],
    );
    deploy_pool(&mut w, POOL);
    w.fund(&addr(USER), 1000 * DENOM);
    w
}

pub fn deploy_pool(w: &mut World, at: u8) {
    let chain = w.chain_id;
    w.deploy(
        addr(at),
        Code::Pool,
        &[
            (pool::SLOT_DENOMINATION, u128_word(DENOM)),
            (pool::SLOT_REGISTRY, word_address(&addr(REGISTRY))),
            (pool::SLOT_GUARDIAN, word_address(&addr(GUARDIAN))),
            (pool::SLOT_CHAIN_ID, word_u64(chain)),
        ],
    );
}

pub fn sel(sig: &str) -> Vec<u8> {
    keccak(sig.as_bytes())[..4].to_vec()
}

pub fn digest_words(d: &Digest) -> Vec<u8> {
    let mut v = vec![];
    abi::encode_digest(&mut v, d);
    v
}

pub fn read_digest(out: &[u8]) -> Digest {
    let a = Args { data: out };
    core::array::from_fn(|i| a.u32(i).unwrap())
}

pub fn err(r: Result<Vec<u8>, Vec<u8>>) -> String {
    match r {
        Ok(_) => panic!("expected a revert"),
        Err(e) => error_text(&e).unwrap_or_else(|| format!("raw revert {e:?}")),
    }
}

// ---------- Notes, the off-chain tree, proofs ----------

type F = latheon_pq::F;

pub fn to_f(d: &Digest) -> latheon_pq::Digest {
    d.map(F::from_u32)
}

pub fn from_f(d: &latheon_pq::Digest) -> Digest {
    encode::digest_u32(d)
}

#[derive(Clone)]
pub struct Note {
    pub spend: Digest,
    pub view: Digest,
}

impl Note {
    pub fn new(seed: u64) -> Note {
        let w = latheon_pq::sample::disclose(seed);
        let Witness::Disclose { spend, view, .. } = w else {
            unreachable!()
        };
        Note {
            spend: from_f(&spend),
            view: from_f(&view),
        }
    }
    pub fn commitment(&self) -> Digest {
        from_f(&latheon_pq::hash(
            latheon_pq::TAG_COMMIT,
            &to_f(&self.spend),
            &to_f(&self.view),
        ))
    }
    pub fn nullifier(&self, ctx: &Digest) -> Digest {
        from_f(&latheon_pq::witness::nullifier(
            &to_f(&self.spend),
            &to_f(&self.view),
            &to_f(ctx),
        ))
    }
}

/// The pool's tree rebuilt off chain (as a wallet does from Deposit events).
pub fn path(leaves: &[Digest], index: usize) -> [Digest; DEPTH] {
    let mut level: Vec<Digest> = leaves.to_vec();
    let mut idx = index;
    let mut out = [[0; D]; DEPTH];
    for l in 0..DEPTH {
        let sib = idx ^ 1;
        out[l] = *level.get(sib).unwrap_or(&ZEROS[l]);
        let next: Vec<Digest> = level
            .chunks(2)
            .map(|c| hash(TAG_NODE, &c[0], c.get(1).unwrap_or(&ZEROS[l])))
            .collect();
        level = next;
        idx /= 2;
    }
    out
}

#[derive(Clone)]
pub struct Ext {
    pub recipient: Address,
    pub relayer: Address,
    pub fee: u128,
    pub payment_ref: Word,
    pub dest_chain_id: u64,
}

impl Ext {
    pub fn to(recipient: Address, chain: u64) -> Ext {
        Ext {
            recipient,
            relayer: [0; 20],
            fee: 0,
            payment_ref: [7; 32],
            dest_chain_id: chain,
        }
    }
    pub fn words(&self) -> Vec<u8> {
        let mut v = vec![];
        v.extend(word_address(&self.recipient));
        v.extend(word_address(&self.relayer));
        v.extend(u128_word(self.fee));
        v.extend(self.payment_ref);
        v.extend(word_u64(self.dest_chain_id));
        v
    }
    pub fn hash(&self) -> Digest {
        from_f(&encode::ext_data_hash(&encode::ExtData {
            recipient: self.recipient,
            relayer: self.relayer,
            fee: self.fee,
            payment_ref: self.payment_ref,
            dest_chain_id: self.dest_chain_id,
        }))
    }
}

pub struct Withdrawal {
    pub root: Digest,
    pub nullifier: Digest,
    pub ext: Ext,
    pub proof: Vec<u8>,
}

/// Proves a withdrawal of `note` (at `index` in `leaves`) from the pool at `pool` on chain `chain`.
pub fn prove(
    note: &Note,
    leaves: &[Digest],
    index: usize,
    chain: u64,
    pool: &Address,
    ext: Ext,
) -> Withdrawal {
    let ctx = from_f(&encode::ctx(chain, pool));
    let path = path(leaves, index);
    let w = Witness::Withdraw {
        spend: to_f(&note.spend),
        view: to_f(&note.view),
        path: path.map(|p| to_f(&p)),
        index: index as u32,
        ctx: to_f(&ctx),
        ext: to_f(&ext.hash()),
    };
    let pubs = w.public_digests();
    let mut seed = [0u8; 32];
    seed[..8].copy_from_slice(&(index as u64 + 1).to_le_bytes());
    seed[8] = 0x5a;
    let proof = codec::encode(Statement::Withdraw, &prove_proof(DEFAULT, &w, seed)).unwrap();
    Withdrawal {
        root: from_f(&pubs[0]),
        nullifier: from_f(&pubs[1]),
        ext,
        proof,
    }
}

pub fn withdraw_calldata(x: &Withdrawal) -> Vec<u8> {
    let mut v =
        sel("withdraw(uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),bytes)");
    v.extend(digest_words(&x.root));
    v.extend(digest_words(&x.nullifier));
    v.extend(x.ext.words());
    v.extend(word_u64(32 * 24));
    v.extend(word_u64(x.proof.len() as u64));
    v.extend(&x.proof);
    v.resize(v.len() + (32 - x.proof.len() % 32) % 32, 0);
    v
}

pub fn deposit_calldata(c: &Digest) -> Vec<u8> {
    let mut v = sel("deposit(uint32[9])");
    v.extend(digest_words(c));
    v
}

/// The stand-in Groth16 proof for these public signals (four words): keccak of them in the first word.
pub fn classic_mock_proof(public: &[u8]) -> Vec<u8> {
    let mut p = keccak(&[b"groth16-mock".as_slice(), public].concat()).to_vec();
    p.resize(32 * 8, 0);
    p
}
