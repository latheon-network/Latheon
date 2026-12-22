//! The pool and the registry on the in-memory chain, with real Plonky3 proofs and `pq/verifier`.
mod common;
use common::*;
use latheon_pq_pool::abi::{word_address, word_bool, word_u64};
use latheon_pq_pool::hash::{D, DEPTH, Digest, ZEROS};

struct Fixture {
    w: World,
    notes: Vec<Note>,
    leaves: Vec<Digest>,
}

/// A pool with `n` deposits.
fn with_deposits(n: usize) -> Fixture {
    let mut w = setup();
    let mut notes = vec![];
    let mut leaves = vec![];
    for i in 0..n {
        let note = Note::new(1000 + i as u64);
        let c = note.commitment();
        w.call(addr(USER), addr(POOL), DENOM, &deposit_calldata(&c))
            .unwrap();
        notes.push(note);
        leaves.push(c);
    }
    Fixture { w, notes, leaves }
}

fn view_digest(w: &mut World, sig: &str, d: Option<&Digest>) -> Vec<u8> {
    let mut call = sel(sig);
    if let Some(d) = d {
        call.extend(digest_words(d));
    }
    w.call(addr(USER), addr(POOL), 0, &call).unwrap()
}

fn root_of(leaves: &[Digest]) -> Digest {
    // The root through the path of leaf 0 (any leaf gives the same root).
    let p = path(leaves, 0);
    (0..DEPTH).fold(leaves[0], |cur, l| {
        latheon_pq_pool::hash::hash(4, &cur, &p[l])
    })
}

#[test]
fn not_initialised_pool_refuses_everything() {
    let mut w = setup();
    w.deploy(addr(0x40), Code::Pool, &[]);
    let c = Note::new(1).commitment();
    assert_eq!(
        err(w.call(addr(USER), addr(0x40), DENOM, &deposit_calldata(&c))),
        "Not initialised"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(0x40), 0, &sel("nextIndex()"))),
        "Not initialised"
    );
}

#[test]
fn deposits_build_the_same_tree_as_the_wallet() {
    let mut f = with_deposits(5);
    assert_eq!(view_digest(&mut f.w, "nextIndex()", None), word_u64(5));
    let root = read_digest(&view_digest(&mut f.w, "currentRoot()", None));
    assert_eq!(root, root_of(&f.leaves));
    // Every root the pool had is still known, the empty tree's too.
    for k in 1..=5 {
        let r = root_of(&f.leaves[..k]);
        assert_eq!(
            view_digest(&mut f.w, "isKnownRoot(uint32[9])", Some(&r)),
            word_bool(true)
        );
    }
    assert_eq!(
        view_digest(&mut f.w, "isKnownRoot(uint32[9])", Some(&ZEROS[DEPTH])),
        word_bool(true)
    );
    assert_eq!(
        view_digest(&mut f.w, "isKnownRoot(uint32[9])", Some(&[1; D])),
        word_bool(false)
    );
    assert_eq!(
        view_digest(&mut f.w, "commitmentInPool(uint32[9])", Some(&f.leaves[3])),
        word_bool(true)
    );
    // Deposit events carry the commitment and the leaf index.
    let deposits: Vec<_> =
        f.w.s
            .logs
            .iter()
            .filter(|l| l.1[0] == keccak(b"Deposit(uint32[9],uint32,uint256)"))
            .collect();
    assert_eq!(deposits.len(), 5);
    assert_eq!(read_digest(&deposits[2].2), f.leaves[2]);
    assert_eq!(deposits[2].2[32 * 9..32 * 10], word_u64(2));
    assert_eq!(f.w.balance(&addr(POOL)), 5 * DENOM);
}

#[test]
fn deposit_rules() {
    let mut w = setup();
    let c = Note::new(1).commitment();
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), DENOM - 1, &deposit_calldata(&c))),
        "Wrong amount"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), 2 * DENOM, &deposit_calldata(&c))),
        "Wrong amount"
    );
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), DENOM, &deposit_calldata(&[0; D]))),
        "Commitment out of range"
    );
    let mut big = c;
    big[4] = 0x7f00_0001; // p
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), DENOM, &deposit_calldata(&big))),
        "Commitment out of range"
    );
    w.call(addr(USER), addr(POOL), DENOM, &deposit_calldata(&c))
        .unwrap();
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), DENOM, &deposit_calldata(&c))),
        "Commitment already in this pool"
    );
    // The same commitment in another pool is fine (its nullifier differs there).
    deploy_pool(&mut w, POOL_B);
    w.call(addr(USER), addr(POOL_B), DENOM, &deposit_calldata(&c))
        .unwrap();
    // Value sent to a function that is not deposit.
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), 1, &sel("nextIndex()"))),
        "Not payable"
    );
    // Trailing bytes.
    let mut long = deposit_calldata(&Note::new(2).commitment());
    long.push(0);
    assert_eq!(
        err(w.call(addr(USER), addr(POOL), DENOM, &long)),
        "Bad calldata"
    );
    assert_eq!(w.balance(&addr(POOL)), DENOM);
}

#[test]
fn withdraw_pays_once_and_only_what_was_proved() {
    let mut f = with_deposits(3);
    let chain = f.w.chain_id;
    let pool = addr(POOL);
    let x = prove(
        &f.notes[1],
        &f.leaves,
        1,
        chain,
        &pool,
        Ext::to(addr(RECIPIENT), chain),
    );
    let call = withdraw_calldata(&x);

    // Changing any part of the call that the proof binds is refused.
    let mut other = x.ext.clone();
    other.recipient = addr(0x66);
    let mut y = Withdrawal {
        ext: other,
        ..clone(&x)
    };
    assert_eq!(
        err(f.w.call(addr(RELAYER), pool, 0, &withdraw_calldata(&y))),
        "Invalid proof"
    );
    y.ext = Ext {
        payment_ref: [8; 32],
        ..x.ext.clone()
    };
    assert_eq!(
        err(f.w.call(addr(RELAYER), pool, 0, &withdraw_calldata(&y))),
        "Invalid proof"
    );
    let mut z = clone(&x);
    z.nullifier[0] ^= 1;
    assert_eq!(
        err(f.w.call(addr(RELAYER), pool, 0, &withdraw_calldata(&z))),
        "Invalid proof"
    );
    let mut z = clone(&x);
    z.proof[1000] ^= 1;
    assert_eq!(
        err(f.w.call(addr(RELAYER), pool, 0, &withdraw_calldata(&z))),
        "Invalid proof"
    );
    let mut z = clone(&x);
    z.root = root_of(&f.leaves[..1]); // a known root, but not the one proved
    assert_eq!(
        err(f.w.call(addr(RELAYER), pool, 0, &withdraw_calldata(&z))),
        "Invalid proof"
    );

    // The honest call pays the recipient once.
    f.w.call(addr(RELAYER), pool, 0, &call).unwrap();
    assert_eq!(f.w.balance(&addr(RECIPIENT)), DENOM);
    assert_eq!(f.w.balance(&pool), 2 * DENOM);
    assert_eq!(
        view_digest(&mut f.w, "isSpent(uint32[9])", Some(&x.nullifier)),
        word_bool(true)
    );
    assert_eq!(
        err(f.w.call(addr(RELAYER), pool, 0, &call)),
        "Note already spent"
    );
    let ev = f.w.s.logs.last().unwrap();
    assert_eq!(
        ev.1[0],
        keccak(b"Withdrawal(address,uint32[9],address,uint256,bytes32,uint256)")
    );
    assert_eq!(ev.1[1], word_address(&addr(RECIPIENT)));
    assert_eq!(read_digest(&ev.2), x.nullifier);
    assert_eq!(
        x.nullifier,
        f.notes[1].nullifier(&read_digest(&view_digest(&mut f.w, "ctx()", None)))
    );
}

fn clone(x: &Withdrawal) -> Withdrawal {
    Withdrawal {
        root: x.root,
        nullifier: x.nullifier,
        ext: x.ext.clone(),
        proof: x.proof.clone(),
    }
}

#[test]
fn relayer_fee_and_old_roots() {
    let mut f = with_deposits(2);
    let chain = f.w.chain_id;
    let pool = addr(POOL);
    // Proved against the tree as it was after the first deposit; more deposits come before it is sent.
    let ext = Ext {
        relayer: addr(RELAYER),
        fee: DENOM / 10,
        ..Ext::to(addr(RECIPIENT), chain)
    };
    let x = prove(&f.notes[0], &f.leaves[..1], 0, chain, &pool, ext);
    for i in 0..3 {
        f.w.call(
            addr(USER),
            pool,
            DENOM,
            &deposit_calldata(&Note::new(50 + i).commitment()),
        )
        .unwrap();
    }
    f.w.call(addr(0x77), pool, 0, &withdraw_calldata(&x))
        .unwrap();
    assert_eq!(f.w.balance(&addr(RECIPIENT)), DENOM - DENOM / 10);
    assert_eq!(f.w.balance(&addr(RELAYER)), DENOM / 10);
}

#[test]
fn withdraw_checks_before_the_proof() {
    let mut f = with_deposits(1);
    let chain = f.w.chain_id;
    let pool = addr(POOL);
    let x = prove(
        &f.notes[0],
        &f.leaves,
        0,
        chain,
        &pool,
        Ext::to(addr(RECIPIENT), chain),
    );
    let with = |e: Ext| {
        withdraw_calldata(&Withdrawal {
            ext: e,
            ..clone(&x)
        })
    };
    assert_eq!(
        err(f
            .w
            .call(addr(USER), pool, 0, &with(Ext::to([0; 20], chain)))),
        "Zero recipient"
    );
    let e = Ext {
        fee: DENOM + 1,
        relayer: addr(RELAYER),
        ..x.ext.clone()
    };
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &with(e))),
        "Fee exceeds denomination"
    );
    let e = Ext {
        fee: 1,
        ..x.ext.clone()
    };
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &with(e))),
        "Fee without relayer"
    );
    let e = Ext {
        dest_chain_id: chain + 1,
        ..x.ext.clone()
    };
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &with(e))),
        "Wrong destination chain"
    );
    let mut z = clone(&x);
    z.root = [3; D];
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &withdraw_calldata(&z))),
        "Unknown root"
    );
    // Non-canonical encodings.
    let mut c = withdraw_calldata(&x);
    c[4 + 32 * 18] = 1; // a high byte of the recipient address
    assert_eq!(err(f.w.call(addr(USER), pool, 0, &c)), "Bad calldata");
    let mut c = withdraw_calldata(&x);
    c[4 + 32 * 23 + 31] = 0x20; // proof offset moved
    assert_eq!(err(f.w.call(addr(USER), pool, 0, &c)), "Bad calldata");
    let mut c = withdraw_calldata(&x);
    c.push(0);
    assert_eq!(err(f.w.call(addr(USER), pool, 0, &c)), "Bad calldata");
    // Value with a withdrawal.
    assert_eq!(
        err(f.w.call(addr(USER), pool, 1, &withdraw_calldata(&x))),
        "Not payable"
    );
    // Still withdrawable after all of that.
    f.w.call(addr(USER), pool, 0, &withdraw_calldata(&x))
        .unwrap();
}

#[test]
fn a_proof_for_one_pool_is_refused_by_another() {
    let mut w = setup();
    deploy_pool(&mut w, POOL_B);
    let note = Note::new(9);
    let c = note.commitment();
    w.call(addr(USER), addr(POOL), DENOM, &deposit_calldata(&c))
        .unwrap();
    w.call(addr(USER), addr(POOL_B), DENOM, &deposit_calldata(&c))
        .unwrap();
    let chain = w.chain_id;
    let x = prove(
        &note,
        &[c],
        0,
        chain,
        &addr(POOL),
        Ext::to(addr(RECIPIENT), chain),
    );
    assert_eq!(
        err(w.call(addr(USER), addr(POOL_B), 0, &withdraw_calldata(&x))),
        "Invalid proof"
    );
    w.call(addr(USER), addr(POOL), 0, &withdraw_calldata(&x))
        .unwrap();
    // Pool B: its own proof, its own nullifier.
    let y = prove(
        &note,
        &[c],
        0,
        chain,
        &addr(POOL_B),
        Ext::to(addr(RECIPIENT), chain),
    );
    assert_ne!(x.nullifier, y.nullifier);
    w.call(addr(USER), addr(POOL_B), 0, &withdraw_calldata(&y))
        .unwrap();
    assert_eq!(w.balance(&addr(RECIPIENT)), 2 * DENOM);
}

#[test]
fn a_recipient_that_refuses_the_coin_reverts_the_whole_withdrawal() {
    let mut f = with_deposits(1);
    let chain = f.w.chain_id;
    f.w.deploy(addr(0x50), Code::Refuser, &[]);
    let x = prove(
        &f.notes[0],
        &f.leaves,
        0,
        chain,
        &addr(POOL),
        Ext::to(addr(0x50), chain),
    );
    assert_eq!(
        err(f.w.call(addr(USER), addr(POOL), 0, &withdraw_calldata(&x))),
        "Native transfer failed"
    );
    assert_eq!(
        view_digest(&mut f.w, "isSpent(uint32[9])", Some(&x.nullifier)),
        word_bool(false)
    );
    assert_eq!(f.w.balance(&addr(POOL)), DENOM);
}

#[test]
fn reentry_is_refused() {
    let mut f = with_deposits(2);
    let chain = f.w.chain_id;
    let pool = addr(POOL);
    // The recipient of note 0 tries to withdraw note 1 while being paid.
    let inner = prove(
        &f.notes[1],
        &f.leaves,
        1,
        chain,
        &pool,
        Ext::to(addr(RECIPIENT), chain),
    );
    f.w.deploy(
        addr(0x51),
        Code::Reenter {
            to: pool,
            data: withdraw_calldata(&inner),
        },
        &[],
    );
    let outer = prove(
        &f.notes[0],
        &f.leaves,
        0,
        chain,
        &pool,
        Ext::to(addr(0x51), chain),
    );
    f.w.call(addr(USER), pool, 0, &withdraw_calldata(&outer))
        .unwrap();
    assert_eq!(err(f.w.s.reentry[0].clone()), "Reentrant call");
    assert_eq!(f.w.balance(&addr(0x51)), DENOM);
    // The inner note is untouched and can be withdrawn normally.
    f.w.call(addr(USER), pool, 0, &withdraw_calldata(&inner))
        .unwrap();
    assert_eq!(f.w.balance(&addr(RECIPIENT)), DENOM);
}

#[test]
fn guardian_pauses_deposits_never_withdrawals() {
    let mut f = with_deposits(1);
    let chain = f.w.chain_id;
    let pool = addr(POOL);
    let mut pause = sel("setDepositsPaused(bool)");
    pause.extend(word_bool(true));
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &pause)),
        "Not the guardian"
    );
    f.w.call(addr(GUARDIAN), pool, 0, &pause).unwrap();
    let c = Note::new(77).commitment();
    assert_eq!(
        err(f.w.call(addr(USER), pool, DENOM, &deposit_calldata(&c))),
        "Deposits paused"
    );
    let x = prove(
        &f.notes[0],
        &f.leaves,
        0,
        chain,
        &pool,
        Ext::to(addr(RECIPIENT), chain),
    );
    f.w.call(addr(USER), pool, 0, &withdraw_calldata(&x))
        .unwrap();
    let mut resume = sel("setDepositsPaused(bool)");
    resume.extend(word_bool(false));
    f.w.call(addr(GUARDIAN), pool, 0, &resume).unwrap();
    f.w.call(addr(USER), pool, DENOM, &deposit_calldata(&c))
        .unwrap();

    // Payout gas: only up, at most 1,000,000.
    let raise = |g: u64| {
        let mut c = sel("raisePayoutGas(uint256)");
        c.extend(word_u64(g));
        c
    };
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &raise(200_000))),
        "Not the guardian"
    );
    assert!(
        err(f.w.call(addr(GUARDIAN), pool, 0, &raise(100_000)))
            .starts_with("Payout gas can only go up")
    );
    assert!(
        err(f.w.call(addr(GUARDIAN), pool, 0, &raise(1_000_001)))
            .starts_with("Payout gas can only go up")
    );
    f.w.call(addr(GUARDIAN), pool, 0, &raise(250_000)).unwrap();
    assert_eq!(
        f.w.call(addr(USER), pool, 0, &sel("payoutGas()")).unwrap(),
        word_u64(250_000)
    );
    assert!(
        err(f.w.call(addr(GUARDIAN), pool, 0, &raise(200_000)))
            .starts_with("Payout gas can only go up")
    );
}

#[test]
fn registry_timelock() {
    let mut f = with_deposits(2);
    let chain = f.w.chain_id;
    let (reg, pool) = (addr(REGISTRY), addr(POOL));
    f.w.deploy(addr(0x60), Code::YesVerifier, &[]);
    let propose = |v: [u8; 20]| {
        let mut c = sel("proposeVerifier(address)");
        c.extend(word_address(&v));
        c
    };
    assert_eq!(
        err(f.w.call(addr(USER), reg, 0, &propose(addr(0x60)))),
        "Not the admin"
    );
    assert_eq!(
        err(f.w.call(addr(ADMIN), reg, 0, &propose(addr(0x61)))),
        "Not a contract"
    );
    assert_eq!(
        err(f.w.call(addr(ADMIN), reg, 0, &propose([0; 20]))),
        "Not a contract"
    );
    assert_eq!(
        err(f.w.call(addr(ADMIN), reg, 0, &propose(addr(VERIFIER)))),
        "Already the verifier"
    );
    assert_eq!(
        err(f.w.call(addr(USER), reg, 0, &sel("executeVerifier()"))),
        "Nothing proposed"
    );

    f.w.call(addr(ADMIN), reg, 0, &propose(addr(0x60))).unwrap();
    let pending =
        f.w.call(addr(USER), reg, 0, &sel("pendingVerifier()"))
            .unwrap();
    assert_eq!(pending[..32], word_address(&addr(0x60)));
    assert_eq!(pending[32..], word_u64(f.w.time + DELAY));
    f.w.time += DELAY - 1;
    assert_eq!(
        err(f.w.call(addr(USER), reg, 0, &sel("executeVerifier()"))),
        "Timelock not over"
    );

    // While the proposal waits, the old verifier still checks every withdrawal.
    let bogus = Withdrawal {
        root: root_of(&f.leaves),
        nullifier: [5; D],
        ext: Ext::to(addr(0x70), chain),
        proof: vec![0; 100],
    };
    assert_eq!(
        err(f.w.call(addr(USER), pool, 0, &withdraw_calldata(&bogus))),
        "Invalid proof"
    );
    let x = prove(
        &f.notes[0],
        &f.leaves,
        0,
        chain,
        &pool,
        Ext::to(addr(RECIPIENT), chain),
    );
    f.w.call(addr(USER), pool, 0, &withdraw_calldata(&x))
        .unwrap();

    // Cancel, propose again, let it expire.
    assert_eq!(
        err(f.w.call(addr(USER), reg, 0, &sel("cancelVerifier()"))),
        "Not the admin"
    );
    f.w.call(addr(ADMIN), reg, 0, &sel("cancelVerifier()"))
        .unwrap();
    assert_eq!(
        err(f.w.call(addr(USER), reg, 0, &sel("executeVerifier()"))),
        "Nothing proposed"
    );
    f.w.call(addr(ADMIN), reg, 0, &propose(addr(0x60))).unwrap();
    f.w.time += DELAY + 14 * 24 * 3600 + 1;
    assert_eq!(
        err(f.w.call(addr(USER), reg, 0, &sel("executeVerifier()"))),
        "Proposal expired"
    );

    // Propose, wait, execute (anyone can). The pool follows the registry at once: this is the power the
    // registry's admin holds, and why the delay leaves time to withdraw.
    f.w.call(addr(ADMIN), reg, 0, &propose(addr(0x60))).unwrap();
    f.w.time += DELAY;
    f.w.call(addr(USER), reg, 0, &sel("executeVerifier()"))
        .unwrap();
    assert_eq!(
        f.w.call(addr(USER), reg, 0, &sel("verifier()")).unwrap(),
        word_address(&addr(0x60))
    );
    f.w.call(addr(USER), pool, 0, &withdraw_calldata(&bogus))
        .unwrap();
    assert_eq!(f.w.balance(&addr(0x70)), DENOM);
}

#[test]
fn registry_with_a_delay_out_of_bounds_never_changes() {
    let mut w = setup();
    for delay in [0, 7 * 24 * 3600 - 1, 14 * 24 * 3600 + 1] {
        w.deploy(
            addr(0x30),
            Code::Registry,
            &[
                (0, word_address(&addr(VERIFIER))),
                (1, word_address(&addr(ADMIN))),
                (2, word_u64(delay)),
            ],
        );
        w.deploy(addr(0x60), Code::YesVerifier, &[]);
        let mut c = sel("proposeVerifier(address)");
        c.extend(word_address(&addr(0x60)));
        assert_eq!(
            err(w.call(addr(ADMIN), addr(0x30), 0, &c)),
            "Delay out of bounds"
        );
    }
}

#[test]
fn no_verifier_means_no_withdrawal() {
    let mut f = with_deposits(1);
    let chain = f.w.chain_id;
    f.w.s.storage.insert((addr(REGISTRY), word_u64(0)), [0; 32]);
    let x = prove(
        &f.notes[0],
        &f.leaves,
        0,
        chain,
        &addr(POOL),
        Ext::to(addr(RECIPIENT), chain),
    );
    assert_eq!(
        err(f.w.call(addr(USER), addr(POOL), 0, &withdraw_calldata(&x))),
        "No verifier"
    );
}
