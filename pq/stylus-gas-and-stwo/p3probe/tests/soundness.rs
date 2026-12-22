use p3probe::*;
use p3_field::PrimeCharacteristicRing;

const P: Params = PARAM_SETS[2];

#[test]
fn honest_proof_verifies() {
    let w = Witness::sample(1);
    let (proof, pv) = prove(&P, &w, 1);
    assert!(verify(&P, &proof, &pv));
}

#[test]
fn trace_matches_native_poseidon2() {
    // The AIR's permutation columns must agree with Plonky3's default Poseidon2-24.
    let w = Witness::sample(2);
    let t = w.trace(32, 0);
    let pv = w.public_values();
    let row = DEPTH; // root row
    let out_col0 = NP - WIDTH; // ending_full_rounds[last].post starts here
    for i in 0..OUT {
        assert_eq!(t.values[row * TOTAL_COLS + out_col0 + i], pv[PV_ROOT + i]);
    }
}

fn tampered(idx: usize) -> bool {
    let w = Witness::sample(3);
    let (proof, mut pv) = prove(&P, &w, 3);
    pv[idx] += Val::ONE;
    verify(&P, &proof, &pv)
}

#[test] fn wrong_root_rejected() { assert!(!tampered(PV_ROOT)); }
#[test] fn wrong_nullifier_rejected() { assert!(!tampered(PV_NULL + 3)); }
#[test] fn wrong_ctx_rejected() { assert!(!tampered(PV_CTX + 6)); }
#[test] fn wrong_ext_data_rejected() { assert!(!tampered(PV_EXT + 7)); }

#[test]
fn nullifier_depends_on_view_key() {
    // V8.1 finding 1: same spendKey, different viewKey -> different nullifier.
    let mut a = Witness::sample(4);
    let pa = a.public_values();
    a.vk[0] += Val::ONE;
    let pb = a.public_values();
    assert_ne!(pa[PV_NULL..PV_NULL + OUT], pb[PV_NULL..PV_NULL + OUT]);
}

#[test]
#[should_panic]
fn forged_witness_cannot_prove() {
    // Claim a root the witness does not hash to. Debug builds check constraints and panic.
    let w = Witness::sample(5);
    let mut pv = w.public_values();
    pv[PV_ROOT] += Val::ONE;
    let cfg = config(&P, 5);
    let n = rows_for(&P);
    let proof = p3_uni_stark::prove(&cfg, &WithdrawAir::new(n), w.trace(n, 4), &pv).unwrap();
    assert!(p3_uni_stark::verify(&cfg, &WithdrawAir::new(n), &proof, &pv).is_ok(), "forged proof verified");
}

#[test]
fn degree_hint_matches_symbolic_analysis() {
    // The on-chain verifier trusts max_constraint_degree() = 3; it must equal the symbolic result.
    use p3_field::coset::TwoAdicMultiplicativeCoset;
    use p3_uni_stark::{AirLayout, get_log_num_quotient_chunks_for_domain};
    let n = rows_for(&P);
    let air = WithdrawAir::new(n);
    let sym = get_log_num_quotient_chunks_for_domain::<Val, _>(
        &air,
        AirLayout::from_air::<Val>(&air),
        TwoAdicMultiplicativeCoset::new(Val::ONE, n.trailing_zeros() as usize).unwrap(),
        1,
    );
    assert_eq!(sym, 2, "symbolic quotient chunks changed; update the degree hint");
}
