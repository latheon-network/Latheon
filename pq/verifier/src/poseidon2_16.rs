//! Poseidon2 of width 16 over KoalaBear, as Plonky3's `default_koalabear_poseidon2_16`. Only for the gas probe
//! of `docs/pq-aggregation.md` §6 (the price of verifying Poseidon2 Merkle trees on chain); not used by `verify`.
use crate::field::Fp;
use crate::generated::M4;
#[rustfmt::skip]
mod consts { include!("poseidon2_16_consts.rs"); }
use consts::*;

fn external(s: &mut [Fp; 16]) {
    for b in 0..4 {
        let x: [Fp; 4] = core::array::from_fn(|i| s[4 * b + i]);
        for r in 0..4 {
            s[4 * b + r] = (0..4).fold(Fp::ZERO, |acc, k| acc + x[k] * Fp(M4[r * 4 + k]));
        }
    }
    let sums: [Fp; 4] = core::array::from_fn(|r| (0..4).fold(Fp::ZERO, |acc, b| acc + s[4 * b + r]));
    for i in 0..16 {
        s[i] += sums[i % 4];
    }
}

fn full(s: &mut [Fp; 16], rc: &[u32]) {
    for i in 0..16 {
        let x = s[i] + Fp(rc[i]);
        s[i] = x * x * x;
    }
    external(s);
}

pub fn permute(s: &mut [Fp; 16]) {
    external(s);
    for r in 0..4 {
        full(s, &RC16_INITIAL[16 * r..16 * r + 16]);
    }
    for &c in RC16_PARTIAL.iter() {
        let x = s[0] + Fp(c);
        s[0] = x * x * x;
        let sum = s.iter().fold(Fp::ZERO, |a, v| a + *v);
        for i in 0..16 {
            s[i] = sum + s[i] * Fp(DIAG16[i]);
        }
    }
    for r in 0..4 {
        full(s, &RC16_FINAL[16 * r..16 * r + 16]);
    }
}

/// Plonky3's `TruncatedPermutation<_, 2, 8, 16>`: the first 8 elements of P(left || right).
pub fn compress(l: &[Fp; 8], r: &[Fp; 8]) -> [Fp; 8] {
    let mut s = [Fp::ZERO; 16];
    s[..8].copy_from_slice(l);
    s[8..].copy_from_slice(r);
    permute(&mut s);
    core::array::from_fn(|i| s[i])
}
