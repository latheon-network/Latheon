use alloc::vec::Vec;
use num_traits::Zero;
use stwo::core::channel::Blake2sChannel;
use stwo::core::fields::m31::BaseField;
use stwo::core::fields::qm31::SecureField;
use stwo::core::poly::circle::CanonicCoset;
use stwo::core::proof::StarkProof;
use stwo::core::vcs_lifted::blake2_merkle::{Blake2sMerkleChannel, Blake2sMerkleHasher};
use stwo::core::ColumnVec;
use stwo::prover::backend::simd::SimdBackend;
use stwo::prover::backend::{Col, Column};
use stwo::prover::poly::circle::{CircleEvaluation, PolyOps};
use stwo::prover::poly::BitReversedOrder;
use stwo::prover::{prove, CommitmentSchemeProver};
use stwo_constraint_framework::{FrameworkComponent, TraceLocationAllocator};

use crate::air::*;

/// Native permutation; returns the values that go in the trace columns for this row.
pub fn perm_row(input: [BaseField; W]) -> Vec<BaseField> {
    let mut row = Vec::with_capacity(N_COLS);
    row.extend_from_slice(&input);
    let mut s = input;
    let mut k = 0;
    let mut regs: Vec<BaseField> = Vec::with_capacity(2 * N_SBOX);
    let mut sb = |x: BaseField, regs: &mut Vec<BaseField>| { let x2 = x * x; let x4 = x2 * x2; regs.push(x2); regs.push(x4); x4 * x };
    for _ in 0..FULL_HALF {
        for i in 0..W {
            s[i] = sb(s[i] + rc(k), &mut regs);
            k += 1;
        }
        external(&mut s);
        row.extend_from_slice(&s);
    }
    for _ in 0..PARTIAL {
        s[0] = sb(s[0] + rc(k), &mut regs);
        k += 1;
        row.push(s[0]);
        internal(&mut s);
    }
    for _ in 0..FULL_HALF {
        for i in 0..W {
            s[i] = sb(s[i] + rc(k), &mut regs);
            k += 1;
        }
        external(&mut s);
        row.extend_from_slice(&s);
    }
    row.extend_from_slice(&regs);
    assert_eq!(row.len(), N_COLS);
    row
}

pub fn gen_trace(seed: u32) -> ColumnVec<CircleEvaluation<SimdBackend, BaseField, BitReversedOrder>> {
    let n = 1usize << LOG_ROWS;
    let mut cols: Vec<Col<SimdBackend, BaseField>> = (0..N_COLS).map(|_| Col::<SimdBackend, BaseField>::zeros(n)).collect();
    for r in 0..n {
        let input: [BaseField; W] = core::array::from_fn(|i| {
            if r < N_PERMS { BaseField::from((seed ^ (r * 131 + i * 7919) as u32) % 0x7fff_ffff) } else { BaseField::zero() }
        });
        for (c, v) in perm_row(input).into_iter().enumerate() {
            cols[c].set(r, v);
        }
    }
    let domain = CanonicCoset::new(LOG_ROWS).circle_domain();
    cols.into_iter().map(|c| CircleEvaluation::new(domain, c)).collect()
}

pub fn prove_once(p: &Params, seed: u32) -> (StarkProof<Blake2sMerkleHasher>, FrameworkComponent<PermEval>) {
    let config = pcs_config(p);
    let twiddles = SimdBackend::precompute_twiddles(
        CanonicCoset::new(LOG_ROWS + LOG_EXPAND + config.fri_config.log_blowup_factor).circle_domain().half_coset,
    );
    let channel = &mut Blake2sChannel::default();
    config.mix_into(channel);
    let mut scheme = CommitmentSchemeProver::<SimdBackend, Blake2sMerkleChannel>::new(config, &twiddles);
    scheme.set_store_polynomials_coefficients();
    let mut tb = scheme.tree_builder();
    tb.extend_evals(vec![]);
    tb.commit(channel);
    let mut tb = scheme.tree_builder();
    tb.extend_evals(gen_trace(seed));
    tb.commit(channel);
    let component = FrameworkComponent::new(&mut TraceLocationAllocator::default(), PermEval, SecureField::zero());
    let proof = prove::<SimdBackend, Blake2sMerkleChannel>(&[&component], channel, scheme).expect("prove");
    (proof, component)
}

pub fn verify_once(p: &Params, proof: StarkProof<Blake2sMerkleHasher>, _c: &FrameworkComponent<PermEval>) -> bool {
    verify_proof(p, proof)
}

pub fn proof_bytes(proof: &StarkProof<Blake2sMerkleHasher>) -> Vec<u8> {
    postcard::to_allocvec(proof).expect("serialize")
}

pub fn save_proof(p: &Params, seed: u32, dir: &str) -> usize {
    let (proof, _) = prove_once(p, seed);
    let b = proof_bytes(&proof);
    std::fs::write(format!("{dir}/stwo-proof-{}.bin", p.name), &b).unwrap();
    b.len()
}
