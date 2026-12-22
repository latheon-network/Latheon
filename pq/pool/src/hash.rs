//! The pool's hash: H(tag, a, b) = trunc9(P(x) + x), x = a(9) || b(9) || tag || 0(5), with P the Poseidon2
//! permutation of width 24 over KoalaBear (Plonky3's constants, taken from `pq/verifier`'s generated file).
//! The same function as `latheon_pq::air::hash`; `tests/hash.rs` checks that they agree.
//!
//! Digests are nine canonical values below p, as the contracts store and the proofs read them.
use latheon_pq_verifier::field::{Fp, P};
use latheon_pq_verifier::generated::{INTERNAL_DIAG, M4, RC_FINAL, RC_INITIAL, RC_PARTIAL};

pub const D: usize = 9;
const W: usize = 24;
pub const DEPTH: usize = 20;

pub const TAG_NODE: u32 = 4;

pub type Digest = [u32; D];

/// True if every value is below p (a digest the circuits can read).
pub fn canonical(d: &Digest) -> bool {
    d.iter().all(|&x| x < P)
}

// Written with iterators only: no index can fail, so no panic with formatting is linked into the program.
fn external(s: &mut [Fp; W]) {
    let m: [Fp; 16] = M4.map(Fp);
    for block in s.chunks_exact_mut(4) {
        let x = match block {
            [a, b, c, d] => [*a, *b, *c, *d],
            _ => continue,
        };
        for (out, row) in block.iter_mut().zip(m.chunks_exact(4)) {
            let mut acc = Fp::ZERO;
            for (xi, mi) in x.iter().zip(row) {
                acc += *xi * *mi;
            }
            *out = acc;
        }
    }
    let mut sums = [Fp::ZERO; 4];
    for block in s.chunks_exact(4) {
        for (acc, v) in sums.iter_mut().zip(block) {
            *acc += *v;
        }
    }
    for block in s.chunks_exact_mut(4) {
        for (v, acc) in block.iter_mut().zip(&sums) {
            *v += *acc;
        }
    }
}

fn full(s: &mut [Fp; W], rc: &[u32]) {
    for (v, c) in s.iter_mut().zip(rc) {
        let x = *v + Fp(*c);
        *v = x * x * x;
    }
    external(s);
}

fn permute(s: &mut [Fp; W]) {
    external(s);
    for rc in RC_INITIAL.chunks_exact(W) {
        full(s, rc);
    }
    for &c in RC_PARTIAL.iter() {
        let x = s[0] + Fp(c);
        s[0] = x * x * x;
        let mut sum = Fp::ZERO;
        for v in s.iter() {
            sum += *v;
        }
        for (v, d) in s.iter_mut().zip(INTERNAL_DIAG.iter()) {
            *v = sum + *v * Fp(*d);
        }
    }
    for rc in RC_FINAL.chunks_exact(W) {
        full(s, rc);
    }
}

/// H(tag, a, b). The inputs must be canonical (the pool checks every digest it is given).
pub fn hash(tag: u32, a: &Digest, b: &Digest) -> Digest {
    let mut x = [Fp::ZERO; W];
    for (v, y) in x.iter_mut().zip(a.iter().chain(b).chain(&[tag])) {
        *v = Fp::new(*y);
    }
    let mut s = x;
    permute(&mut s);
    let mut out = [0u32; D];
    for ((o, v), y) in out.iter_mut().zip(&s).zip(&x) {
        *o = (*v + *y).canonical();
    }
    out
}

/// Nine limbs of a big-endian 256-bit value, least significant first: limb i = (v >> 30i) mod 2^30 for
/// i < 8, limb 8 = v >> 240. As `latheon_pq::encode::limbs`; every limb is below p, nothing is reduced.
pub fn limbs(v: &[u8; 32]) -> Digest {
    let mut x = [0u64; 4]; // little-endian 64-bit words
    for (k, w) in x.iter_mut().enumerate() {
        let at = 32 - 8 * (k + 1);
        *w = u64::from_be_bytes(crate::abi::take(v, at));
    }
    core::array::from_fn(|i| {
        let (from, len) = if i < 8 { (30 * i, 30) } else { (240, 16) };
        let (w, b) = (from / 64, from % 64);
        let mut r = x[w] >> b;
        if b + len > 64 {
            r |= x.get(w + 1).copied().unwrap_or(0) << (64 - b);
        }
        (r & ((1u64 << len) - 1)) as u32
    })
}

#[rustfmt::skip]
mod zeros { include!("zeros.rs"); }
/// ZEROS[i]: the root of an empty subtree of height i. ZEROS[0] is the empty leaf, ZEROS[DEPTH] the empty
/// tree's root. Written by `tests/hash.rs` from `hash`.
pub use zeros::ZEROS;
