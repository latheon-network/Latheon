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
        ("bonds()", hr::sel::BONDS),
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
    assert_eq!(err(propose(&mut w, 7, word_u64(1))), "Unknown setting");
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
    deploy_router(&mut w, ROUTER, &ROUTER_POOLS);
    w.fund(&addr(USER), 10_000 * UNIT);
    w
}

fn deploy_router(w: &mut World, at: u8, pools: &[u8]) {
    let mut slots: Vec<(u64, Word)> = pools.iter().enumerate().map(|(i, p)| (hybrid_router::SLOT_POOLS + i as u64, word_address(&addr(*p)))).collect();
    slots.push((hybrid_router::SLOT_COUNT, word_u64(pools.len() as u64)));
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

/// The counts per pool, then the total.
fn split_of(w: &mut World, amount: u128) -> Result<Vec<u64>, Vec<u8>> {
    let mut c = sel("split(uint256)");
    c.extend(u128_word(amount));
    let out = w.call(addr(USER), addr(ROUTER), 0, &c)?;
    let a = Args { data: &out };
    assert_eq!(a.u64(0), Some(0x40));
    let n = a.u64(2).unwrap() as usize;
    assert!(a.len_is(3 + n));
    Ok((3..3 + n).chain([1]).map(|i| a.u64(i).unwrap()).collect())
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
        ("poolCount()", hybrid_router::sel::POOL_COUNT),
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
    // 2500 is 25 notes of 100: refused with 25 commitments (too many to read) and with 24 (too many to split).
    let many = notes(700, 25);
    assert_eq!(err(route(&mut w, 2500 * UNIT, 2500 * UNIT, &many)), "Too many notes");
    assert_eq!(err(route(&mut w, 2500 * UNIT, 2500 * UNIT, &many[..24])), "Too many notes");
    // 2400 is exactly 24 notes: the limit itself is allowed.
    w.fund(&addr(USER), 2400 * UNIT);
    route(&mut w, 2400 * UNIT, 2400 * UNIT, &many[..24]).unwrap();
    assert_eq!(next_index(&mut w, 0x60), 24);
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
    assert_eq!(next_index(&mut w, 0x60), 24);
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
    deploy_router(&mut w, 0x65, &[0x61, 0x60, 0x62, 0x63]); // 50 before 100
    let mut c = sel("split(uint256)");
    c.extend(u128_word(UNIT));
    assert_eq!(err(w.call(addr(USER), addr(0x65), 0, &c)), "Denominations must be descending and divide each other");
    w.deploy(addr(0x66), Code::HybridRouter, &[]);
    assert_eq!(err(w.call(addr(USER), addr(0x66), 0, &c)), "Not initialised");
}

/// Today's nine sizes: every amount up to 49,999 fits in the 24 notes of one deposit.
#[test]
fn router_over_nine_pools() {
    const SIZES: [u128; 9] = [10_000, 5_000, 1_000, 500, 100, 50, 10, 5, 1];
    let mut w = router_world();
    let chain = w.chain_id;
    let pools: Vec<u8> = (0..9).map(|i| 0x80 + i).collect();
    for (at, d) in pools.iter().zip(SIZES) {
        w.deploy(
            addr(*at),
            Code::Hybrid,
            &[
                (hybrid::SLOT_DENOMINATION, u128_word(d * UNIT)),
                (hybrid::SLOT_REGISTRY, word_address(&addr(HREG))),
                (hybrid::SLOT_GUARDIAN, word_address(&addr(GUARDIAN))),
                (hybrid::SLOT_CHAIN_ID, word_u64(chain)),
                (hybrid::SLOT_CLASSIC_HASHER, word_address(&addr(HASHER))),
            ],
        );
    }
    deploy_router(&mut w, ROUTER, &pools);
    w.fund(&addr(USER), 200_000 * UNIT);
    assert_eq!(w.call(addr(USER), addr(ROUTER), 0, &sel("poolCount()")).unwrap(), word_u64(9).to_vec());
    assert_eq!(split_of(&mut w, 787 * UNIT).unwrap(), vec![0, 0, 0, 1, 2, 1, 3, 1, 2, 10]);
    assert_eq!(split_of(&mut w, 49_999 * UNIT).unwrap(), vec![4, 1, 4, 1, 4, 1, 4, 1, 4, 24]);
    let ns = notes(1_000, 24);
    route(&mut w, 49_999 * UNIT, 49_999 * UNIT, &ns).unwrap();
    for (i, (p, d)) in pools.iter().zip(SIZES).enumerate() {
        let n = [4, 1][i % 2];
        assert_eq!((next_index(&mut w, *p), w.balance(&addr(*p))), (n, n as u128 * d * UNIT));
    }
    assert_eq!(w.balance(&addr(ROUTER)), 0);
    assert_eq!(err(route(&mut w, 59_999 * UNIT, 59_999 * UNIT, &notes(2_000, 24))), "Too many notes");
    // One pool is enough, 33 are refused.
    deploy_router(&mut w, 0x90, &pools[8..]);
    let mut c = sel("split(uint256)");
    c.extend(u128_word(3 * UNIT));
    assert_eq!(w.call(addr(USER), addr(0x90), 0, &c).unwrap(), [0x40, 3, 1, 3].map(word_u64).concat());
    deploy_router(&mut w, 0x91, &[0x80; 33]);
    assert_eq!(err(w.call(addr(USER), addr(0x91), 0, &c)), "Not initialised");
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

// ---------- Path C: claims, front vault, disputes, finalization (V9 step 3, docs/pq-fast-path-spec.md) ----------

use latheon_pq_pool::hybrid_fast as fast;

const WIN: u64 = 18 * 3600;
const BOND_C: u128 = DENOM / 2;
const BOND_B: u128 = DENOM;
const BOND_M: u128 = DENOM / 4;
const WATCHER: u8 = 0x30;
const OTHER_RELAYER: u8 = 0x31;

fn fast_world() -> World {
    let mut w = world(CLASSIC, MODE_BOTH);
    for (s, v) in [
        (fast::SLOT_W, word_u64(WIN)),
        (fast::SLOT_D, word_u64(WIN)),
    ] {
        w.s.storage.insert((addr(HPOOL), word_u64(s)), v);
    }
    for (s, v) in [(hr::SLOT_BOND_C, BOND_C), (hr::SLOT_BOND_B, BOND_B), (hr::SLOT_BOND_M, BOND_M)] {
        w.s.storage.insert((addr(HREG), word_u64(s)), u128_word(v));
    }
    for who in [RELAYER, WATCHER, OTHER_RELAYER] {
        w.fund(&addr(who), 1000 * DENOM);
    }
    w
}

fn abi_bytes(b: &[u8]) -> Vec<u8> {
    let mut v = word_u64(b.len() as u64).to_vec();
    v.extend(b);
    v.resize(v.len() + (32 - b.len() % 32) % 32, 0);
    v
}

fn fcall(w: &mut World, from: u8, value: u128, data: Vec<u8>) -> Result<Vec<u8>, Vec<u8>> {
    w.call(addr(from), addr(HPOOL), value, &data)
}

fn register(w: &mut World, who: u8) -> u64 {
    let mut c = sel("registerRelayer(string)");
    c.extend(word_u64(0x20));
    c.extend(abi_bytes(b"https://relayer.example/batches/"));
    let out = fcall(w, who, 0, c).unwrap();
    Args { data: &out }.u64(0).unwrap()
}

fn relayer_funds(w: &mut World, i: u64) -> (u128, u128, u128) {
    let mut c = sel("relayer(uint256)");
    c.extend(word_u64(i));
    let out = fcall(w, USER, 0, c).unwrap();
    let f = |k: usize| u128::from_be_bytes(out[32 * k + 16..32 * k + 32].try_into().unwrap());
    (f(1), f(2), f(3))
}

fn pq_key(n: &Digest) -> [u8; 16] {
    let b: Vec<u8> = n.iter().flat_map(|x| x.to_be_bytes()).collect();
    keccak(&b)[..16].try_into().unwrap()
}

fn classic_key(n: &Word) -> [u8; 16] {
    keccak(n)[..16].try_into().unwrap()
}

const REF: [u8; 16] = [9; 16];

/// The ext a claim's proofs are made for (spec §2).
fn claim_ext(recipient: u8, fee_units: u32) -> Ext {
    let mut e = to(recipient);
    e.relayer = addr(RELAYER);
    e.fee = DENOM * fee_units as u128 / 1_000_000;
    let mut r = [0u8; 32];
    r[..16].copy_from_slice(&REF);
    e.payment_ref = r;
    e
}

/// A claim for withdrawal `x` of deposit `index`, by relayer 1.
fn claim(x: &HW, index: u32, fee_units: u32, mode: u8) -> Vec<u8> {
    let mut c = Vec::with_capacity(78);
    c.extend(if mode == MODE_CLASSIC { [0; 16] } else { pq_key(&x.nullifier) });
    c.extend(if mode == MODE_PQ { [0; 16] } else { classic_key(&x.c_null) });
    c.extend(index.to_be_bytes());
    c.extend(x.ext.recipient);
    c.extend(fee_units.to_be_bytes());
    c.extend(1u16.to_be_bytes());
    c.extend(REF);
    assert_eq!(c.len(), fast::CLAIM_BYTES);
    c
}

fn claim_batch_raw(w: &mut World, from: u8, claims: &[u8], fronted: bool) -> Result<Vec<u8>, Vec<u8>> {
    let mut c = sel("claimBatch(bytes,bool)");
    c.extend(word_u64(0x40));
    c.extend(word_bool(fronted));
    c.extend(abi_bytes(claims));
    fcall(w, from, 0, c)
}

fn claim_batch(w: &mut World, from: u8, claims: &[u8], fronted: bool) -> Result<u64, Vec<u8>> {
    claim_batch_raw(w, from, claims, fronted).map(|o| Args { data: &o }.u64(0).unwrap())
}

fn batch_call(s: &str, b: u64, claims: &[u8], k: Option<u64>) -> Vec<u8> {
    let mut c = sel(s);
    c.extend(word_u64(b));
    c.extend(word_u64(if k.is_some() { 0x60 } else { 0x40 }));
    if let Some(k) = k {
        c.extend(word_u64(k));
    }
    c.extend(abi_bytes(claims));
    c
}

fn challenge_call(b: u64, claims: &[u8], k: u64, kind: u8) -> Vec<u8> {
    let mut c = sel("challenge(uint256,bytes,uint256,uint8)");
    c.extend(word_u64(b));
    c.extend(word_u64(0x80));
    c.extend(word_u64(k));
    c.extend(word_u64(kind as u64));
    c.extend(abi_bytes(claims));
    c
}

fn challenge(w: &mut World, b: u64, claims: &[u8], k: u64) -> Result<Vec<u8>, Vec<u8>> {
    fcall(w, WATCHER, BOND_C, challenge_call(b, claims, k, fast::KIND_INVALID))
}

fn challenge_missing(w: &mut World, b: u64, claims: &[u8], k: u64) -> Result<Vec<u8>, Vec<u8>> {
    fcall(w, WATCHER, BOND_M, challenge_call(b, claims, k, fast::KIND_MISSING))
}

fn expire(w: &mut World, b: u64, claims: &[u8], k: u64) -> Result<Vec<u8>, Vec<u8>> {
    fcall(w, USER, 0, batch_call("expire(uint256,bytes,uint256)", b, claims, Some(k)))
}

fn finalize(w: &mut World, b: u64, claims: &[u8]) -> Result<Vec<u8>, Vec<u8>> {
    finalize_some(w, b, claims, u32::MAX)
}

fn finalize_some(w: &mut World, b: u64, claims: &[u8], mask: u32) -> Result<Vec<u8>, Vec<u8>> {
    fcall(w, USER, 0, batch_call("finalize(uint256,bytes,uint256)", b, claims, Some(mask as u64)))
}

fn defend(w: &mut World, from: u8, b: u64, k: u64, claims: &[u8], x: &HW) -> Result<Vec<u8>, Vec<u8>> {
    let mut c = sel("defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)");
    c.extend(word_u64(b));
    c.extend(word_u64(k));
    c.extend(x.c_root);
    c.extend(x.c_null);
    c.extend(digest_words(&x.root));
    c.extend(digest_words(&x.nullifier));
    c.extend(&x.c_proof);
    let claims_enc = abi_bytes(claims);
    c.extend(word_u64(32 * 32));
    c.extend(word_u64(32 * 32 + claims_enc.len() as u64));
    c.extend(claims_enc);
    c.extend(abi_bytes(&x.proof));
    fcall(w, from, 0, c)
}

/// Two deposits, a registered relayer 1 with stake and vault, and both notes' withdrawals for recipient.
fn ready(fee_units: u32) -> (World, Vec<HNote>, Vec<HW>) {
    let mut w = fast_world();
    let notes = vec![hnote(1), hnote(2)];
    for n in &notes {
        deposit(&mut w, USER, n).unwrap();
    }
    assert_eq!(register(&mut w, RELAYER), 1);
    fcall(&mut w, RELAYER, 10 * DENOM, sel("stake()")).unwrap();
    fcall(&mut w, RELAYER, 10 * DENOM, sel("fund()")).unwrap();
    let xs = (0..2).map(|i| both(&mut w, &notes, i, claim_ext(RECIPIENT, fee_units))).collect();
    (w, notes, xs)
}

#[test]
fn fast_path_selectors() {
    for (sig, s) in [
        ("registerRelayer(string)", fast::sel::REGISTER_RELAYER),
        ("stake()", fast::sel::STAKE),
        ("unstake(uint256)", fast::sel::UNSTAKE),
        ("fund()", fast::sel::FUND),
        ("unfund(uint256)", fast::sel::UNFUND),
        ("claimBatch(bytes,bool)", fast::sel::CLAIM_BATCH),
        ("setOperator(address,bool)", fast::sel::SET_OPERATOR),
        ("isOperator(uint256,address)", fast::sel::IS_OPERATOR),
        ("challenge(uint256,bytes,uint256,uint8)", fast::sel::CHALLENGE),
        ("defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)", fast::sel::DEFEND),
        ("expire(uint256,bytes,uint256)", fast::sel::EXPIRE),
        ("finalize(uint256,bytes,uint256)", fast::sel::FINALIZE),
        ("collect(address)", fast::sel::COLLECT),
        ("owed(address)", fast::sel::OWED),
        ("relayer(uint256)", fast::sel::RELAYER),
        ("relayerIndex(address)", fast::sel::RELAYER_INDEX),
        ("batch(uint256)", fast::sel::BATCH),
        ("claimState(uint256,uint256)", fast::sel::CLAIM_STATE),
        ("fastPathParams()", fast::sel::FAST_PATH_PARAMS),
        ("rootsHash(uint256)", fast::sel::ROOTS_HASH),
        ("claimExtDataHash(bytes)", fast::sel::CLAIM_EXT_DATA_HASH),
    ] {
        assert_eq!(sel(sig), s.to_vec(), "{sig}");
    }
}

#[test]
fn fast_path_is_off_without_parameters() {
    let mut w = world(CLASSIC, MODE_BOTH);
    let mut c = sel("registerRelayer(string)");
    c.extend(word_u64(0x20));
    c.extend(abi_bytes(b"x"));
    assert_eq!(err(fcall(&mut w, RELAYER, 0, c)), "Fast path off");
}

#[test]
fn relayers_register_stake_and_fund() {
    let (mut w, _, _) = ready(0);
    let mut c = sel("registerRelayer(string)");
    c.extend(word_u64(0x20));
    c.extend(abi_bytes(b"again"));
    assert_eq!(err(fcall(&mut w, RELAYER, 0, c)), "Already registered");
    assert_eq!(register(&mut w, OTHER_RELAYER), 2);
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 0, 10 * DENOM));
    assert_eq!(err(fcall(&mut w, USER, DENOM, sel("stake()"))), "Not a registered relayer");
    assert_eq!(err(fcall(&mut w, RELAYER, DENOM, sel("unstake(uint256)"))), "Not payable");
    let mut c = sel("unstake(uint256)");
    c.extend(u128_word(11 * DENOM));
    assert_eq!(err(fcall(&mut w, RELAYER, 0, c)), "More than is free");
    let before = w.balance(&addr(RELAYER));
    let mut c = sel("unfund(uint256)");
    c.extend(u128_word(4 * DENOM));
    fcall(&mut w, RELAYER, 0, c).unwrap();
    assert_eq!(w.balance(&addr(RELAYER)), before + 4 * DENOM);
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 0, 6 * DENOM));
    let mut c = sel("relayerIndex(address)");
    c.extend(word_address(&addr(OTHER_RELAYER)));
    assert_eq!(fcall(&mut w, USER, 0, c).unwrap(), word_u64(2).to_vec());
}

#[test]
fn roots_by_deposit_index_and_claim_ext_match() {
    let (mut w, notes, xs) = ready(10_000);
    for i in 0..2u64 {
        let c_leaves: Vec<Word> = notes[..=i as usize].iter().map(|n| n.classic).collect();
        let pq = prove(&notes[0].pq, &notes[..=i as usize].iter().map(|n| n.pq.commitment()).collect::<Vec<_>>(), 0, w.chain_id, &addr(HPOOL), to(RECIPIENT));
        let mut b = classic_root(&c_leaves).to_vec();
        b.extend(pq.root.iter().flat_map(|x| x.to_be_bytes()));
        let mut c = sel("rootsHash(uint256)");
        c.extend(word_u64(i));
        assert_eq!(fcall(&mut w, USER, 0, c).unwrap(), keccak(&b).to_vec());
    }
    let mut c = sel("claimExtDataHash(bytes)");
    c.extend(word_u64(0x20));
    c.extend(abi_bytes(&claim(&xs[0], 1, 10_000, MODE_BOTH)));
    assert_eq!(fcall(&mut w, USER, 0, c).unwrap(), keccak(&xs[0].ext.words()).to_vec());
}

#[test]
fn fronted_claims_pay_at_once_and_refill_the_vault() {
    let (mut w, _, xs) = ready(10_000); // 1 % fee
    let claims = [claim(&xs[0], 1, 10_000, MODE_BOTH), claim(&xs[1], 1, 10_000, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, true).unwrap();
    assert_eq!(b, 1);
    let fee = DENOM / 100;
    assert_eq!(w.balance(&addr(RECIPIENT)), 2 * (DENOM - fee));
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 2 * BOND_B, 10 * DENOM - 2 * (DENOM - fee)));
    assert_eq!(w.balance(&addr(HPOOL)), 2 * DENOM + 10 * DENOM + 10 * DENOM - 2 * (DENOM - fee));
    // Pending notes cannot go through path A, and are not spent yet.
    let mut x = both(&mut w, &[hnote(1), hnote(2)], 0, to(ATTACKER));
    x.ext = to(ATTACKER);
    assert_eq!(err(withdraw(&mut w, &x)), "Note pending in a fast-path claim");
    assert!(!bool_view(&mut w, "isSpent(uint32[9])", &digest_words(&xs[0].nullifier)));
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &claims[..78], true)), "Classic key not free");
    // The window, then finalization.
    assert_eq!(err(finalize(&mut w, b, &claims)), "Challenge window not over");
    w.time += WIN;
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 0, 10 * DENOM + 2 * fee));
    assert!(bool_view(&mut w, "isSpent(uint32[9])", &digest_words(&xs[0].nullifier)));
    assert!(bool_view(&mut w, "isClassicSpent(uint256)", &xs[1].c_null));
    assert_eq!(err(finalize(&mut w, b, &claims)), "Batch already finalized");
    let x = both(&mut w, &[hnote(1), hnote(2)], 1, to(ATTACKER));
    assert_eq!(err(withdraw(&mut w, &x)), "Note already spent (classic part)");
    // The pool holds exactly the relayer's stake and vault now.
    assert_eq!(w.balance(&addr(HPOOL)), 10 * DENOM + 10 * DENOM + 2 * fee);
}

#[test]
fn unfronted_claims_pay_at_finalization() {
    let (mut w, _, xs) = ready(10_000);
    let claims = claim(&xs[0], 1, 10_000, MODE_BOTH);
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), 0);
    let before = w.balance(&addr(RELAYER));
    w.time += WIN;
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM - DENOM / 100);
    assert_eq!(w.balance(&addr(RELAYER)), before + DENOM / 100);
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 0, 10 * DENOM));
}

#[test]
fn claim_batch_refusals() {
    let (mut w, _, xs) = ready(0);
    let good = claim(&xs[0], 1, 0, MODE_BOTH);
    assert_eq!(err(claim_batch_raw(&mut w, OTHER_RELAYER, &good, false)), "Not a registered relayer");
    register(&mut w, OTHER_RELAYER);
    assert_eq!(err(claim_batch_raw(&mut w, OTHER_RELAYER, &good, false)), "Claim names another relayer");
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &good[..77], false)), "Bad claims");
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &[], false)), "Bad claims");
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &good.repeat(33), false)), "Too many claims");
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &good.repeat(2), false)), "Duplicate classic key");
    let mut c = good.clone();
    c[32..36].copy_from_slice(&2u32.to_be_bytes());
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &c, false)), "No such deposit");
    let mut c = good.clone();
    c[56..60].copy_from_slice(&1_000_001u32.to_be_bytes());
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &c, false)), "Fee exceeds denomination");
    let mut c = good.clone();
    c[16..32].copy_from_slice(&[0; 16]);
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &c, false)), "Classic key does not fit the mode");
    let mut c = good.clone();
    c[36..56].copy_from_slice(&[0; 20]);
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &c, false)), "Zero recipient");
    // Stake: 10 coins, 1 per claim: an 11th pending claim is refused.
    let many: Vec<u8> = (0..11u8).flat_map(|i| {
        let mut c = good.clone();
        c[0] = i;
        c[16] = i;
        c
    }).collect();
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &many, false)), "Not enough free stake");
    // Vault: 10 coins, 10 fronted claims pass, the vault is then empty.
    claim_batch(&mut w, RELAYER, &many[..78 * 10], true).unwrap();
    assert_eq!(relayer_funds(&mut w, 1).2, 0);
    // A note already spent on path A cannot be claimed.
    let (mut w, _, xs) = ready(0);
    let x = both(&mut w, &[hnote(1), hnote(2)], 0, to(RECIPIENT));
    withdraw(&mut w, &x).unwrap();
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &claim(&xs[0], 1, 0, MODE_BOTH), false)), "Classic key not free");
}

#[test]
fn a_valid_claim_challenged_is_defended_by_anyone_with_its_proofs() {
    let (mut w, _, xs) = ready(10_000);
    let claims = [claim(&xs[0], 1, 10_000, MODE_BOTH), claim(&xs[1], 1, 10_000, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, true).unwrap();
    w.time += 3600;
    assert_eq!(err(fcall(&mut w, WATCHER, BOND_C - 1, challenge_call(b, &claims, 1, fast::KIND_INVALID))), "Wrong challenge bond");
    let mut wrong = claims.clone();
    wrong[0] ^= 1;
    assert_eq!(err(fcall(&mut w, WATCHER, BOND_C, challenge_call(b, &wrong, 1, fast::KIND_INVALID))), "Claims do not match the batch");
    challenge(&mut w, b, &claims, 1).unwrap();
    assert_eq!(err(challenge(&mut w, b, &claims, 1)), "Claim already challenged");
    // The window is over for new challenges; this one still runs its defence window.
    w.time += WIN - 3600;
    assert_eq!(err(finalize_some(&mut w, b, &claims, 2)), "Nothing to finalize");
    assert_eq!(err(challenge(&mut w, b, &claims, 0)), "Challenge window over");
    // Wrong defences.
    assert_eq!(err(defend(&mut w, USER, b, 1, &claims, &xs[0])), "Classic nullifier does not match the claim");
    let mut x = both(&mut w, &[hnote(1), hnote(2)], 1, claim_ext(ATTACKER, 10_000));
    assert_eq!(err(defend(&mut w, USER, b, 1, &claims, &x)), "Invalid classic proof");
    x.c_null = fe(77);
    assert_eq!(err(defend(&mut w, USER, b, 1, &claims, &x)), "Classic nullifier does not match the claim");
    let mut y = both(&mut w, &[hnote(1), hnote(2)], 1, claim_ext(RECIPIENT, 10_000));
    y.c_root = fe(3);
    assert_eq!(err(defend(&mut w, USER, b, 1, &claims, &y)), "Roots do not match the deposit");
    assert_eq!(err(defend(&mut w, USER, b, 0, &claims, &xs[0])), "Claim not challenged");
    // The right one, by someone else than the relayer: the challenge bond goes to the defender.
    let before = w.balance(&addr(USER));
    defend(&mut w, USER, b, 1, &claims, &xs[1]).unwrap();
    assert_eq!(w.balance(&addr(USER)), before + BOND_C);
    assert_eq!(err(defend(&mut w, USER, b, 1, &claims, &xs[1])), "Claim not challenged");
    finalize(&mut w, b, &claims).unwrap();
    assert!(bool_view(&mut w, "isSpent(uint32[9])", &digest_words(&xs[1].nullifier)));
}

#[test]
fn a_false_claim_is_cancelled_and_its_stake_goes_to_the_watcher() {
    let (mut w, _, xs) = ready(0);
    // A claim for a note nobody withdrew: made-up keys.
    let mut false_claim = claim(&xs[0], 1, 0, MODE_BOTH);
    false_claim[..32].copy_from_slice(&[0x55; 32]);
    false_claim[36..56].copy_from_slice(&addr(ATTACKER));
    let claims = [claim(&xs[1], 1, 0, MODE_BOTH), false_claim].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    challenge(&mut w, b, &claims, 1).unwrap();
    w.time += WIN - 1;
    assert_eq!(err(expire(&mut w, b, &claims, 1)), "Defence window not over");
    w.time += 1;
    assert_eq!(err(defend(&mut w, RELAYER, b, 1, &claims, &xs[1])), "Defence window over");
    let before = w.balance(&addr(WATCHER));
    expire(&mut w, b, &claims, 1).unwrap();
    assert_eq!(w.balance(&addr(WATCHER)), before + BOND_B + BOND_C);
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM - BOND_B, BOND_B, 10 * DENOM));
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(w.balance(&addr(ATTACKER)), 1000 * DENOM);
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM - BOND_B, 0, 10 * DENOM));
    // The honest note 0 is untouched: it still withdraws on path A.
    let x = both(&mut w, &[hnote(1), hnote(2)], 0, to(USER));
    withdraw(&mut w, &x).unwrap();
}

#[test]
fn a_valid_claim_nobody_defends_frees_the_note_and_the_front_is_the_relayers_loss() {
    let (mut w, notes, xs) = ready(0);
    let claims = claim(&xs[0], 1, 0, MODE_BOTH);
    let b = claim_batch(&mut w, RELAYER, &claims, true).unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
    challenge(&mut w, b, &claims, 0).unwrap();
    w.time += WIN;
    expire(&mut w, b, &claims, 0).unwrap();
    w.time += WIN;
    assert_eq!(err(finalize(&mut w, b, &claims)), "Batch already finalized");
    // The vault paid and gets nothing back; the pool's deposits are whole: both notes still withdraw.
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM - BOND_B, 0, 9 * DENOM));
    for i in 0..2 {
        let x = both(&mut w, &notes, i, to(USER));
        withdraw(&mut w, &x).unwrap();
    }
}

#[test]
fn claims_follow_the_mode() {
    let (mut w, notes, _) = ready(0);
    change(&mut w, KIND_MODE, word_u64(MODE_PQ as u64));
    let full = both(&mut w, &notes, 0, claim_ext(RECIPIENT, 0));
    let mut x = drop_classic(both(&mut w, &notes, 0, claim_ext(RECIPIENT, 0)));
    // The defence names both roots of the deposit (spec §4), whatever the mode.
    x.c_root = full.c_root;
    let c = claim(&x, 1, 0, MODE_BOTH);
    assert_eq!(err(claim_batch_raw(&mut w, RELAYER, &c, false)), "Classic key does not fit the mode");
    let c = claim(&x, 1, 0, MODE_PQ);
    let b = claim_batch(&mut w, RELAYER, &c, false).unwrap();
    challenge(&mut w, b, &c, 0).unwrap();
    // Mode PQ: the defence needs only the STARK proof.
    defend(&mut w, USER, b, 0, &c, &x).unwrap();
    w.time += WIN;
    finalize(&mut w, b, &c).unwrap();
    assert!(bool_view(&mut w, "isSpent(uint32[9])", &digest_words(&x.nullifier)));
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
}

/// Decision of 28 December 2026 (spec §8): a challenge over a missing proof takes bond M, about the cost of posting
/// the defence; a defended one pays M to the defender and counts against the relayer in public.
#[test]
fn a_challenge_over_a_missing_proof_pays_only_the_posting_and_is_counted() {
    let (mut w, _, xs) = ready(0);
    let claims = [claim(&xs[0], 1, 0, MODE_BOTH), claim(&xs[1], 1, 0, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, true).unwrap();
    assert_eq!(err(fcall(&mut w, WATCHER, BOND_C, challenge_call(b, &claims, 0, fast::KIND_MISSING))), "Wrong challenge bond");
    assert_eq!(err(fcall(&mut w, WATCHER, BOND_M, challenge_call(b, &claims, 0, 3))), "Unknown kind of challenge");
    challenge_missing(&mut w, b, &claims, 0).unwrap();
    challenge_missing(&mut w, b, &claims, 1).unwrap();
    let mut c = sel("claimState(uint256,uint256)");
    c.extend(word_u64(b));
    c.extend(word_u64(0));
    let st = fcall(&mut w, USER, 0, c).unwrap();
    assert_eq!(Args { data: &st }.u64(2).unwrap(), fast::CLAIM_CHALLENGED as u64);
    assert_eq!(Args { data: &st }.u64(3).unwrap(), fast::KIND_MISSING as u64);
    // The relayer posts the proof: it gets M, which pays its posting, and its count goes up.
    let before = w.balance(&addr(RELAYER));
    defend(&mut w, RELAYER, b, 0, &claims, &xs[0]).unwrap();
    assert_eq!(w.balance(&addr(RELAYER)), before + BOND_M);
    let missing = |w: &mut World| {
        let mut c = sel("relayer(uint256)");
        c.extend(word_u64(1));
        let out = fcall(w, USER, 0, c).unwrap();
        Args { data: &out }.u64(4).unwrap()
    };
    assert_eq!(missing(&mut w), 1);
    // Nobody posts the second: the claim is cancelled, the watcher gets B and its M back.
    w.time += WIN;
    let before = w.balance(&addr(WATCHER));
    expire(&mut w, b, &claims, 1).unwrap();
    assert_eq!(w.balance(&addr(WATCHER)), before + BOND_B + BOND_M);
    assert_eq!(missing(&mut w), 1);
    finalize(&mut w, b, &claims).unwrap();
}

#[test]
fn a_kind_of_challenge_without_its_bond_is_off() {
    let (mut w, _, xs) = ready(0);
    w.s.storage.insert((addr(HREG), word_u64(hr::SLOT_BOND_M)), [0; 32]);
    let claims = claim(&xs[0], 1, 0, MODE_BOTH);
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    assert_eq!(err(fcall(&mut w, WATCHER, 0, challenge_call(b, &claims, 0, fast::KIND_MISSING))), "Challenge kind off");
}

/// Bonds change through the registry's timelock (decision of 28 December 2026); M <= C < B always holds, and a
/// batch or challenge keeps the bonds it started with.
#[test]
fn bonds_change_through_the_timelock_and_running_claims_keep_theirs() {
    use latheon_pq_pool::hybrid_registry::{KIND_BOND_B, KIND_BOND_C, KIND_BOND_M};
    let (mut w, _, xs) = ready(0);
    let claims = claim(&xs[0], 1, 0, MODE_BOTH);
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    challenge(&mut w, b, &claims, 0).unwrap();
    // Out of range, or breaking M <= C < B at execution.
    assert_eq!(err(propose(&mut w, KIND_BOND_C, [0; 32])), "Bond out of range");
    assert_eq!(err(propose(&mut w, KIND_BOND_B, [0xff; 32])), "Bond out of range");
    assert_eq!(err(reg(&mut w, USER, "propose(uint8,uint256)", KIND_BOND_C, Some(u128_word(1)))), "Not the admin");
    propose(&mut w, KIND_BOND_C, u128_word(BOND_B)).unwrap();
    w.time += DELAY;
    assert_eq!(err(execute(&mut w, KIND_BOND_C)), "Bonds must keep M <= C < B");
    reg(&mut w, ADMIN, "cancel(uint8)", KIND_BOND_C, None).unwrap();
    // B to 3, then C to 2, M to 2: each step keeps the rule.
    change(&mut w, KIND_BOND_B, u128_word(3 * DENOM));
    change(&mut w, KIND_BOND_C, u128_word(2 * DENOM));
    change(&mut w, KIND_BOND_M, u128_word(2 * DENOM));
    let out = w.call(addr(USER), addr(HREG), 0, &sel("bonds()")).unwrap();
    assert_eq!(out, [u128_word(2 * DENOM), u128_word(3 * DENOM), u128_word(2 * DENOM)].concat());
    let out = fcall(&mut w, USER, 0, sel("fastPathParams()")).unwrap();
    assert_eq!(out[64..], [u128_word(2 * DENOM), u128_word(3 * DENOM), u128_word(2 * DENOM)].concat());
    // The running challenge pays back its own bond, and the batch releases its own stake.
    let before = w.balance(&addr(WATCHER));
    expire(&mut w, b, &claims, 0).unwrap();
    assert_eq!(w.balance(&addr(WATCHER)), before + BOND_B + BOND_C);
    assert_eq!(err(finalize(&mut w, b, &claims)), "Batch already finalized");
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM - BOND_B, 0, 10 * DENOM));
    // A new batch locks the new B and a new challenge takes the new C.
    let b2 = claim_batch(&mut w, RELAYER, &claim(&xs[1], 1, 0, MODE_BOTH), false).unwrap();
    assert_eq!(relayer_funds(&mut w, 1).1, 3 * DENOM);
    assert_eq!(err(fcall(&mut w, WATCHER, BOND_C, challenge_call(b2, &claim(&xs[1], 1, 0, MODE_BOTH), 0, fast::KIND_INVALID))), "Wrong challenge bond");
    fcall(&mut w, WATCHER, 2 * DENOM, challenge_call(b2, &claim(&xs[1], 1, 0, MODE_BOTH), 0, fast::KIND_INVALID)).unwrap();
}

/// The vector the JS SDK (pq/sdk/src/fast.js) is checked against: one claim built here and read by the pool.
/// Regenerate with UPDATE_VECTORS=1; otherwise the file must match.
#[test]
fn fast_claim_vector_for_the_sdk() {
    let (mut w, _, _) = ready(0);
    let nullifier: Digest = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let c_null = fe(12345);
    let mut c = Vec::new();
    c.extend(pq_key(&nullifier));
    c.extend(classic_key(&c_null));
    c.extend(7u32.to_be_bytes());
    c.extend(addr(RECIPIENT));
    c.extend(2500u32.to_be_bytes());
    c.extend(1u16.to_be_bytes());
    c.extend(REF);
    let mut q = sel("claimExtDataHash(bytes)");
    q.extend(word_u64(0x20));
    q.extend(abi_bytes(&c));
    let ext = fcall(&mut w, USER, 0, q).unwrap();
    let classic = bn254::reduce(&ext.clone().try_into().unwrap());
    let h = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    let dec = |w: &[u8]| {
        let mut digits = vec![0u8];
        for &byte in w {
            let mut carry = byte as u32;
            for d in digits.iter_mut() {
                let v = *d as u32 * 256 + carry;
                *d = (v % 10) as u8;
                carry = v / 10;
            }
            while carry > 0 {
                digits.push((carry % 10) as u8);
                carry /= 10;
            }
        }
        digits.iter().rev().map(|d| (b'0' + d) as char).collect::<String>()
    };
    let text = format!(
        "{{\n  \"source\": \"pq/pool/tests/hybrid.rs fast_claim_vector_for_the_sdk\",\n  \"pqNullifier\": [1, 2, 3, 4, 5, 6, 7, 8, 9],\n  \"classicNullifier\": \"12345\",\n  \"index\": 7,\n  \"recipient\": \"0x{}\",\n  \"feeUnits\": 2500,\n  \"relayerIndex\": 1,\n  \"relayer\": \"0x{}\",\n  \"reference\": \"0x{}\",\n  \"denomination\": \"{}\",\n  \"chainId\": \"{}\",\n  \"claim\": \"0x{}\",\n  \"extKeccak\": \"0x{}\",\n  \"classicExtDataHash\": \"{}\"\n}}\n",
        h(&addr(RECIPIENT)), h(&addr(RELAYER)), h(&REF), DENOM, CHAIN, h(&c), h(&ext), dec(&classic)
    );
    let path = "tests/vectors/fast-claim.json";
    if std::env::var("UPDATE_VECTORS").is_ok() {
        std::fs::write(path, &text).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), text, "run with UPDATE_VECTORS=1 after a deliberate change");
}

// ---------- Finalizing claim by claim, and receivers that refuse the coin (29 December 2026) ----------

fn owed(w: &mut World, who: u8) -> u128 {
    let mut c = sel("owed(address)");
    c.extend(word_address(&addr(who)));
    let out = fcall(w, USER, 0, c).unwrap();
    u128::from_be_bytes(out[16..32].try_into().unwrap())
}

fn collect(w: &mut World, who: u8) -> Result<Vec<u8>, Vec<u8>> {
    let mut c = sel("collect(address)");
    c.extend(word_address(&addr(who)));
    fcall(w, USER, 0, c)
}

/// (done, settled mask) of a batch.
fn settled(w: &mut World, b: u64) -> (u64, u64) {
    let mut c = sel("batch(uint256)");
    c.extend(word_u64(b));
    let out = fcall(w, USER, 0, c).unwrap();
    (Args { data: &out }.u64(7).unwrap(), Args { data: &out }.u64(8).unwrap())
}

#[test]
fn one_dispute_does_not_hold_up_the_other_claims() {
    let (mut w, _, xs) = ready(10_000);
    let fee = DENOM / 100;
    let claims = [claim(&xs[0], 1, 10_000, MODE_BOTH), claim(&xs[1], 1, 10_000, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    w.time += WIN - 1;
    challenge(&mut w, b, &claims, 1).unwrap();
    assert_eq!(err(finalize(&mut w, b, &claims)), "Challenge window not over");
    w.time += 1;
    // Claim 0 is paid on time; claim 1 waits for its dispute.
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(settled(&mut w, b), (0, 1));
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM - fee);
    assert_eq!(relayer_funds(&mut w, 1).1, BOND_B);
    assert!(bool_view(&mut w, "isSpent(uint32[9])", &digest_words(&xs[0].nullifier)));
    assert!(!bool_view(&mut w, "isSpent(uint32[9])", &digest_words(&xs[1].nullifier)));
    // Not twice.
    assert_eq!(err(finalize(&mut w, b, &claims)), "Nothing to finalize");
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM - fee);
    // Defended: paid at once, and the batch is done.
    defend(&mut w, USER, b, 1, &claims, &xs[1]).unwrap();
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(settled(&mut w, b), (1, 3));
    assert_eq!(w.balance(&addr(RECIPIENT)), 2 * (DENOM - fee));
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 0, 10 * DENOM));
    assert_eq!(err(finalize(&mut w, b, &claims)), "Batch already finalized");
    // Exactly the relayer's stake and vault are left.
    assert_eq!(w.balance(&addr(HPOOL)), 20 * DENOM);
}

#[test]
fn the_mask_chooses_claims() {
    let (mut w, _, xs) = ready(0);
    let claims = [claim(&xs[0], 1, 0, MODE_BOTH), claim(&xs[1], 1, 0, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, true).unwrap();
    w.time += WIN;
    assert_eq!(err(finalize_some(&mut w, b, &claims, 0)), "Nothing to finalize");
    assert_eq!(err(finalize_some(&mut w, b, &claims, 4)), "Nothing to finalize");
    finalize_some(&mut w, b, &claims, 2).unwrap();
    assert_eq!(settled(&mut w, b), (0, 2));
    // Fronted: the vault got one denomination back, one claim's stake is free.
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, BOND_B, 9 * DENOM));
    finalize_some(&mut w, b, &claims, 3).unwrap();
    assert_eq!(settled(&mut w, b), (1, 3));
    assert_eq!(relayer_funds(&mut w, 1), (10 * DENOM, 0, 10 * DENOM));
}

/// Before this change one recipient that refuses the coin made `finalize` revert for the whole batch, forever: the
/// other notes stayed pending and could not leave by path A either.
#[test]
fn a_recipient_that_refuses_the_coin_does_not_freeze_the_batch() {
    let (mut w, notes, xs) = ready(0);
    let bad = both(&mut w, &notes, 1, claim_ext(0x50, 0));
    let claims = [claim(&bad, 1, 0, MODE_BOTH), claim(&xs[0], 1, 0, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    // A contract cannot be claimed for without fronting, but one can appear at the address during the window.
    w.deploy(addr(0x50), Code::Refuser, &[]);
    w.time += WIN;
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(settled(&mut w, b), (1, 3));
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
    assert_eq!(owed(&mut w, 0x50), DENOM);
    assert_eq!(w.balance(&addr(HPOOL)), 20 * DENOM + DENOM);
    // Still refusing: the amount stays owed. Once it accepts, anyone can have it paid, to it and once.
    assert_eq!(err(collect(&mut w, 0x50)), "Native transfer failed");
    assert_eq!(owed(&mut w, 0x50), DENOM);
    w.code.remove(&addr(0x50));
    collect(&mut w, 0x50).unwrap();
    assert_eq!(w.balance(&addr(0x50)), DENOM);
    assert_eq!(err(collect(&mut w, 0x50)), "Nothing owed");
    assert_eq!(w.balance(&addr(HPOOL)), 20 * DENOM);
}

/// The same through `expire`: a challenger contract that refuses the coin kept its claim open, and with it the batch.
#[test]
fn a_challenger_that_refuses_the_coin_does_not_freeze_the_batch() {
    let (mut w, _, xs) = ready(0);
    w.fund(&addr(0x50), 10 * DENOM);
    let claims = [claim(&xs[0], 1, 0, MODE_BOTH), claim(&xs[1], 1, 0, MODE_BOTH)].concat();
    let b = claim_batch(&mut w, RELAYER, &claims, false).unwrap();
    fcall(&mut w, 0x50, BOND_C, challenge_call(b, &claims, 1, fast::KIND_INVALID)).unwrap();
    w.deploy(addr(0x50), Code::Refuser, &[]);
    w.time += WIN;
    expire(&mut w, b, &claims, 1).unwrap();
    assert_eq!(owed(&mut w, 0x50), BOND_B + BOND_C);
    assert_eq!(settled(&mut w, b), (0, 2));
    finalize(&mut w, b, &claims).unwrap();
    assert_eq!(settled(&mut w, b), (1, 3));
    assert_eq!(w.balance(&addr(RECIPIENT)), DENOM);
}

// ---------- Payments V3 (V9 step 4, docs/pq-payments-v3-design.md) ----------

use latheon_pq_pool::hybrid_pay as hp;

const PAY: u8 = 0x70;

/// Four pools (100, 50, 10, 1) with the fast path on, the payment contract, and a relayer (index 1 in every pool) with
/// stake and vault that made the contract its operator.
fn pay_world() -> World {
    let mut w = router_world();
    for (s, v) in [(hr::SLOT_BOND_C, BOND_C), (hr::SLOT_BOND_B, BOND_B), (hr::SLOT_BOND_M, BOND_M)] {
        w.s.storage.insert((addr(HREG), word_u64(s)), u128_word(v));
    }
    let mut slots = vec![(hp::SLOT_COUNT, word_u64(4))];
    for (i, p) in ROUTER_POOLS.iter().enumerate() {
        slots.push((hp::SLOT_POOLS + i as u64, word_address(&addr(*p))));
        for s in [fast::SLOT_W, fast::SLOT_D] {
            w.s.storage.insert((addr(*p), word_u64(s)), word_u64(WIN));
        }
    }
    w.deploy(addr(PAY), Code::HybridPay, &slots);
    for who in [RELAYER, WATCHER, OTHER_RELAYER] {
        w.fund(&addr(who), 10_000 * DENOM);
    }
    for (p, d) in ROUTER_POOLS.iter().zip(ROUTER_DENOMS) {
        let mut c = sel("registerRelayer(string)");
        c.extend(word_u64(0x20));
        c.extend(abi_bytes(b"https://relayer.example/"));
        w.call(addr(RELAYER), addr(*p), 0, &c).unwrap();
        w.call(addr(RELAYER), addr(*p), 50 * DENOM, &sel("stake()")).unwrap();
        w.call(addr(RELAYER), addr(*p), 10 * d, &sel("fund()")).unwrap();
        set_operator(&mut w, RELAYER, *p, PAY, true).unwrap();
    }
    w
}

/// Deposits one note into one of the four pools.
fn coin_in(w: &mut World, pool: u8, n: &HNote) {
    let d = ROUTER_DENOMS[ROUTER_POOLS.iter().position(|&p| p == pool).unwrap()];
    w.call(addr(USER), addr(pool), d, &deposit_call(&n.classic, &n.pq.commitment())).unwrap();
}

fn set_operator(w: &mut World, from: u8, pool: u8, who: u8, on: bool) -> Result<Vec<u8>, Vec<u8>> {
    let mut c = sel("setOperator(address,bool)");
    c.extend(word_address(&addr(who)));
    c.extend(word_bool(on));
    w.call(addr(from), addr(pool), 0, &c)
}

fn out(pool: u8, n: &HNote) -> Vec<u8> {
    let mut v = vec![pool];
    v.extend(n.classic);
    n.pq.commitment().iter().for_each(|x| v.extend(x.to_be_bytes()));
    assert_eq!(v.len(), hp::OUT_BYTES);
    v
}

fn later(o: &[u8]) -> Vec<u8> {
    let mut v = vec![o[0]];
    v.extend(keccak(o));
    v
}

fn outputs_hash(shown: &[Vec<u8>], rest: &[Vec<u8>]) -> Word {
    keccak(&shown.iter().chain(rest).flat_map(|o| later(o)).collect::<Vec<u8>>())
}

/// The reference as a wallet computes it.
fn pay_ref(w: &World, outputs: &Word, payer: &Word) -> [u8; 16] {
    let mut b = [0u8; 32].to_vec();
    b[..14].copy_from_slice(b"latheon.pay.v3");
    b.extend(word_u64(w.chain_id));
    b.extend(word_address(&addr(PAY)));
    b.extend(outputs);
    b.extend(payer);
    keccak(&b)[..16].try_into().unwrap()
}

/// A claim with its pool index for note `n` (the nullifiers as its proofs would show them).
fn pay_claim(w: &World, pool: u8, n: &HNote, reference: [u8; 16]) -> Vec<u8> {
    let ctx = from_f(&latheon_pq::encode::ctx(w.chain_id, &addr(ROUTER_POOLS[pool as usize])));
    let mut c = vec![pool];
    c.extend(pq_key(&n.pq.nullifier(&ctx)));
    c.extend(classic_key(&n.classic_null));
    c.extend(0u32.to_be_bytes());
    c.extend(addr(PAY));
    c.extend(0u32.to_be_bytes());
    c.extend(1u16.to_be_bytes());
    c.extend(reference);
    assert_eq!(c.len(), hp::IN_BYTES);
    c
}

fn pay_call(claims: &[u8], shown: &[Vec<u8>], rest: &[Vec<u8>], payer: &Word) -> Vec<u8> {
    let parts = [claims.to_vec(), shown.concat(), rest.iter().flat_map(|o| later(o)).collect()];
    let mut v = sel("pay(bytes,bytes,bytes,bytes32)");
    let mut off = 0x80;
    for p in &parts {
        v.extend(word_u64(off));
        off += 32 + (p.len() as u64).div_ceil(32) * 32;
    }
    v.extend(payer);
    parts.iter().for_each(|p| v.extend(abi_bytes(p)));
    v
}

const PAYER: Word = [0x77; 32];

/// Pays with `ins` (pool index, note) into the outputs, sent by the relayer.
fn pay(w: &mut World, ins: &[(u8, &HNote)], shown: &[Vec<u8>], rest: &[Vec<u8>]) -> Result<Vec<u8>, Vec<u8>> {
    let r = pay_ref(w, &outputs_hash(shown, rest), &PAYER);
    let claims: Vec<u8> = ins.iter().flat_map(|(p, n)| pay_claim(w, *p, n, r)).collect();
    w.call(addr(RELAYER), addr(PAY), 0, &pay_call(&claims, shown, rest, &PAYER))
}

fn complete(w: &mut World, from: u8, outs: &[Vec<u8>]) -> Result<Vec<u8>, Vec<u8>> {
    let mut c = sel("complete(bytes)");
    c.extend(word_u64(0x20));
    c.extend(abi_bytes(&outs.concat()));
    w.call(addr(from), addr(PAY), 0, &c)
}

fn output_state(w: &mut World, o: &[u8]) -> u64 {
    let mut c = sel("outputState(bytes32)");
    c.extend(keccak(o));
    Args { data: &w.call(addr(USER), addr(PAY), 0, &c).unwrap() }.u64(0).unwrap()
}

/// A payment of 37 from a note of 50: 3x10 + 7x1 for the shop, 1x10 + 3x1 change, in mixed order.
fn order_37(seed: u64) -> (Vec<Vec<u8>>, Vec<Vec<u8>>) {
    let shop: Vec<Vec<u8>> = (0..10).map(|i| out(if i < 3 { 2 } else { 3 }, &hnote(seed + i))).collect();
    let change: Vec<Vec<u8>> = (0..4).map(|i| out(if i < 1 { 2 } else { 3 }, &hnote(seed + 50 + i))).collect();
    (shop, change)
}

#[test]
fn pay_selectors_and_reference() {
    for (sig, s) in [
        ("pay(bytes,bytes,bytes,bytes32)", hp::sel::PAY),
        ("complete(bytes)", hp::sel::COMPLETE),
        ("reference(bytes32,bytes32)", hp::sel::REFERENCE),
        ("outputState(bytes32)", hp::sel::OUTPUT_STATE),
        ("pools(uint256)", hp::sel::POOLS),
        ("poolCount()", hp::sel::POOL_COUNT),
    ] {
        assert_eq!(sel(sig), s.to_vec(), "{sig}");
    }
    let mut w = pay_world();
    let mut c = sel("reference(bytes32,bytes32)");
    c.extend([5; 32]);
    c.extend(PAYER);
    let got = w.call(addr(USER), addr(PAY), 0, &c).unwrap();
    assert_eq!(got[..16], pay_ref(&w, &[5; 32], &PAYER));
    assert_eq!(got[16..], [0; 16]);
}

#[test]
fn a_payment_turns_notes_into_the_shops_notes_and_change() {
    let mut w = pay_world();
    let coin = hnote(1);
    coin_in(&mut w, ROUTER_POOLS[1], &coin);
    let (shop, change) = order_37(100);
    let mut all = [change.clone(), shop.clone()].concat();
    all.rotate_left(6);
    let vault = 10 * ROUTER_DENOMS[1];
    pay(&mut w, &[(1, &coin)], &all, &[]).unwrap();
    assert_eq!((next_index(&mut w, ROUTER_POOLS[2]), next_index(&mut w, ROUTER_POOLS[3])), (4, 10));
    assert_eq!(w.balance(&addr(PAY)), 0);
    assert_eq!(w.balance(&addr(ROUTER_POOLS[2])), 40 * UNIT + 50 * DENOM + 10 * ROUTER_DENOMS[2]);
    // The relayer fronted 50 and gets it back after the window.
    let mut c = sel("relayer(uint256)");
    c.extend(word_u64(1));
    let v = w.call(addr(USER), addr(ROUTER_POOLS[1]), 0, &c).unwrap();
    assert_eq!(v[96..128], u128_word(vault - 50 * UNIT));
    assert!(all.iter().all(|o| o[0] < 4) && output_state(&mut w, &shop[0]) == hp::OUT_DONE);
    // The event names the payment, not the price or the shop.
    let (at, topics, data) = w.s.logs.last().unwrap().clone();
    assert_eq!(at, addr(PAY));
    assert_eq!(topics[0], keccak(hp::EVENT_PAYMENT));
    assert_eq!(topics[1][..16], pay_ref(&w, &outputs_hash(&all, &[]), &PAYER));
    assert_eq!(data, [PAYER, [0; 32]].concat());
}

#[test]
fn an_order_is_paid_once() {
    let mut w = pay_world();
    let (a, b) = (hnote(1), hnote(2));
    coin_in(&mut w, ROUTER_POOLS[1], &a);
    coin_in(&mut w, ROUTER_POOLS[1], &b);
    let (shop, change) = order_37(100);
    let (_, change2) = order_37(300);
    pay(&mut w, &[(1, &a)], &[shop.clone(), change].concat(), &[]).unwrap();
    // Another wallet, other change, the same order: refused, also when the shop's outputs are left for later.
    assert_eq!(err(pay(&mut w, &[(1, &b)], &[shop.clone(), change2.clone()].concat(), &[])), "Output already used");
    assert_eq!(err(pay(&mut w, &[(1, &b)], &change2, &shop)), "Output already used");
    // Through another payment contract, which knows nothing of the first: the pool refuses the commitment.
    let slots: Vec<(u64, Word)> = (0..5).map(|i| (i, w.s.storage[&(addr(PAY), word_u64(i))])).collect();
    w.deploy(addr(PAY + 1), Code::HybridPay, &slots);
    set_operator(&mut w, RELAYER, ROUTER_POOLS[1], PAY + 1, true).unwrap();
    let outs = [shop, change2].concat();
    let mut r = [0u8; 32].to_vec();
    r[..14].copy_from_slice(b"latheon.pay.v3");
    r.extend([word_u64(w.chain_id), word_address(&addr(PAY + 1)), outputs_hash(&outs, &[]), PAYER].concat());
    let mut claim = pay_claim(&w, 1, &b, keccak(&r)[..16].try_into().unwrap());
    claim[37..57].copy_from_slice(&addr(PAY + 1));
    let call = pay_call(&claim, &outs, &[], &PAYER);
    assert_eq!(err(w.call(addr(RELAYER), addr(PAY + 1), 0, &call)), "Classic commitment already in this pool");
    assert_eq!(w.balance(&addr(PAY + 1)), 0);
}

#[test]
fn outputs_left_for_later_are_completed_by_anyone_and_only_there() {
    let mut w = pay_world();
    let coin = hnote(1);
    coin_in(&mut w, ROUTER_POOLS[1], &coin);
    let (shop, change) = order_37(100);
    pay(&mut w, &[(1, &coin)], &shop, &change).unwrap();
    assert_eq!(w.balance(&addr(PAY)), 13 * UNIT);
    assert_eq!(output_state(&mut w, &change[0]), hp::OUT_WAITING);
    // Nothing but the exact outputs, whole or in parts, by anyone, once.
    assert_eq!(err(complete(&mut w, ATTACKER, &[out(2, &hnote(999))])), "Not a waiting output");
    assert_eq!(err(complete(&mut w, ATTACKER, &[change[0].clone(), change[0].clone()])), "Not a waiting output");
    assert_eq!(err(complete(&mut w, ATTACKER, &[change[0].clone(), shop[0].clone()])), "Not a waiting output");
    complete(&mut w, ATTACKER, &change[1..]).unwrap();
    assert_eq!(w.balance(&addr(PAY)), 10 * UNIT);
    let mut p = sel("setDepositsPaused(bool)");
    p.extend(word_bool(true));
    w.call(addr(GUARDIAN), addr(ROUTER_POOLS[2]), 0, &p).unwrap();
    assert_eq!(err(complete(&mut w, USER, &change[..1])), "Deposits paused"); // stays waiting
    let n = p.len();
    p[n - 1] = 0;
    w.call(addr(GUARDIAN), addr(ROUTER_POOLS[2]), 0, &p).unwrap();
    complete(&mut w, USER, &change[..1]).unwrap();
    assert_eq!(err(complete(&mut w, USER, &change[..1])), "Not a waiting output");
    assert_eq!(w.balance(&addr(PAY)), 0);
}

#[test]
fn several_notes_from_several_pools() {
    let mut w = pay_world();
    let ns = notes(1, 4);
    for (n, p) in ns.iter().zip([0, 0, 1, 3]) {
        coin_in(&mut w, ROUTER_POOLS[p], n);
    }
    let ins = [(0, &ns[0]), (0, &ns[1]), (1, &ns[2]), (3, &ns[3])];
    let outs = [out(0, &hnote(100)), out(0, &hnote(101)), out(1, &hnote(102)), out(3, &hnote(103))];
    let unsorted = [ins[2], ins[0], ins[1], ins[3]];
    assert_eq!(err(pay(&mut w, &unsorted, &outs, &[])), "Claims must be sorted by pool");
    assert_eq!(err(pay(&mut w, &[ins[0], ins[0], ins[2], ins[3]], &outs, &[])), "Duplicate classic key");
    pay(&mut w, &ins, &outs, &[]).unwrap();
    assert_eq!(err(pay(&mut w, &ins[3..], &[out(3, &hnote(200))], &[])), "Classic key not free");
}

/// Found on 1 January 2027: a hostile relayer with the buyer's proofs claimed the note past the payment contract, not fronted. After
/// the window the pool paid the contract, which takes no coin outside a payment, and the money was owed to it for ever.
#[test]
fn a_relayer_cannot_take_a_note_past_the_payment_contract() {
    let mut w = pay_world();
    let coin = hnote(1);
    coin_in(&mut w, ROUTER_POOLS[1], &coin);
    let (shop, change) = order_37(100);
    let all = [shop, change].concat();
    let claim = pay_claim(&w, 1, &coin, pay_ref(&w, &outputs_hash(&all, &[]), &PAYER));
    let mut direct = |fronted: bool| {
        let mut c = sel("claimBatch(bytes,bool)");
        c.extend(word_u64(0x40));
        c.extend(word_bool(fronted));
        c.extend(abi_bytes(&claim[1..]));
        err(w.call(addr(RELAYER), addr(ROUTER_POOLS[1]), 0, &c))
    };
    assert_eq!(direct(false), "A contract must be paid at once");
    assert_eq!(direct(true), "Native transfer failed");
    // The note is untouched: the payment goes through.
    pay(&mut w, &[(1, &coin)], &all, &[]).unwrap();
}

#[test]
fn pay_refusals_change_nothing() {
    let mut w = pay_world();
    let coin = hnote(1);
    coin_in(&mut w, ROUTER_POOLS[1], &coin);
    let (shop, change) = order_37(100);
    let all = [shop.clone(), change.clone()].concat();
    let r = pay_ref(&w, &outputs_hash(&all, &[]), &PAYER);
    let good = pay_claim(&w, 1, &coin, r);
    let before = w.s.clone();
    let mut send = |from: u8, value: u128, data: Vec<u8>| err(w.call(addr(from), addr(PAY), value, &data));
    let with = |at: usize, bytes: &[u8]| {
        let mut c = good.clone();
        c[at..at + bytes.len()].copy_from_slice(bytes);
        c
    };
    // The outputs, their order and the payer key are what the buyer's proofs are made for.
    let mut swapped = all.clone();
    swapped[13] = out(3, &hnote(999));
    assert_eq!(send(RELAYER, 0, pay_call(&good, &swapped, &[], &PAYER)), "Claim is for another payment");
    let mut order = all.clone();
    order.swap(0, 1);
    assert_eq!(send(RELAYER, 0, pay_call(&good, &order, &[], &PAYER)), "Claim is for another payment");
    assert_eq!(send(RELAYER, 0, pay_call(&good, &all, &[], &[1; 32])), "Claim is for another payment");
    assert_eq!(send(RELAYER, 0, pay_call(&with(37, &addr(ATTACKER)), &all, &[], &PAYER)), "Claim pays someone else");
    assert_eq!(send(RELAYER, 0, pay_call(&with(57, &1u32.to_be_bytes()), &all, &[], &PAYER)), "A payment has no fee");
    assert_eq!(send(RELAYER, 0, pay_call(&with(61, &2u16.to_be_bytes()), &all, &[], &PAYER)), "Not this relayer");
    // Only the relayer itself can spend its vault through the contract.
    assert_eq!(send(OTHER_RELAYER, 0, pay_call(&good, &all, &[], &PAYER)), "Not this relayer");
    // Value in = value out.
    let short = &all[..13];
    let c = pay_claim(&World::new(), 1, &coin, {
        let mut b = [0u8; 32].to_vec();
        b[..14].copy_from_slice(b"latheon.pay.v3");
        b.extend([word_u64(CHAIN), word_address(&addr(PAY)), outputs_hash(short, &[]), PAYER].concat());
        keccak(&b)[..16].try_into().unwrap()
    });
    assert_eq!(send(RELAYER, 0, pay_call(&c, short, &[], &PAYER)), "The outputs do not add up to the notes");
    // Shapes.
    let twice = [all.clone(), vec![all[0].clone()]].concat();
    assert_eq!(send(RELAYER, 0, pay_call(&good, &twice, &[], &PAYER)), "Output already used");
    assert_eq!(send(RELAYER, 0, pay_call(&[], &all, &[], &PAYER)), "Between 1 and 32 notes");
    assert_eq!(send(RELAYER, 0, pay_call(&good, &[], &[], &PAYER)), "Between 1 and 64 outputs");
    assert_eq!(send(RELAYER, 0, pay_call(&good[..78], &all, &[], &PAYER)), "Bad calldata");
    let mut x = out(0, &hnote(5));
    x[0] = 4;
    assert_eq!(send(RELAYER, 0, pay_call(&good, &[x], &[], &PAYER)), "Unknown pool");
    let mut call = pay_call(&good, &all, &[], &PAYER);
    call.extend([0; 32]);
    assert_eq!(send(RELAYER, 0, call), "Bad calldata");
    assert_eq!(send(RELAYER, 1, pay_call(&good, &all, &[], &PAYER)), "Not payable");
    assert_eq!(send(USER, 1, vec![]), "Not payable");
    assert_eq!(w.s.storage, before.storage);
    assert_eq!(w.s.balances, before.balances);
    // Without the operator's right, and with too little in the vault.
    set_operator(&mut w, RELAYER, ROUTER_POOLS[1], PAY, false).unwrap();
    assert_eq!(err(pay(&mut w, &[(1, &coin)], &all, &[])), "Not a registered relayer");
    set_operator(&mut w, RELAYER, ROUTER_POOLS[1], PAY, true).unwrap();
    let mut u = sel("unfund(uint256)");
    u.extend(u128_word(10 * ROUTER_DENOMS[1]));
    w.call(addr(RELAYER), addr(ROUTER_POOLS[1]), 0, &u).unwrap();
    assert_eq!(err(pay(&mut w, &[(1, &coin)], &all, &[])), "Not enough in the vault");
    assert_eq!(err(set_operator(&mut w, USER, ROUTER_POOLS[1], PAY, true)), "Not a registered relayer");
}

#[test]
fn a_payment_is_defended_with_the_buyers_proofs_and_a_false_one_is_the_relayers_loss() {
    let mut w = pay_world();
    let coin = hnote(1);
    let pool = ROUTER_POOLS[1];
    coin_in(&mut w, pool, &coin);
    let (shop, change) = order_37(100);
    let all = [shop, change].concat();
    let r = pay_ref(&w, &outputs_hash(&all, &[]), &PAYER);
    // The proofs the buyer makes: for the payment contract, the relayer, no fee and this reference.
    let mut ext = to(PAY);
    ext.relayer = addr(RELAYER);
    ext.payment_ref = [0; 32];
    ext.payment_ref[..16].copy_from_slice(&r);
    let pq = prove(&coin.pq, &[coin.pq.commitment()], 0, w.chain_id, &addr(pool), ext.clone());
    let c_root = classic_root(&[coin.classic]);
    let ctx = w.call(addr(USER), addr(pool), 0, &sel("classicCtx()")).unwrap();
    let mut c = sel("classicExtDataHash((address,address,uint256,bytes32,uint256))");
    c.extend(ext.words());
    let e = w.call(addr(USER), addr(pool), 0, &c).unwrap();
    let c_proof = classic_mock_proof(&[c_root.to_vec(), coin.classic_null.to_vec(), ctx, e].concat());
    pay(&mut w, &[(1, &coin)], &all, &[]).unwrap();
    let claim = pay_claim(&w, 1, &coin, r)[1..].to_vec();
    w.call(addr(WATCHER), addr(pool), BOND_C, &challenge_call(1, &claim, 0, fast::KIND_INVALID)).unwrap();
    let mut d = sel("defend(uint256,uint256,uint256,uint256,uint32[9],uint32[9],uint256[8],bytes,bytes)");
    d.extend([word_u64(1), word_u64(0), c_root, coin.classic_null].concat());
    d.extend(digest_words(&pq.root));
    d.extend(digest_words(&pq.nullifier));
    d.extend(&c_proof);
    let at = 32 * (4 + 18 + 8 + 2) as u64;
    d.extend(word_u64(at));
    d.extend(word_u64(at + 32 + (claim.len() as u64).div_ceil(32) * 32));
    d.extend(abi_bytes(&claim));
    d.extend(abi_bytes(&pq.proof));
    w.call(addr(RELAYER), addr(pool), 0, &d).unwrap();

    // A claim for a note that does not exist: the outputs stay good, the relayer pays for them.
    let ghost = hnote(77);
    let outs = [out(1, &hnote(500))];
    pay(&mut w, &[(1, &ghost)], &outs, &[]).unwrap();
    let g = pay_claim(&w, 1, &ghost, pay_ref(&w, &outputs_hash(&outs, &[]), &PAYER))[1..].to_vec();
    w.call(addr(WATCHER), addr(pool), BOND_C, &challenge_call(2, &g, 0, fast::KIND_INVALID)).unwrap();
    w.time += WIN + 1;
    w.call(addr(WATCHER), addr(pool), 0, &batch_call("expire(uint256,bytes,uint256)", 2, &g, Some(0))).unwrap();
    let mut q = sel("relayer(uint256)");
    q.extend(word_u64(1));
    let v = w.call(addr(USER), addr(pool), 0, &q).unwrap();
    assert_eq!(v[32..64], u128_word(50 * DENOM - BOND_B)); // the stake of the false claim
    assert_eq!(v[96..128], u128_word(10 * ROUTER_DENOMS[1] - 100 * UNIT)); // both fronts, the first still to return
    assert_eq!(next_index(&mut w, pool), 2);
}

/// The encodings the SDK (pq/sdk/src/pay.js) must produce, from a payment this contract accepted.
#[test]
fn pay_vector_for_the_sdk() {
    let mut w = pay_world();
    let coin = hnote(1);
    coin_in(&mut w, ROUTER_POOLS[1], &coin);
    let (shop, change) = order_37(100);
    let hash = outputs_hash(&shop, &change);
    let r = pay_ref(&w, &hash, &PAYER);
    let claim = pay_claim(&w, 1, &coin, r);
    let call = pay_call(&claim, &shop, &change, &PAYER);
    w.call(addr(RELAYER), addr(PAY), 0, &call).unwrap();
    let mut done = sel("complete(bytes)");
    done.extend(word_u64(0x20));
    done.extend(abi_bytes(&change.concat()));
    w.call(addr(USER), addr(PAY), 0, &done).unwrap();
    let h = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    let list = |l: &[Vec<u8>]| l.iter().map(|o| format!("\"0x{}\"", h(o))).collect::<Vec<_>>().join(", ");
    let text = format!(
        "{{\n  \"source\": \"pq/pool/tests/hybrid.rs pay_vector_for_the_sdk\",\n  \"chainId\": \"{}\",\n  \"contract\": \"0x{}\",\n  \"payerKey\": \"0x{}\",\n  \"now\": [{}],\n  \"later\": [{}],\n  \"outputsHash\": \"0x{}\",\n  \"reference\": \"0x{}\",\n  \"pool\": 1,\n  \"claim\": \"0x{}\",\n  \"pay\": \"0x{}\",\n  \"complete\": \"0x{}\"\n}}\n",
        w.chain_id, h(&addr(PAY)), h(&PAYER), list(&shop), list(&change), h(&hash), h(&r), h(&claim[1..]), h(&call), h(&done)
    );
    let path = "tests/vectors/pay.json";
    if std::env::var("UPDATE_VECTORS").is_ok() {
        std::fs::write(path, &text).unwrap();
    }
    assert_eq!(std::fs::read_to_string(path).unwrap(), text, "run with UPDATE_VECTORS=1 after a deliberate change");
}
