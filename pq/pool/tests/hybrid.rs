//! The hybrid pool and its registry on the in-memory chain: real Plonky3 proofs with `pq/verifier`, and a
//! stand-in Groth16 verifier that accepts only proofs made for the exact public signals it is given.
mod common;
use common::*;
use latheon_pq_pool::abi::{Args, word_address, word_bool, word_u64};
use latheon_pq_pool::bn254;
use latheon_pq_pool::classic_constants::ZEROS as C_ZEROS;
use latheon_pq_pool::hash::{D, Digest};
use latheon_pq_pool::host::Word;
use latheon_pq_pool::hybrid;
use latheon_pq_pool::hybrid_registry::{
    self as hr, KIND_CLASSIC_VERIFIER, KIND_MODE, KIND_PQ_VERIFIER,
};
use latheon_pq_pool::hybrid_registry::{MODE_BOTH, MODE_CLASSIC, MODE_PQ};

const HREG: u8 = 0x21;
const HPOOL: u8 = POOL; // the classic vectors are computed for this address
const CLASSIC: u8 = 0x22;
const CLASSIC_YES: u8 = 0x23;
const CLASSIC_NO: u8 = 0x24;
const PQ_YES: u8 = 0x25;
const ATTACKER: u8 = 6;
const HASHER: u8 = 0x26;

fn deploy_registry(w: &mut World, at: u8, classic: u8, mode: u8) {
    w.deploy(
        addr(at),
        Code::HybridRegistry,
        &[
            (hr::SLOT_PQ_VERIFIER, word_address(&addr(VERIFIER))),
            (hr::SLOT_CLASSIC_VERIFIER, word_address(&addr(classic))),
            (hr::SLOT_MODE, word_u64(mode as u64)),
            (hr::SLOT_ADMIN, word_address(&addr(ADMIN))),
            (hr::SLOT_DELAY, word_u64(DELAY)),
        ],
    );
}

fn deploy_hybrid(w: &mut World, at: u8, registry: u8) {
    let chain = w.chain_id;
    w.deploy(
        addr(at),
        Code::Hybrid,
        &[
            (hybrid::SLOT_DENOMINATION, u128_word(DENOM)),
            (hybrid::SLOT_REGISTRY, word_address(&addr(registry))),
            (hybrid::SLOT_GUARDIAN, word_address(&addr(GUARDIAN))),
            (hybrid::SLOT_CHAIN_ID, word_u64(chain)),
            (hybrid::SLOT_CLASSIC_HASHER, word_address(&addr(HASHER))),
        ],
    );
}

/// A chain with every verifier, a hybrid registry in `mode` using `classic`, and a hybrid pool.
fn world(classic: u8, mode: u8) -> World {
    let mut w = World::new();
    assert_eq!(w.chain_id, CHAIN);
    w.deploy(addr(VERIFIER), Code::Verifier, &[]);
    w.deploy(addr(PQ_YES), Code::YesVerifier, &[]);
    w.deploy(addr(CLASSIC), Code::ClassicVerifier, &[]);
    w.deploy(addr(CLASSIC_YES), Code::ClassicYes, &[]);
    w.deploy(addr(CLASSIC_NO), Code::ClassicNo, &[]);
    w.deploy(addr(HASHER), Code::ClassicHasher, &[]);
    deploy_registry(&mut w, HREG, classic, mode);
    deploy_hybrid(&mut w, HPOOL, HREG);
    w.fund(&addr(USER), 1000 * DENOM);
    w.fund(&addr(ATTACKER), 1000 * DENOM);
    w
}

// ---------- The classic part of a note (its circuit is V8.1's; here only its field elements matter) ----------

fn fe(n: u64) -> Word {
    word_u64(n)
}

#[derive(Clone)]
struct HNote {
    pq: Note,
    classic: Word,      // classic commitment
    classic_null: Word, // its nullifier
}

fn hnote(seed: u64) -> HNote {
    HNote {
        pq: Note::new(seed),
        classic: fe(seed * 2 + 1),
        classic_null: fe(seed * 2 + 0x1_0000_0000),
    }
}

/// The classic tree's root, rebuilt off chain with BN254 Poseidon.
fn classic_root(leaves: &[Word]) -> Word {
    let mut level: Vec<Word> = leaves.to_vec();
    for zero in C_ZEROS.iter().take(bn254::DEPTH) {
        let z = bn254::word_of(zero);
        level = level
            .chunks(2)
            .map(|c| bn254::poseidon2(&c[0], c.get(1).unwrap_or(&z)).unwrap())
            .collect();
        if level.is_empty() {
            level.push(bn254::poseidon2(&z, &z).unwrap());
        }
    }
    level[0]
}

fn deposit_call(cc: &Word, c: &Digest) -> Vec<u8> {
    let mut v = sel("deposit(uint256,uint32[9])");
    v.extend(cc);
    v.extend(digest_words(c));
    v
}

fn deposit(w: &mut World, from: u8, n: &HNote) -> Result<Vec<u8>, Vec<u8>> {
    w.call(
        addr(from),
        addr(HPOOL),
        DENOM,
        &deposit_call(&n.classic, &n.pq.commitment()),
    )
}

/// What a withdrawal sends: either part may be left out (zeros), as modes PQ and CLASSIC require.
struct HW {
    c_root: Word,
    c_null: Word,
    c_proof: Vec<u8>,
    root: Digest,
    nullifier: Digest,
    proof: Vec<u8>,
    ext: Ext,
}

fn view(w: &mut World, call: Vec<u8>) -> Vec<u8> {
    w.call(addr(USER), addr(HPOOL), 0, &call).unwrap()
}

fn classic_ctx(w: &mut World) -> Word {
    view(w, sel("classicCtx()")).try_into().unwrap()
}

fn classic_ext(w: &mut World, ext: &Ext) -> Word {
    let mut c = sel("classicExtDataHash((address,address,uint256,bytes32,uint256))");
    c.extend(ext.words());
    view(w, c).try_into().unwrap()
}

/// A full withdrawal of note `i` of `notes` (all deposited in order) in mode BOTH.
fn both(w: &mut World, notes: &[HNote], i: usize, ext: Ext) -> HW {
    let leaves: Vec<Digest> = notes.iter().map(|n| n.pq.commitment()).collect();
    let pq = prove(
        &notes[i].pq,
        &leaves,
        i,
        w.chain_id,
        &addr(HPOOL),
        ext.clone(),
    );
    let c_leaves: Vec<Word> = notes.iter().map(|n| n.classic).collect();
    let c_root = classic_root(&c_leaves);
    let ctx = classic_ctx(w);
    let e = classic_ext(w, &ext);
    let c_proof = classic_mock_proof(&[c_root, notes[i].classic_null, ctx, e].concat());
    HW {
        c_root,
        c_null: notes[i].classic_null,
        c_proof,
        root: pq.root,
        nullifier: pq.nullifier,
        proof: pq.proof,
        ext,
    }
}

fn drop_classic(mut x: HW) -> HW {
    x.c_root = [0; 32];
    x.c_null = [0; 32];
    x.c_proof = vec![0; 256];
    x
}

fn drop_pq(mut x: HW) -> HW {
    x.root = [0; D];
    x.nullifier = [0; D];
    x.proof = vec![];
    x
}

fn withdraw_call(x: &HW) -> Vec<u8> {
    let mut v = sel(
        "withdraw(uint256,uint256,uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),uint256[8],bytes)",
    );
    v.extend(x.c_root);
    v.extend(x.c_null);
    v.extend(digest_words(&x.root));
    v.extend(digest_words(&x.nullifier));
    v.extend(x.ext.words());
    assert_eq!(x.c_proof.len(), 256);
    v.extend(&x.c_proof);
    v.extend(word_u64(32 * 34));
    v.extend(word_u64(x.proof.len() as u64));
    v.extend(&x.proof);
    v.resize(v.len() + (32 - x.proof.len() % 32) % 32, 0);
    v
}

fn withdraw(w: &mut World, x: &HW) -> Result<Vec<u8>, Vec<u8>> {
    w.call(addr(RELAYER), addr(HPOOL), 0, &withdraw_call(x))
}

const CHAIN: u64 = 412346; // World::new's chain id

fn to(who: u8) -> Ext {
    Ext::to(addr(who), CHAIN)
}

fn bool_view(w: &mut World, sig: &str, arg: &[u8]) -> bool {
    let mut c = sel(sig);
    c.extend(arg);
    view(w, c) == word_bool(true)
}

fn reg(
    w: &mut World,
    from: u8,
    s: &str,
    kind: u8,
    value: Option<Word>,
) -> Result<Vec<u8>, Vec<u8>> {
    let mut c = sel(s);
    c.extend(word_u64(kind as u64));
    if let Some(v) = value {
        c.extend(v);
    }
    w.call(addr(from), addr(HREG), 0, &c)
}

fn propose(w: &mut World, kind: u8, value: Word) -> Result<Vec<u8>, Vec<u8>> {
    reg(w, ADMIN, "propose(uint8,uint256)", kind, Some(value))
}

fn execute(w: &mut World, kind: u8) -> Result<Vec<u8>, Vec<u8>> {
    reg(w, USER, "execute(uint8)", kind, None)
}

/// Changes a setting through the full timelock.
fn change(w: &mut World, kind: u8, value: Word) {
    propose(w, kind, value).unwrap();
    w.time += DELAY;
    execute(w, kind).unwrap();
}

fn mode(w: &mut World) -> u64 {
    Args {
        data: &view(w, sel("mode()")),
    }
    .u64(0)
    .unwrap()
}

// ---------- Selectors and encodings ----------

#[test]
fn selectors_match_their_signatures() {
    let pool: &[(&str, [u8; 4])] = &[
        ("deposit(uint256,uint32[9])", hybrid::sel::DEPOSIT),
        (
            "withdraw(uint256,uint256,uint32[9],uint32[9],(address,address,uint256,bytes32,uint256),uint256[8],bytes)",
            hybrid::sel::WITHDRAW,
        ),
        ("denomination()", hybrid::sel::DENOMINATION),
        ("registry()", hybrid::sel::REGISTRY),
        ("guardian()", hybrid::sel::GUARDIAN),
        ("deployChainId()", hybrid::sel::DEPLOY_CHAIN_ID),
        ("token()", hybrid::sel::TOKEN),
        ("nextIndex()", hybrid::sel::NEXT_INDEX),
        ("mode()", hybrid::sel::MODE),
        ("currentRoot()", hybrid::sel::CURRENT_ROOT),
        ("isKnownRoot(uint32[9])", hybrid::sel::IS_KNOWN_ROOT),
        ("isSpent(uint32[9])", hybrid::sel::IS_SPENT),
        (
            "commitmentInPool(uint32[9])",
            hybrid::sel::COMMITMENT_IN_POOL,
        ),
        ("ctx()", hybrid::sel::CTX),
        (
            "extDataHash((address,address,uint256,bytes32,uint256))",
            hybrid::sel::EXT_DATA_HASH,
        ),
        ("classicRoot()", hybrid::sel::CLASSIC_ROOT),
        (
            "isKnownClassicRoot(uint256)",
            hybrid::sel::IS_KNOWN_CLASSIC_ROOT,
        ),
        ("isClassicSpent(uint256)", hybrid::sel::IS_CLASSIC_SPENT),
        (
            "classicCommitmentInPool(uint256)",
            hybrid::sel::CLASSIC_COMMITMENT_IN_POOL,
        ),
        ("classicCtx()", hybrid::sel::CLASSIC_CTX),
        (
            "classicExtDataHash((address,address,uint256,bytes32,uint256))",
            hybrid::sel::CLASSIC_EXT_DATA_HASH,
        ),
        ("depositsPaused()", hybrid::sel::DEPOSITS_PAUSED),
        ("payoutGas()", hybrid::sel::PAYOUT_GAS),
        ("setDepositsPaused(bool)", hybrid::sel::SET_DEPOSITS_PAUSED),
        ("raisePayoutGas(uint256)", hybrid::sel::RAISE_PAYOUT_GAS),
        ("verifiers()", hybrid::sel::REGISTRY_VERIFIERS),
        ("verifyProof(uint8,uint32[],bytes)", hybrid::sel::VERIFY_PQ),
        (
            "verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[4])",
            hybrid::sel::VERIFY_CLASSIC,
        ),
        ("verifiers()", hr::sel::VERIFIERS),
        ("admin()", hr::sel::ADMIN),
        ("delay()", hr::sel::DELAY),
        ("pending(uint8)", hr::sel::PENDING),
        ("propose(uint8,uint256)", hr::sel::PROPOSE),
        ("execute(uint8)", hr::sel::EXECUTE),
        ("cancel(uint8)", hr::sel::CANCEL),
        ("singleModesUsed()", hr::sel::SINGLE_MODES_USED),
    ];
    for (sig, s) in pool {
        assert_eq!(sel(sig), s.to_vec(), "{sig}");
    }
}

#[test]
fn classic_ctx_and_ext_hash_match_v81() {
    // tests/vectors/classic-encodings.json: abi.encode and keccak by eth-abi, as LatheonShieldedPoolV81Native.
    let text = std::fs::read_to_string("tests/vectors/classic-encodings.json").unwrap();
    let field = |k: &str| -> String {
        let at = text.find(&format!("\"{k}\": ")).unwrap() + k.len() + 4;
        text[at..]
            .trim_start_matches('"')
            .split(['"', ',', '\n'])
            .next()
            .unwrap()
            .to_string()
    };
    let mut w = world(CLASSIC, MODE_BOTH);
    assert_eq!(w.chain_id.to_string(), field("chainId"));
    // Decimal string to a big-endian word.
    let dec = |s: String| -> Word {
        let mut out = [0u8; 32];
        for d in s.bytes() {
            let mut carry = (d - b'0') as u32;
            for b in out.iter_mut().rev() {
                let v = *b as u32 * 10 + carry;
                *b = v as u8;
                carry = v >> 8;
            }
        }
        out
    };
    assert_eq!(classic_ctx(&mut w), dec(field("classicCtx")));
    let ext = to(RECIPIENT);
    assert_eq!(classic_ext(&mut w, &ext), dec(field("classicExtDataHash")));
}

// ---------- Deposits ----------

#[test]
fn deposit_fills_both_trees_at_the_same_index() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let empty = classic_root(&[]);
    assert_eq!(view(&mut w, sel("classicRoot()")), empty.to_vec());
    assert_eq!(empty, bn254::word_of(&C_ZEROS[bn254::DEPTH]));
    let notes: Vec<HNote> = (0..3).map(|i| hnote(100 + i)).collect();
    for (i, n) in notes.iter().enumerate() {
        deposit(&mut w, USER, n).unwrap();
        let c_leaves: Vec<Word> = notes[..=i].iter().map(|n| n.classic).collect();
        assert_eq!(
            view(&mut w, sel("classicRoot()")),
            classic_root(&c_leaves).to_vec()
        );
        let (_, topics, data) = w.s.logs.last().unwrap().clone();
        assert_eq!(topics, vec![keccak(hybrid::EVENT_DEPOSIT)]);
        assert_eq!(data[..32], n.classic);
        assert_eq!(Args { data: &data }.u64(1 + D).unwrap(), i as u64);
    }
    assert_eq!(view(&mut w, sel("nextIndex()")), word_u64(3).to_vec());
    assert!(bool_view(
        &mut w,
        "classicCommitmentInPool(uint256)",
        &notes[1].classic
    ));
    assert!(bool_view(
        &mut w,
        "commitmentInPool(uint32[9])",
        &digest_words(&notes[1].pq.commitment())
    ));
    assert_eq!(w.balance(&addr(HPOOL)), 3 * DENOM);
}

#[test]
fn deposit_refuses_bad_or_repeated_parts() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let n = hnote(1);
    let c = n.pq.commitment();
    let call = |cc: &Word, c: &Digest| deposit_call(cc, c);
    assert_eq!(
        err(w.call(addr(USER), addr(HPOOL), DENOM - 1, &call(&n.classic, &c))),
        "Wrong amount"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(HPOOL), DENOM, &call(&[0; 32], &c))),
        "Classic commitment out of range"
    );
    let p = bn254::word_of(&latheon_pq_pool::classic_constants::P);
    assert_eq!(
        err(w.call(addr(USER), addr(HPOOL), DENOM, &call(&p, &c))),
        "Classic commitment out of range"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(HPOOL), DENOM, &call(&n.classic, &[0; D]))),
        "Commitment out of range"
    );
    deposit(&mut w, USER, &n).unwrap();
    // Either part already in the pool is enough to refuse.
    let other = hnote(2);
    assert_eq!(
        err(w.call(
            addr(USER),
            addr(HPOOL),
            DENOM,
            &call(&n.classic, &other.pq.commitment())
        )),
        "Classic commitment already in this pool"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(HPOOL), DENOM, &call(&other.classic, &c))),
        "Commitment already in this pool"
    );
}

#[test]
fn guardian_pauses_deposits_only() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes = vec![hnote(1)];
    deposit(&mut w, USER, &notes[0]).unwrap();
    let mut c = sel("setDepositsPaused(bool)");
    c.extend(word_bool(true));
    assert_eq!(
        err(w.call(addr(USER), addr(HPOOL), 0, &c)),
        "Not the guardian"
    );
    w.call(addr(GUARDIAN), addr(HPOOL), 0, &c).unwrap();
    assert_eq!(err(deposit(&mut w, USER, &hnote(2))), "Deposits paused");
    let x = both(&mut w, &notes, 0, to(RECIPIENT));
    withdraw(&mut w, &x).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
}

#[test]
fn a_failed_payout_reverts_everything() {
    let mut w = world(CLASSIC, MODE_BOTH);
    w.deploy(addr(0x50), Code::Refuser, &[]);
    let notes = vec![hnote(1)];
    deposit(&mut w, USER, &notes[0]).unwrap();
    let x = both(&mut w, &notes, 0, to(0x50));
    assert_eq!(err(withdraw(&mut w, &x)), "Native transfer failed");
    assert!(!bool_view(
        &mut w,
        "isClassicSpent(uint256)",
        &notes[0].classic_null
    ));
    assert!(!bool_view(
        &mut w,
        "isSpent(uint32[9])",
        &digest_words(&x.nullifier)
    ));
    assert_eq!(w.balance(&addr(HPOOL)), DENOM);
}

#[test]
fn a_hasher_that_fails_refuses_the_deposit() {
    let mut w = world(CLASSIC, MODE_BOTH);
    // A contract that is not a Poseidon (here a Groth16 verifier) answers 32 bytes that are not a field element,
    // or the call fails: the deposit is refused and nothing is kept.
    w.s.storage.insert((addr(HPOOL), word_u64(hybrid::SLOT_CLASSIC_HASHER)), word_address(&addr(RECIPIENT)));
    assert_eq!(err(deposit(&mut w, USER, &hnote(1))), "Classic hash failed");
    w.s.storage.insert((addr(HPOOL), word_u64(hybrid::SLOT_CLASSIC_HASHER)), [0; 32]);
    assert_eq!(err(deposit(&mut w, USER, &hnote(1))), "Not initialised");
    assert_eq!(w.balance(&addr(HPOOL)), 0);
}

#[test]
fn not_initialised_pool_refuses_everything() {
    let mut w = world(CLASSIC, MODE_BOTH);
    w.deploy(addr(0x40), Code::Hybrid, &[]);
    let n = hnote(1);
    assert_eq!(
        err(w.call(
            addr(USER),
            addr(0x40),
            DENOM,
            &deposit_call(&n.classic, &n.pq.commitment())
        )),
        "Not initialised"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(0x40), 0, &sel("mode()"))),
        "Not initialised"
    );
}

// ---------- Withdrawals in mode BOTH ----------

#[test]
fn both_proofs_pay_once_and_spend_both_parts() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes: Vec<HNote> = (0..3).map(|i| hnote(10 + i)).collect();
    for n in &notes {
        deposit(&mut w, USER, n).unwrap();
    }
    let mut ext = to(RECIPIENT);
    ext.relayer = addr(RELAYER);
    ext.fee = DENOM / 100;
    let x = both(&mut w, &notes, 1, ext);
    withdraw(&mut w, &x).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM - DENOM / 100);
    assert_eq!(w.balance(&addr(RELAYER)), DENOM / 100);
    assert!(bool_view(&mut w, "isClassicSpent(uint256)", &x.c_null));
    assert!(bool_view(
        &mut w,
        "isSpent(uint32[9])",
        &digest_words(&x.nullifier)
    ));
    let (_, topics, data) = w.s.logs.last().unwrap().clone();
    assert_eq!(topics[0], keccak(hybrid::EVENT_WITHDRAWAL));
    assert_eq!(data[..32], x.c_null);
    assert_eq!(
        Args { data: &data }.u64(1 + D + 2).unwrap(),
        MODE_BOTH as u64
    );
    assert_eq!(
        err(withdraw(&mut w, &x)),
        "Note already spent (classic part)"
    );
}

#[test]
fn both_refuses_when_either_proof_fails() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes = vec![hnote(1), hnote(2)];
    for n in &notes {
        deposit(&mut w, USER, n).unwrap();
    }
    let good = both(&mut w, &notes, 0, to(RECIPIENT));

    // A classic proof for another recipient: the call's ext binds both proofs.
    let other = both(&mut w, &notes, 0, to(ATTACKER));
    let mut x = both(&mut w, &notes, 0, to(RECIPIENT));
    x.c_proof = other.c_proof.clone();
    assert_eq!(err(withdraw(&mut w, &x)), "Invalid classic proof");
    // A STARK proof for another recipient.
    let mut x = both(&mut w, &notes, 0, to(RECIPIENT));
    x.proof = other.proof.clone();
    assert_eq!(err(withdraw(&mut w, &x)), "Invalid proof");
    // Unknown roots.
    let mut x = both(&mut w, &notes, 0, to(RECIPIENT));
    x.c_root = fe(5);
    assert_eq!(err(withdraw(&mut w, &x)), "Unknown classic root");
    // Missing parts.
    let x = drop_classic(both(&mut w, &notes, 0, to(RECIPIENT)));
    assert_eq!(err(withdraw(&mut w, &x)), "Unknown classic root");
    let x = drop_pq(both(&mut w, &notes, 0, to(RECIPIENT)));
    assert_eq!(err(withdraw(&mut w, &x)), "Unknown root");
    let mut x = both(&mut w, &notes, 0, to(RECIPIENT));
    x.proof = vec![];
    assert_eq!(err(withdraw(&mut w, &x)), "Invalid proof");
    // Nothing was spent; the honest call still works.
    assert_eq!(w.balance(&addr(HPOOL)), 2 * DENOM);
    withdraw(&mut w, &good).unwrap();
}

#[test]
fn a_classic_verifier_that_refuses_blocks_mode_both_until_the_mode_changes() {
    let mut w = world(CLASSIC_NO, MODE_BOTH);
    let notes = vec![hnote(1)];
    deposit(&mut w, USER, &notes[0]).unwrap();
    let x = both(&mut w, &notes, 0, to(RECIPIENT));
    assert_eq!(err(withdraw(&mut w, &x)), "Invalid classic proof");
    // The way back: mode PQ after the timelock. Funds stay withdrawable with the STARK proof alone.
    change(&mut w, KIND_MODE, word_u64(MODE_PQ as u64));
    let x = drop_classic(both(&mut w, &notes, 0, to(RECIPIENT)));
    withdraw(&mut w, &x).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
}

/// The counting argument: with one proof system broken (a verifier that says yes to everything), an attacker
/// still needs a genuine unspent part of the other kind, and only their own deposits give them one.
#[test]
fn broken_classic_alone_takes_nothing_extra() {
    let mut w = world(CLASSIC_YES, MODE_BOTH);
    let victim = hnote(1);
    let mine = hnote(2);
    deposit(&mut w, USER, &victim).unwrap();
    deposit(&mut w, ATTACKER, &mine).unwrap();
    let notes = vec![victim.clone(), mine.clone()];
    // Withdraw their own note once, with a made-up classic nullifier.
    let mut x = both(&mut w, &notes, 1, to(ATTACKER));
    x.c_null = fe(999);
    x.c_proof = vec![0; 256];
    let before = w.balance(&addr(ATTACKER));
    withdraw(&mut w, &x).unwrap();
    assert_eq!(w.balance(&addr(ATTACKER)), before + DENOM);
    // Again with another made-up classic nullifier: the post-quantum part is spent.
    let mut y = both(&mut w, &notes, 1, to(ATTACKER));
    y.c_null = fe(1000);
    assert_eq!(err(withdraw(&mut w, &y)), "Note already spent");
    // The victim's note: no STARK proof without its secrets, and a proof of their own note is not one.
    let mut z = both(&mut w, &notes, 1, to(ATTACKER));
    z.c_null = fe(1001);
    z.nullifier = victim
        .pq
        .nullifier(&from_f(&latheon_pq::encode::ctx(w.chain_id, &addr(HPOOL))));
    assert_eq!(err(withdraw(&mut w, &z)), "Invalid proof");
    assert_eq!(w.balance(&addr(HPOOL)), DENOM);
}

#[test]
fn broken_pq_alone_takes_nothing_extra() {
    let mut w = world(CLASSIC, MODE_BOTH);
    change(&mut w, KIND_PQ_VERIFIER, word_address(&addr(PQ_YES)));
    let victim = hnote(1);
    let mine = hnote(2);
    deposit(&mut w, USER, &victim).unwrap();
    deposit(&mut w, ATTACKER, &mine).unwrap();
    let notes = vec![victim.clone(), mine.clone()];
    let fake = |w: &mut World, k: u64, c_null: Word| {
        let mut x = drop_pq(both(w, &notes, 1, to(ATTACKER)));
        x.c_null = c_null;
        let ext = classic_ext(w, &x.ext);
        let cctx = classic_ctx(w);
        x.c_proof = classic_mock_proof(&[x.c_root, x.c_null, cctx, ext].concat());
        x.root = latheon_pq_pool::hash::ZEROS[latheon_pq_pool::hash::DEPTH];
        x.nullifier = [k as u32; D];
        x.proof = vec![1];
        x
    };
    // Their own classic note once, with a made-up post-quantum nullifier.
    let x = fake(&mut w, 7, mine.classic_null);
    withdraw(&mut w, &x).unwrap();
    // Again: the classic part is spent.
    let y = fake(&mut w, 8, mine.classic_null);
    assert_eq!(
        err(withdraw(&mut w, &y)),
        "Note already spent (classic part)"
    );
    // One deposit, one payout. (The victim's classic part needs a Groth16 proof of the victim's secrets; the
    // stand-in verifier checks only the binding of public signals, so that case is the real circuit's, V8.1.)
    assert_eq!(w.balance(&addr(HPOOL)), DENOM);
}

// ---------- Modes ----------

#[test]
fn mode_pq_needs_no_classic_part_and_refuses_one() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes = vec![hnote(1), hnote(2)];
    for n in &notes {
        deposit(&mut w, USER, n).unwrap();
    }
    change(&mut w, KIND_MODE, word_u64(MODE_PQ as u64));
    assert_eq!(mode(&mut w), MODE_PQ as u64);
    let x = both(&mut w, &notes, 0, to(RECIPIENT));
    assert_eq!(
        err(withdraw(&mut w, &x)),
        "Classic part not used in this mode"
    );
    let x = drop_classic(x);
    withdraw(&mut w, &x).unwrap();
    assert!(!bool_view(
        &mut w,
        "isClassicSpent(uint256)",
        &notes[0].classic_null
    ));
    // Back to BOTH: the note's classic part is unspent but its post-quantum part is, so it cannot pay twice.
    change(&mut w, KIND_MODE, word_u64(MODE_BOTH as u64));
    let y = both(&mut w, &notes, 0, to(RECIPIENT));
    assert_eq!(err(withdraw(&mut w, &y)), "Note already spent");
    let z = both(&mut w, &notes, 1, to(RECIPIENT));
    withdraw(&mut w, &z).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), 2 * DENOM);
}

#[test]
fn mode_classic_needs_no_pq_part_and_refuses_one() {
    let mut w = world(CLASSIC, MODE_CLASSIC);
    let notes = vec![hnote(1)];
    deposit(&mut w, USER, &notes[0]).unwrap();
    let x = both(&mut w, &notes, 0, to(RECIPIENT));
    assert_eq!(
        err(withdraw(&mut w, &x)),
        "Post-quantum part not used in this mode"
    );
    let x = drop_pq(x);
    withdraw(&mut w, &x).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
    assert!(bool_view(
        &mut w,
        "isClassicSpent(uint256)",
        &notes[0].classic_null
    ));
}

#[test]
fn a_change_waiting_in_the_timelock_does_not_apply() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes = vec![hnote(1)];
    deposit(&mut w, USER, &notes[0]).unwrap();
    propose(&mut w, KIND_MODE, word_u64(MODE_CLASSIC as u64)).unwrap();
    w.time += DELAY - 1;
    assert_eq!(err(execute(&mut w, KIND_MODE)), "Timelock not over");
    assert_eq!(mode(&mut w), MODE_BOTH as u64);
    // Users who distrust the change leave under the old rules.
    let x = both(&mut w, &notes, 0, to(RECIPIENT));
    withdraw(&mut w, &x).unwrap();
}

// ---------- Registry ----------

#[test]
fn registry_rules() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let out = w
        .call(addr(USER), addr(HREG), 0, &sel("verifiers()"))
        .unwrap();
    let a = Args { data: &out };
    assert_eq!(a.address(0).unwrap(), addr(VERIFIER));
    assert_eq!(a.address(1).unwrap(), addr(CLASSIC));
    assert_eq!(a.u64(2).unwrap(), MODE_BOTH as u64);

    // Only the admin proposes; only valid values.
    assert_eq!(
        err(reg(
            &mut w,
            USER,
            "propose(uint8,uint256)",
            KIND_MODE,
            Some(word_u64(2))
        )),
        "Not the admin"
    );
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(0))), "Unknown mode");
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(4))), "Unknown mode");
    assert_eq!(
        err(propose(&mut w, KIND_MODE, word_u64(MODE_BOTH as u64))),
        "Already the current setting"
    );
    assert_eq!(
        err(propose(
            &mut w,
            KIND_CLASSIC_VERIFIER,
            word_address(&addr(0x77))
        )),
        "Not a contract"
    );
    assert_eq!(err(propose(&mut w, 4, word_u64(1))), "Unknown setting");
    let mut high = word_address(&addr(CLASSIC_YES));
    high[0] = 1;
    assert_eq!(
        err(propose(&mut w, KIND_CLASSIC_VERIFIER, high)),
        "Not a contract"
    );

    // Propose, wait, execute; the pending slot shows the value and time.
    propose(
        &mut w,
        KIND_CLASSIC_VERIFIER,
        word_address(&addr(CLASSIC_YES)),
    )
    .unwrap();
    let p = reg(&mut w, USER, "pending(uint8)", KIND_CLASSIC_VERIFIER, None).unwrap();
    assert_eq!(p[..32], word_address(&addr(CLASSIC_YES)));
    assert_eq!(Args { data: &p }.u64(1).unwrap(), w.time + DELAY);
    assert_eq!(
        err(execute(&mut w, KIND_CLASSIC_VERIFIER)),
        "Timelock not over"
    );
    w.time += DELAY;
    execute(&mut w, KIND_CLASSIC_VERIFIER).unwrap();
    let out = w
        .call(addr(USER), addr(HREG), 0, &sel("verifiers()"))
        .unwrap();
    assert_eq!(Args { data: &out }.address(1).unwrap(), addr(CLASSIC_YES));
    assert_eq!(
        err(execute(&mut w, KIND_CLASSIC_VERIFIER)),
        "Nothing proposed"
    );

    // Cancel.
    propose(&mut w, KIND_MODE, word_u64(MODE_PQ as u64)).unwrap();
    assert_eq!(
        err(reg(&mut w, USER, "cancel(uint8)", KIND_MODE, None)),
        "Not the admin"
    );
    reg(&mut w, ADMIN, "cancel(uint8)", KIND_MODE, None).unwrap();
    w.time += DELAY;
    assert_eq!(err(execute(&mut w, KIND_MODE)), "Nothing proposed");

    // Expiry after the grace period.
    propose(&mut w, KIND_MODE, word_u64(MODE_PQ as u64)).unwrap();
    w.time += DELAY + hr::GRACE_PERIOD + 1;
    assert_eq!(err(execute(&mut w, KIND_MODE)), "Proposal expired");
    assert_eq!(mode(&mut w), MODE_BOTH as u64);
}

#[test]
fn registry_with_a_bad_delay_or_no_admin_refuses_changes() {
    let mut w = world(CLASSIC, MODE_BOTH);
    for (at, delay, admin) in [
        (0x30u8, DELAY - 1, ADMIN),
        (0x31, 15 * 24 * 3600, ADMIN),
        (0x32, DELAY, 0),
    ] {
        w.deploy(
            addr(at),
            Code::HybridRegistry,
            &[
                (hr::SLOT_PQ_VERIFIER, word_address(&addr(VERIFIER))),
                (hr::SLOT_CLASSIC_VERIFIER, word_address(&addr(CLASSIC))),
                (hr::SLOT_MODE, word_u64(1)),
                (
                    hr::SLOT_ADMIN,
                    if admin == 0 {
                        [0; 32]
                    } else {
                        word_address(&addr(admin))
                    },
                ),
                (hr::SLOT_DELAY, word_u64(delay)),
            ],
        );
        let mut c = sel("propose(uint8,uint256)");
        c.extend(word_u64(KIND_MODE as u64));
        c.extend(word_u64(2));
        assert!(
            w.call(addr(ADMIN), addr(at), 0, &c).is_err(),
            "registry {at:#x}"
        );
    }
}

#[test]
fn pool_without_a_valid_mode_refuses_withdrawals() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes = vec![hnote(1)];
    deposit(&mut w, USER, &notes[0]).unwrap();
    let x = both(&mut w, &notes, 0, to(RECIPIENT));
    // A registry written with mode 0 (a broken deployment) is refused by the pool, not read as "no proof".
    w.s.storage
        .insert((addr(HREG), word_u64(hr::SLOT_MODE)), word_u64(0));
    assert!(withdraw(&mut w, &x).is_err());
    w.s.storage.insert(
        (addr(HREG), word_u64(hr::SLOT_MODE)),
        word_u64(MODE_BOTH as u64),
    );
    withdraw(&mut w, &x).unwrap();
}

// ---------- One way between the single modes (finding of the local Nitro run, 28 December 2026) ----------

fn used(w: &mut World) -> u64 {
    Args { data: &w.call(addr(USER), addr(HREG), 0, &sel("singleModesUsed()")).unwrap() }.u64(0).unwrap()
}

/// The run's sequence: a note withdrawn in mode PQ, then mode CLASSIC. CLASSIC is now refused, so the note's
/// classic part can never pay it again; the other notes still withdraw in mode BOTH.
#[test]
fn a_note_spent_in_mode_pq_cannot_be_paid_again_in_mode_classic() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let notes = vec![hnote(1), hnote(2)];
    for n in &notes {
        deposit(&mut w, USER, n).unwrap();
    }
    assert_eq!(used(&mut w), 0);
    change(&mut w, KIND_MODE, word_u64(MODE_PQ as u64));
    assert_eq!(used(&mut w), hr::USED_PQ);
    let x = drop_classic(both(&mut w, &notes, 0, to(RECIPIENT)));
    withdraw(&mut w, &x).unwrap();
    // Straight to CLASSIC: refused.
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(MODE_CLASSIC as u64))), "Not after the other single mode");
    // Through BOTH: still refused.
    change(&mut w, KIND_MODE, word_u64(MODE_BOTH as u64));
    assert_eq!(used(&mut w), hr::USED_PQ);
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(MODE_CLASSIC as u64))), "Not after the other single mode");
    // What the run did, tried directly: the classic part of note 0 in mode BOTH is refused for its spent
    // post-quantum part, and note 1 is paid.
    let y = both(&mut w, &notes, 0, to(ATTACKER));
    assert_eq!(err(withdraw(&mut w, &y)), "Note already spent");
    let z = both(&mut w, &notes, 1, to(RECIPIENT));
    withdraw(&mut w, &z).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), 2 * DENOM);
    // Back to PQ is fine: the same single mode again.
    change(&mut w, KIND_MODE, word_u64(MODE_PQ as u64));
}

#[test]
fn after_mode_classic_mode_pq_is_refused() {
    let mut w = world(CLASSIC, MODE_BOTH);
    change(&mut w, KIND_MODE, word_u64(MODE_CLASSIC as u64));
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(MODE_PQ as u64))), "Not after the other single mode");
    change(&mut w, KIND_MODE, word_u64(MODE_BOTH as u64));
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(MODE_PQ as u64))), "Not after the other single mode");
    assert_eq!(used(&mut w), hr::USED_CLASSIC);
    // A registry deployed in a single mode counts it as used.
    let mut w = world(CLASSIC, MODE_CLASSIC);
    assert_eq!(used(&mut w), hr::USED_CLASSIC);
    assert_eq!(err(propose(&mut w, KIND_MODE, word_u64(MODE_PQ as u64))), "Not after the other single mode");
}

#[test]
fn execute_checks_the_rule_again() {
    let mut w = world(CLASSIC, MODE_BOTH);
    propose(&mut w, KIND_MODE, word_u64(MODE_CLASSIC as u64)).unwrap();
    // As if mode PQ had been used since the proposal.
    w.s.storage.insert((addr(HREG), word_u64(hr::SLOT_SINGLE_MODES_USED)), word_u64(hr::USED_PQ));
    w.time += DELAY;
    assert_eq!(err(execute(&mut w, KIND_MODE)), "Not after the other single mode");
    assert_eq!(mode(&mut w), MODE_BOTH as u64);
}

// ---------- Deposit router (V9 step 2) ----------

use latheon_pq_pool::hybrid_router;

const ROUTER: u8 = 0x64;
const UNIT: u128 = DENOM; // 1 LTH
const ROUTER_POOLS: [u8; 4] = [0x60, 0x61, 0x62, 0x63];
const ROUTER_DENOMS: [u128; 4] = [100 * UNIT, 50 * UNIT, 10 * UNIT, UNIT];

fn router_world() -> World {
    let mut w = world(CLASSIC, MODE_BOTH);
    let chain = w.chain_id;
    for (at, d) in ROUTER_POOLS.iter().zip(ROUTER_DENOMS) {
        w.deploy(
            addr(*at),
            Code::Hybrid,
            &[
                (hybrid::SLOT_DENOMINATION, u128_word(d)),
                (hybrid::SLOT_REGISTRY, word_address(&addr(HREG))),
                (hybrid::SLOT_GUARDIAN, word_address(&addr(GUARDIAN))),
                (hybrid::SLOT_CHAIN_ID, word_u64(chain)),
                (hybrid::SLOT_CLASSIC_HASHER, word_address(&addr(HASHER))),
            ],
        );
    }
    deploy_router(&mut w, ROUTER, ROUTER_POOLS);
    w.fund(&addr(USER), 10_000 * UNIT);
    w
}

fn deploy_router(w: &mut World, at: u8, pools: [u8; 4]) {
    let slots: Vec<(u64, Word)> = pools.iter().enumerate().map(|(i, p)| (i as u64, word_address(&addr(*p)))).collect();
    w.deploy(addr(at), Code::HybridRouter, &slots);
}

fn router_call(amount: u128, notes: &[HNote]) -> Vec<u8> {
    let n = notes.len() as u64;
    let mut v = sel("deposit(uint256,uint256[],uint32[9][])");
    v.extend(u128_word(amount));
    v.extend(word_u64(0x60));
    v.extend(word_u64(0x60 + 32 * (1 + n)));
    v.extend(word_u64(n));
    for x in notes {
        v.extend(x.classic);
    }
    v.extend(word_u64(n));
    for x in notes {
        v.extend(digest_words(&x.pq.commitment()));
    }
    v
}

fn route(w: &mut World, value: u128, amount: u128, notes: &[HNote]) -> Result<Vec<u8>, Vec<u8>> {
    w.call(addr(USER), addr(ROUTER), value, &router_call(amount, notes))
}

fn split_of(w: &mut World, amount: u128) -> Result<Vec<u64>, Vec<u8>> {
    let mut c = sel("split(uint256)");
    c.extend(u128_word(amount));
    let out = w.call(addr(USER), addr(ROUTER), 0, &c)?;
    let a = Args { data: &out };
    Ok((0..5).map(|i| a.u64(i).unwrap()).collect())
}

fn notes(seed: u64, n: usize) -> Vec<HNote> {
    (0..n as u64).map(|i| hnote(seed + i)).collect()
}

fn next_index(w: &mut World, pool: u8) -> u64 {
    Args { data: &w.call(addr(USER), addr(pool), 0, &sel("nextIndex()")).unwrap() }.u64(0).unwrap()
}

#[test]
fn router_selectors() {
    for (sig, s) in [
        ("deposit(uint256,uint256[],uint32[9][])", hybrid_router::sel::DEPOSIT),
        ("split(uint256)", hybrid_router::sel::SPLIT),
        ("pools(uint256)", hybrid_router::sel::POOLS),
        ("denominations(uint256)", hybrid_router::sel::DENOMINATIONS),
        ("token()", hybrid_router::sel::TOKEN),
    ] {
        assert_eq!(sel(sig), s.to_vec(), "{sig}");
    }
}

#[test]
fn router_splits_like_v8() {
    let mut w = router_world();
    assert_eq!(split_of(&mut w, 355 * UNIT).unwrap(), vec![3, 1, 0, 5, 9]);
    assert_eq!(split_of(&mut w, 161 * UNIT).unwrap(), vec![1, 1, 1, 1, 4]);
    assert_eq!(split_of(&mut w, 7 * UNIT).unwrap(), vec![0, 0, 0, 7, 7]);
    assert_eq!(err(split_of(&mut w, 0).map(|_| vec![])), "Zero amount");
    assert_eq!(err(split_of(&mut w, UNIT / 2).map(|_| vec![])), "Amount is not a multiple of the smallest denomination");
    let mut c = sel("denominations(uint256)");
    c.extend(word_u64(1));
    assert_eq!(w.call(addr(USER), addr(ROUTER), 0, &c).unwrap(), u128_word(50 * UNIT).to_vec());
    let mut c = sel("pools(uint256)");
    c.extend(word_u64(4));
    assert_eq!(err(w.call(addr(USER), addr(ROUTER), 0, &c)), "Unknown pool");
}

#[test]
fn router_deposits_an_amount_as_hybrid_notes() {
    let mut w = router_world();
    let ns = notes(500, 9);
    let before = w.balance(&addr(USER));
    route(&mut w, 355 * UNIT, 355 * UNIT, &ns).unwrap();
    assert_eq!(w.balance(&addr(USER)), before - 355 * UNIT);
    assert_eq!(w.balance(&addr(ROUTER)), 0);
    let counts = [3u64, 1, 0, 5];
    for (i, p) in ROUTER_POOLS.iter().enumerate() {
        assert_eq!(next_index(&mut w, *p), counts[i]);
        assert_eq!(w.balance(&addr(*p)), counts[i] as u128 * ROUTER_DENOMS[i]);
    }
    // Notes go in order: the first three to the 100 pool, the next to the 50 pool, the last five to the 1 pool.
    let mut c = sel("classicCommitmentInPool(uint256)");
    c.extend(ns[3].classic);
    assert_eq!(w.call(addr(USER), addr(0x61), 0, &c).unwrap(), word_bool(true).to_vec());
    let mut c = sel("commitmentInPool(uint32[9])");
    c.extend(digest_words(&ns[8].pq.commitment()));
    assert_eq!(w.call(addr(USER), addr(0x63), 0, &c).unwrap(), word_bool(true).to_vec());
    let (from, topics, data) = w.s.logs.last().unwrap().clone();
    assert_eq!(from, addr(ROUTER));
    assert_eq!(topics, vec![keccak(hybrid_router::EVENT_DISTRIBUTED), word_address(&addr(USER))]);
    assert_eq!(data, [u128_word(355 * UNIT), word_u64(9)].concat());
}

#[test]
fn router_refuses_bad_deposits_as_a_whole() {
    let mut w = router_world();
    let ns = notes(600, 9);
    let a = 355 * UNIT;
    assert_eq!(err(route(&mut w, a - 1, a, &ns)), "msg.value must equal amount");
    assert_eq!(err(route(&mut w, 0, 0, &[])), "Zero amount");
    assert_eq!(err(route(&mut w, a, a, &ns[..8])), "Wrong number of commitments");
    assert_eq!(err(route(&mut w, UNIT / 2, UNIT / 2, &ns[..1])), "Amount is not a multiple of the smallest denomination");
    let many = notes(700, 33);
    // 3300 is 33 notes of 100: refused with 33 commitments (too many to read) and with 32 (too many to split).
    assert_eq!(err(route(&mut w, 3300 * UNIT, 3300 * UNIT, &many)), "Too many notes");
    assert_eq!(err(route(&mut w, 3300 * UNIT, 3300 * UNIT, &many[..32])), "Too many notes");
    // 3200 is exactly 32 notes: the limit itself is allowed.
    w.fund(&addr(USER), 3200 * UNIT);
    route(&mut w, 3200 * UNIT, 3200 * UNIT, &many[..32]).unwrap();
    assert_eq!(next_index(&mut w, 0x60), 32);
    let mut dup = ns.clone();
    dup[5].classic = dup[1].classic;
    assert_eq!(err(route(&mut w, a, a, &dup)), "Duplicate classic commitment");
    let mut dup = ns.clone();
    dup[5].pq = dup[1].pq.clone();
    assert_eq!(err(route(&mut w, a, a, &dup)), "Duplicate commitment");
    // Non-canonical calldata: wrong offset, trailing bytes, a second length that disagrees.
    let good = router_call(a, &ns);
    let mut c = good.clone();
    c[4 + 32 + 31] = 0x40;
    assert_eq!(err(w.call(addr(USER), addr(ROUTER), a, &c)), "Bad calldata");
    let mut c = good.clone();
    c.extend([0u8; 32]);
    assert_eq!(err(w.call(addr(USER), addr(ROUTER), a, &c)), "Bad calldata");
    let mut c = good.clone();
    c[4 + 32 * (4 + 9) + 31] = 8;
    assert_eq!(err(w.call(addr(USER), addr(ROUTER), a, &c)), "Wrong number of commitments");
    // A commitment already in its pool: the pool's own reason, and nothing deposited anywhere.
    deposit_direct(&mut w, 0x63, &ns[8]);
    assert_eq!(err(route(&mut w, a, a, &ns)), "Classic commitment already in this pool");
    assert_eq!(next_index(&mut w, 0x60), 32);
    assert_eq!(next_index(&mut w, 0x61), 0);
    assert_eq!(next_index(&mut w, 0x63), 1);
    assert_eq!(w.balance(&addr(ROUTER)), 0);
    // Not payable outside deposit.
    assert_eq!(err(w.call(addr(USER), addr(ROUTER), 1, &sel("token()"))), "Not payable");
}

fn deposit_direct(w: &mut World, pool: u8, n: &HNote) {
    w.call(addr(USER), addr(pool), UNIT, &deposit_call(&n.classic, &n.pq.commitment())).unwrap();
}

#[test]
fn router_passes_on_a_paused_pool() {
    let mut w = router_world();
    let mut c = sel("setDepositsPaused(bool)");
    c.extend(word_bool(true));
    w.call(addr(GUARDIAN), addr(0x62), 0, &c).unwrap();
    let before = w.balance(&addr(USER));
    assert_eq!(err(route(&mut w, 161 * UNIT, 161 * UNIT, &notes(800, 4))), "Deposits paused");
    assert_eq!(w.balance(&addr(USER)), before);
    assert_eq!(next_index(&mut w, 0x60), 0);
    // Amounts that skip the paused pool still go through.
    route(&mut w, 151 * UNIT, 151 * UNIT, &notes(810, 3)).unwrap();
}

#[test]
fn router_refuses_pools_that_do_not_fit() {
    let mut w = router_world();
    deploy_router(&mut w, 0x65, [0x61, 0x60, 0x62, 0x63]); // 50 before 100
    let mut c = sel("split(uint256)");
    c.extend(u128_word(UNIT));
    assert_eq!(err(w.call(addr(USER), addr(0x65), 0, &c)), "Denominations must be descending and divide each other");
    w.deploy(addr(0x66), Code::HybridRouter, &[]);
    assert_eq!(err(w.call(addr(USER), addr(0x66), 0, &c)), "Not initialised");
}

#[test]
fn a_routed_note_withdraws_from_its_pool() {
    let mut w = router_world();
    let ns = notes(900, 4);
    route(&mut w, 161 * UNIT, 161 * UNIT, &ns).unwrap();
    // ns[2] is the only note of the 10 pool.
    let pool = 0x62;
    let n = &ns[2];
    let ext = to(RECIPIENT);
    let pq = prove(&n.pq, &[n.pq.commitment()], 0, w.chain_id, &addr(pool), ext.clone());
    let c_root = classic_root(&[n.classic]);
    let ctx: Word = w.call(addr(USER), addr(pool), 0, &sel("classicCtx()")).unwrap().try_into().unwrap();
    let mut c = sel("classicExtDataHash((address,address,uint256,bytes32,uint256))");
    c.extend(ext.words());
    let e: Word = w.call(addr(USER), addr(pool), 0, &c).unwrap().try_into().unwrap();
    let x = HW {
        c_root,
        c_null: n.classic_null,
        c_proof: classic_mock_proof(&[c_root, n.classic_null, ctx, e].concat()),
        root: pq.root,
        nullifier: pq.nullifier,
        proof: pq.proof,
        ext,
    };
    w.call(addr(RELAYER), addr(pool), 0, &withdraw_call(&x)).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), 10 * UNIT);
    assert_eq!(w.balance(&addr(pool)), 0);
}
