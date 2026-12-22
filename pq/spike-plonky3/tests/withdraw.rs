use latheon_pq_spike::air::*;
use latheon_pq_spike::*;
use p3_air::check_all_constraints;
use p3_field::PrimeCharacteristicRing;
use p3_koala_bear::default_koalabear_poseidon2_24;
use p3_matrix::dense::RowMajorMatrix;
use p3_symmetric::Permutation;

const P: Params = DEFAULT;

fn ok(t: &RowMajorMatrix<F>, public: &[F]) -> bool {
    check_all_constraints(&WithdrawAir::default(), t, public, Some(1)).is_ok()
}

#[test]
fn hash_matches_plonky3_poseidon2() {
    let w = sample_witness(1);
    let mut x = [F::ZERO; W];
    x[..D].copy_from_slice(&w.spend);
    x[D..2 * D].copy_from_slice(&w.view);
    x[2 * D] = F::from_u32(TAG_COMMIT);
    let y = default_koalabear_poseidon2_24().permute(x);
    assert_eq!(w.commitment(), core::array::from_fn(|i| y[i] + x[i]));
}

#[test]
fn honest_withdrawals_satisfy_and_verify() {
    for index in [0, 1, (1 << DEPTH) - 1, 0b1010_0110_1100_0011_0101] {
        let w = Witness { index, ..sample_witness(index as u64) };
        assert!(ok(&w.trace(), &w.public()));
        assert!(check(P, &withdraw(P, &w, [7; 32]), &w.public()));
    }
}

/// Every public value is bound to the proof, extDataHash (recipient, relayer, fee) included.
#[test]
fn every_public_value_is_bound() {
    let w = sample_witness(2);
    let proof = withdraw(P, &w, [7; 32]);
    let public = w.public();
    for i in 0..PUBLIC {
        let mut p = public.clone();
        p[i] += F::ONE;
        assert!(!check(P, &proof, &p), "public value {i}");
    }
}

/// Changing any single used cell of an honest trace breaks a constraint.
/// Unused by design: the 24th auxiliary cell of partial rows, and padding rows except the keys and the bit.
#[test]
fn every_used_cell_is_constrained() {
    let w = sample_witness(3);
    let (t, public) = (w.trace(), w.public());
    for row in 0..ROWS {
        for col in 0..COLS {
            let active = row < PERMS * ROWS_PER_PERM;
            let unused = active && row % ROWS_PER_PERM == 2 && col == A + W - 1;
            if unused || (!active && col < K) {
                continue;
            }
            let mut bad = t.clone();
            bad.values[row * COLS + col] += F::TWO;
            assert!(!ok(&bad, &public), "row {row} column {col}");
        }
    }
}

/// The V3-V6 flaw (THREAT-MODEL.md 8.0): a path selector that is not a bit. The first node is forged so that
/// its link equation holds for selector 2 and everything above it is honest: only the bit constraint refuses it.
#[test]
fn non_bit_selector_is_refused() {
    let w = sample_witness(4);
    let (left, c) = (w.path[0], w.commitment());
    // left*(1-2) + right*2 = c
    let right: Digest = core::array::from_fn(|i| (c[i] + left[i]).halve());
    let mut t = w.trace();
    let mut cur = left;
    for l in 0..DEPTH {
        let sibling = if l == 0 { right } else { w.path[l] };
        for (r, mut row) in node_rows(&cur, &sibling).into_iter().enumerate() {
            row[K..K + D].copy_from_slice(&w.spend);
            row[K + D..K + 2 * D].copy_from_slice(&w.view);
            row[B] = if l == 0 { F::TWO } else { F::ZERO };
            t.values[((3 + l) * ROWS_PER_PERM + r) * COLS..][..COLS].copy_from_slice(&row);
        }
        cur = hash(TAG_NODE, &cur, &sibling);
    }
    let public = [cur, w.nullifier(), w.ctx, w.ext].concat();
    let report = check_all_constraints(&WithdrawAir::default(), &t, &public, None);
    // One violation on each of the five rows that carry the selector, and nothing else.
    assert_eq!(report.failures.len(), ROWS_PER_PERM, "{report:?}");
}

/// Two notes that share spendKey but not viewKey have different nullifiers (the V8.1 fix).
#[test]
fn nullifier_depends_on_both_keys_and_ctx() {
    let a = sample_witness(5);
    let o = sample_witness(6);
    let n = a.nullifier();
    assert_ne!(n, Witness { view: o.view, ..a.clone() }.nullifier());
    assert_ne!(n, Witness { spend: o.spend, ..a.clone() }.nullifier());
    assert_ne!(n, Witness { ctx: o.ctx, ..a.clone() }.nullifier());
}

/// Same witness, other randomness: other proof bytes, both valid.
#[test]
fn proofs_are_randomized() {
    let w = sample_witness(7);
    let (a, b) = (withdraw(P, &w, [1; 32]), withdraw(P, &w, [2; 32]));
    assert_ne!(a, b);
    assert!(check(P, &a, &w.public()) && check(P, &b, &w.public()));
}

/// More than 54 queries would open more of a 128-row trace than its masks can hide; the library refuses.
#[test]
#[should_panic(expected = "HidingBudgetExceeded")]
fn too_many_queries_for_the_masks_are_refused() {
    withdraw(Params { queries: 55, ..P }, &sample_witness(8), [7; 32]);
}

#[test]
fn stated_security() {
    assert!(security(P).0 >= 100);
}
