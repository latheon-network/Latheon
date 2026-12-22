use latheon_pq_verifier::field::Fp;
use latheon_pq_verifier::poseidon2_16::permute;
use p3_field::{PrimeCharacteristicRing, PrimeField32};
use p3_koala_bear::{KoalaBear, default_koalabear_poseidon2_16};
use p3_symmetric::Permutation;

#[test]
fn matches_plonky3() {
    for seed in 0..5u32 {
        let x: [KoalaBear; 16] = core::array::from_fn(|i| KoalaBear::from_u32(seed * 1000 + i as u32 * 7919));
        let want = default_koalabear_poseidon2_16().permute(x);
        let mut s: [Fp; 16] = core::array::from_fn(|i| Fp::from_canonical(x[i].as_canonical_u32()).unwrap());
        permute(&mut s);
        assert_eq!(s.map(|v| v.canonical()), want.map(|v| v.as_canonical_u32()));
    }
}
