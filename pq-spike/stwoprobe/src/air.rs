//! Verifier-side definitions shared by the prover bench and the Stylus contract (no_std).
use alloc::vec::Vec;
use num_traits::Zero;
use stwo::core::air::Component;
use stwo::core::channel::Blake2sChannel;
use stwo::core::fields::m31::BaseField;
use stwo::core::fields::qm31::SecureField;
use stwo::core::fields::FieldExpOps;
use stwo::core::fri::FriConfig;
use stwo::core::pcs::{CommitmentSchemeVerifier, PcsConfig};
use stwo::core::proof::StarkProof;
use stwo::core::vcs_lifted::blake2_merkle::{Blake2sMerkleChannel, Blake2sMerkleHasher};
use stwo::core::verifier::verify;
use stwo_constraint_framework::{EvalAtRow, FrameworkComponent, FrameworkEval, TraceLocationAllocator};

pub const W: usize = 16;
pub const FULL_HALF: usize = 4;
pub const PARTIAL: usize = 14;
pub const N_PERMS: usize = 22;
pub const LOG_ROWS: u32 = 5;
pub const LOG_EXPAND: u32 = 1; // all constraints have degree 2 (S-box registers committed)
pub const N_SBOX: usize = 2 * FULL_HALF * W + PARTIAL;
pub const N_COLS: usize = W + 2 * FULL_HALF * W + PARTIAL + 2 * N_SBOX;

pub(crate) fn rc(i: usize) -> BaseField {
    BaseField::from((i as u32).wrapping_mul(0x9e37_79b9) % 0x7fff_ffff)
}

pub(crate) fn pow5<F: FieldExpOps>(x: F) -> F {
    let x2 = x.clone() * x.clone();
    x2.clone() * x2 * x
}

/// M4 = circ(2,3,1,1) blocks, then the usual Poseidon2 external mixing.
pub(crate) fn external<F: Clone + core::ops::Add<Output = F> + core::ops::AddAssign + core::ops::Mul<BaseField, Output = F>>(s: &mut [F; W]) {
    for c in 0..W / 4 {
        let [a, b, cc, d] = [s[4 * c].clone(), s[4 * c + 1].clone(), s[4 * c + 2].clone(), s[4 * c + 3].clone()];
        let t0 = a.clone() + b.clone();
        let t1 = cc.clone() + d.clone();
        let t2 = b.clone() * BaseField::from(2) + t1.clone();
        let t3 = d.clone() * BaseField::from(2) + t0.clone();
        let t4 = t1 * BaseField::from(4) + t3.clone();
        let t5 = t0 * BaseField::from(4) + t2.clone();
        let t6 = t3 + t5.clone();
        let t7 = t2 + t4.clone();
        s[4 * c] = t6;
        s[4 * c + 1] = t5;
        s[4 * c + 2] = t7;
        s[4 * c + 3] = t4;
    }
    let sums: [F; 4] = core::array::from_fn(|j| {
        let mut acc = s[j].clone();
        for c in 1..W / 4 {
            acc += s[4 * c + j].clone();
        }
        acc
    });
    for i in 0..W {
        s[i] += sums[i % 4].clone();
    }
}

pub(crate) fn internal<F: Clone + core::ops::Add<Output = F> + core::ops::AddAssign + core::ops::Mul<BaseField, Output = F>>(s: &mut [F; W]) {
    let mut sum = s[0].clone();
    for i in 1..W {
        sum += s[i].clone();
    }
    for i in 0..W {
        s[i] = s[i].clone() * BaseField::from(1u32 << (i % 7 + 1)) + sum.clone();
    }
}

#[derive(Clone)]
pub struct PermEval;

impl FrameworkEval for PermEval {
    fn log_size(&self) -> u32 {
        LOG_ROWS
    }
    fn max_constraint_log_degree_bound(&self) -> u32 {
        LOG_ROWS + LOG_EXPAND
    }
    fn evaluate<E: EvalAtRow>(&self, mut eval: E) -> E {
        // Column order: inputs, 4 full rounds, partial rounds, 4 full rounds, then (x^2, x^4) per S-box.
        let n_state = W + 2 * FULL_HALF * W + PARTIAL;
        let state_cols: Vec<E::F> = (0..n_state).map(|_| eval.next_trace_mask()).collect();
        let regs: Vec<E::F> = (0..2 * N_SBOX).map(|_| eval.next_trace_mask()).collect();
        let mut col = state_cols.into_iter();
        let mut reg = regs.into_iter();
        let mut sbox = |eval: &mut E, x: E::F| -> E::F {
            let x2 = reg.next().unwrap();
            let x4 = reg.next().unwrap();
            eval.add_constraint(x2.clone() - x.clone() * x.clone());
            eval.add_constraint(x4.clone() - x2.clone() * x2);
            x4 * x
        };
        let mut s: [E::F; W] = core::array::from_fn(|_| col.next().unwrap());
        let mut k = 0;
        for half in 0..2 {
            if half == 1 {
                for _ in 0..PARTIAL {
                    let x = s[0].clone() + E::F::from(rc(k));
                    k += 1;
                    let y = sbox(&mut eval, x);
                    let m = col.next().unwrap();
                    eval.add_constraint(y - m.clone());
                    s[0] = m;
                    internal(&mut s);
                }
            }
            for _ in 0..FULL_HALF {
                for i in 0..W {
                    let x = s[i].clone() + E::F::from(rc(k));
                    k += 1;
                    s[i] = sbox(&mut eval, x);
                }
                external(&mut s);
                for i in 0..W {
                    let m = col.next().unwrap();
                    eval.add_constraint(s[i].clone() - m.clone());
                    s[i] = m;
                }
            }
        }
        eval
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub name: &'static str,
    pub log_blowup: u32,
    pub n_queries: usize,
    pub pow_bits: u32,
    pub fold_step: u32,
}

pub const PARAM_SETS: &[Params] = &[
    Params { name: "b1-q80", log_blowup: 1, n_queries: 80, pow_bits: 20, fold_step: 1 },
    Params { name: "b2-q40", log_blowup: 2, n_queries: 40, pow_bits: 20, fold_step: 1 },
    Params { name: "b4-q20", log_blowup: 4, n_queries: 20, pow_bits: 20, fold_step: 1 },
    Params { name: "b4-q20-f3", log_blowup: 4, n_queries: 20, pow_bits: 20, fold_step: 3 },
    Params { name: "b5-q16-f3", log_blowup: 5, n_queries: 16, pow_bits: 20, fold_step: 3 },
];

pub fn pcs_config(p: &Params) -> PcsConfig {
    PcsConfig { pow_bits: p.pow_bits, fri_config: FriConfig::new(0, p.log_blowup, p.n_queries, p.fold_step), lifting_log_size: None }
}

pub fn component() -> FrameworkComponent<PermEval> {
    FrameworkComponent::new(&mut TraceLocationAllocator::default(), PermEval, SecureField::zero())
}

pub fn verify_proof(p: &Params, proof: StarkProof<Blake2sMerkleHasher>) -> bool {
    let component = component();
    let config = pcs_config(p);
    let channel = &mut Blake2sChannel::default();
    config.mix_into(channel);
    let scheme = &mut CommitmentSchemeVerifier::<Blake2sMerkleChannel>::new(config);
    let sizes = component.trace_log_degree_bounds();
    if proof.0.commitments.len() < 2 {
        return false;
    }
    scheme.commit(proof.0.commitments[0], &sizes[0], channel);
    scheme.commit(proof.0.commitments[1], &sizes[1], channel);
    verify(&[&component], channel, scheme, proof).is_ok()
}

#[allow(dead_code)]
fn _unused(_: Vec<u8>) {}
