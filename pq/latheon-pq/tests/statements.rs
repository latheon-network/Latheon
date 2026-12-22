use latheon_pq::witness::{disclosure_tag, nullifier, root};
use latheon_pq::*;
use p3_air::check_all_constraints;
use p3_field::PrimeCharacteristicRing;
use p3_koala_bear::default_koalabear_poseidon2_24;
use p3_matrix::dense::RowMajorMatrix;
use p3_symmetric::Permutation;

const P: Params = DEFAULT;

fn ok(s: Statement, t: &RowMajorMatrix<F>, public: &[F]) -> bool {
    check_all_constraints(&LatheonAir::new(s), t, public, Some(1)).is_ok()
}

#[test]
fn hash_matches_plonky3_poseidon2() {
    let (a, b): (Digest, Digest) = (core::array::from_fn(|i| F::from_u32(i as u32 + 7)), [F::NEG_ONE; D]);
    for tag in [TAG_NK, TAG_NULL, TAG_COMMIT, TAG_NODE, TAG_DISC] {
        let x = input(tag, &a, &b);
        let y = default_koalabear_poseidon2_24().permute(x);
        assert_eq!(hash(tag, &a, &b), core::array::from_fn(|i| y[i] + x[i]));
    }
}

#[test]
fn honest_proofs_satisfy_and_verify() {
    for s in STATEMENTS {
        for seed in 0..3 {
            let w = sample::of(s, seed);
            let public = w.public();
            assert_eq!(public.len(), s.public_len());
            assert!(ok(s, &w.trace(), &public), "{s:?}");
            assert!(verify_bytes(s, P, &prove_bytes(P, &w, [7; 32]), &public), "{s:?}");
        }
    }
    for index in [0, 1, (1 << DEPTH) - 1, 0b1010_0110_1100_0011_0101] {
        let Witness::Withdraw { spend, view, path, ctx, ext, .. } = sample::withdraw(index as u64) else { panic!() };
        let w = Witness::Withdraw { spend, view, path, index, ctx, ext };
        assert!(ok(Statement::Withdraw, &w.trace(), &w.public()));
    }
}

/// The public values are what the V8.1 circuits state, computed outside the AIR.
#[test]
fn public_values_mean_what_v81_says() {
    let Witness::Withdraw { spend, view, path, index, ctx, ext } = sample::withdraw(1) else { panic!() };
    let c = hash(TAG_COMMIT, &spend, &view);
    let w = sample::withdraw(1);
    assert_eq!(w.public_digests(), vec![root(&c, &path, index), nullifier(&spend, &view, &ctx), ctx, ext]);

    let nonce = [F::from_u32(99); D];
    let d = Witness::Disclose { spend, view, nonce };
    assert_eq!(d.public_digests(), vec![c, disclosure_tag(&view, &nonce), nonce]);

    let r = Witness::Receipt { spend, view, ctx, nonce };
    let n = nullifier(&spend, &view, &ctx);
    assert_eq!(r.public_digests(), vec![c, n, ctx, nonce, disclosure_tag(&view, &nonce)]);
    // The receipt names the same nullifier as the withdrawal of that note in that pool.
    assert_eq!(r.public_digests()[1], w.public_digests()[1]);
}

#[test]
fn every_public_value_is_bound() {
    for s in STATEMENTS {
        let w = sample::of(s, 2);
        let proof = prove_bytes(P, &w, [7; 32]);
        let public = w.public();
        for i in 0..public.len() {
            let mut p = public.clone();
            p[i] += F::ONE;
            assert!(!verify_bytes(s, P, &proof, &p), "{s:?} public value {i}");
        }
    }
}

/// A proof of one statement is never accepted as another, whatever public values are offered.
#[test]
fn statements_do_not_cross() {
    let wd = sample::of(Statement::Disclose, 3);
    let wr = sample::of(Statement::Receipt, 3);
    let (pd, pr) = (prove_bytes(P, &wd, [7; 32]), prove_bytes(P, &wr, [7; 32]));
    for s in STATEMENTS {
        let pad = |v: Vec<F>| { let mut v = v; v.resize(s.public_len(), F::ZERO); v };
        if s != Statement::Disclose {
            assert!(!verify_bytes(s, P, &pd, &pad(wd.public())), "disclosure as {s:?}");
        }
        if s != Statement::Receipt {
            assert!(!verify_bytes(s, P, &pr, &pad(wr.public())[..s.public_len()]), "receipt as {s:?}");
        }
    }
}

/// Changing any single used cell of an honest trace breaks a constraint.
/// Unused by design: the 24th auxiliary cell of partial rows, and rows after the program except keys and bit.
#[test]
fn every_used_cell_is_constrained() {
    for s in STATEMENTS {
        let w = sample::of(s, 3);
        let (t, public) = (w.trace(), w.public());
        let used = s.program().len() * ROWS_PER_PERM;
        for row in 0..ROWS {
            for col in 0..COLS {
                let active = row < used;
                let unused = active && row % ROWS_PER_PERM == 2 && col == A + W - 1;
                if unused || (!active && col < K) {
                    continue;
                }
                let mut bad = t.clone();
                bad.values[row * COLS + col] += F::TWO;
                assert!(!ok(s, &bad, &public), "{s:?} row {row} column {col}");
            }
        }
    }
}

/// The V3-V6 flaw (THREAT-MODEL.md 8.0): a path selector that is not a bit. The first node is forged so that
/// its link equation holds for selector 2 and everything above it is honest: only the bit constraint refuses it.
#[test]
fn non_bit_selector_is_refused() {
    let Witness::Withdraw { spend, view, path, ctx, ext, .. } = sample::withdraw(4) else { panic!() };
    let w = Witness::Withdraw { spend, view, path, index: 0, ctx, ext };
    let (left, c) = (path[0], w.commitment());
    // left*(1-2) + right*2 = c
    let right: Digest = core::array::from_fn(|i| (c[i] + left[i]).halve());
    let mut t = w.trace();
    let mut cur = left;
    for l in 0..DEPTH {
        let sibling = if l == 0 { right } else { path[l] };
        let x = input(TAG_NODE, &cur, &sibling);
        let mut rows = Vec::new();
        let out = permute_rows(x, &mut rows);
        for (r, (st, aux)) in rows.iter().enumerate() {
            let row = &mut t.values[((3 + l) * ROWS_PER_PERM + r) * COLS..][..COLS];
            row[S..S + W].copy_from_slice(st);
            row[A..A + W].copy_from_slice(aux);
            row[C..C + D].copy_from_slice(&x[..D]);
            row[B] = if l == 0 { F::TWO } else { F::ZERO };
        }
        cur = out;
    }
    let public = [cur, nullifier(&spend, &view, &ctx), ctx, ext].concat();
    let report = check_all_constraints(&LatheonAir::new(Statement::Withdraw), &t, &public, None);
    // One violation on each of the five rows that carry the selector, and nothing else.
    assert_eq!(report.failures.len(), ROWS_PER_PERM, "{report:?}");
}

/// Two notes that share spendKey but not viewKey have different nullifiers (the V8.1 fix).
#[test]
fn nullifier_depends_on_both_keys_and_ctx() {
    let Witness::Receipt { spend, view, ctx, .. } = sample::receipt(5) else { panic!() };
    let Witness::Receipt { spend: s2, view: v2, ctx: c2, .. } = sample::receipt(6) else { panic!() };
    let n = nullifier(&spend, &view, &ctx);
    assert_ne!(n, nullifier(&spend, &v2, &ctx));
    assert_ne!(n, nullifier(&s2, &view, &ctx));
    assert_ne!(n, nullifier(&spend, &view, &c2));
}

/// A disclosure for one auditor's code does not verify for another code.
#[test]
fn disclosure_is_bound_to_the_auditor_code() {
    let w = sample::disclose(9);
    let proof = prove_bytes(P, &w, [3; 32]);
    let mut d = w.public_digests();
    d[2] = [F::from_u32(5); D];
    assert!(!verify_bytes(Statement::Disclose, P, &proof, &d.concat()));
}

#[test]
fn proofs_are_randomized() {
    let w = sample::withdraw(7);
    let (a, b) = (prove_bytes(P, &w, [1; 32]), prove_bytes(P, &w, [2; 32]));
    assert_ne!(a, b);
    assert!(verify_bytes(Statement::Withdraw, P, &a, &w.public()) && verify_bytes(Statement::Withdraw, P, &b, &w.public()));
}

#[test]
#[should_panic(expected = "HidingBudgetExceeded")]
fn too_many_queries_for_the_masks_are_refused() {
    prove_bytes(Params { queries: 55, ..P }, &sample::disclose(8), [7; 32]);
}

#[test]
fn stated_security() {
    for s in STATEMENTS {
        assert!(security(s, P).0 >= 100, "{s:?}");
    }
}
