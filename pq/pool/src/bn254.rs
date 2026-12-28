//! The classic half of a hybrid note: arithmetic in the BN254 scalar field and circomlib's Poseidon with two
//! inputs (t = 3), the hash of `contracts/PoseidonT3.sol` and of the V8.1 circuits. Constants come from
//! poseidon-lite (`tools/classic-constants.mjs`); `tests/classic.rs` checks the results against it.
//!
//! Values are four little-endian u64 limbs. `Fr` holds Montgomery form (x * 2^256 mod p). Written without
//! indexing that could fail, so no panic with formatting is linked into a Stylus program.
use crate::classic_constants::{C, INV, M, ONE, P, R2, ROUNDS_F, ROUNDS_P};
use crate::host::Word;

pub const DEPTH: usize = 20;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Fr([u64; 4]);

/// a >= b for little-endian limbs.
fn geq(a: &[u64; 4], b: &[u64; 4]) -> bool {
    for (x, y) in a.iter().rev().zip(b.iter().rev()) {
        if x != y {
            return x > y;
        }
    }
    true
}

/// a - b mod 2^256.
fn sub_raw(a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
    let mut out = [0u64; 4];
    let mut borrow = 0u64;
    for ((o, x), y) in out.iter_mut().zip(a).zip(b) {
        let (d1, b1) = x.overflowing_sub(*y);
        let (d2, b2) = d1.overflowing_sub(borrow);
        *o = d2;
        borrow = (b1 | b2) as u64;
    }
    out
}

impl Fr {
    pub const ZERO: Fr = Fr([0; 4]);

    pub fn add(self, o: Fr) -> Fr {
        let mut out = [0u64; 4];
        let mut carry = 0u64;
        for ((r, x), y) in out.iter_mut().zip(&self.0).zip(&o.0) {
            let s = *x as u128 + *y as u128 + carry as u128;
            *r = s as u64;
            carry = (s >> 64) as u64;
        }
        // Both inputs are below p < 2^254, so the sum fits in 256 bits; one subtraction brings it below p.
        if carry != 0 || geq(&out, &P) {
            out = sub_raw(&out, &P);
        }
        Fr(out)
    }

    /// Montgomery product: a * b / 2^256 mod p (CIOS).
    pub fn mul(self, o: Fr) -> Fr {
        let a = self.0;
        let b = o.0;
        let mut t = [0u64; 6];
        for ai in a {
            // t += ai * b
            let mut carry = 0u128;
            for (tj, bj) in t.iter_mut().zip(b) {
                let s = *tj as u128 + ai as u128 * bj as u128 + carry;
                *tj = s as u64;
                carry = s >> 64;
            }
            let s = t[4] as u128 + carry;
            t[4] = s as u64;
            t[5] = (s >> 64) as u64;
            // t += m * p, then shift down one limb
            let m = t[0].wrapping_mul(INV);
            let mut carry = (t[0] as u128 + m as u128 * P[0] as u128) >> 64;
            for j in 1..4 {
                let s = t[j] as u128 + m as u128 * P[j] as u128 + carry;
                t[j - 1] = s as u64;
                carry = s >> 64;
            }
            let s = t[4] as u128 + carry;
            t[3] = s as u64;
            t[4] = t[5] + (s >> 64) as u64;
            t[5] = 0;
        }
        let mut out = [t[0], t[1], t[2], t[3]];
        if t[4] != 0 || geq(&out, &P) {
            out = sub_raw(&out, &P);
        }
        Fr(out)
    }

    fn pow5(self) -> Fr {
        let x2 = self.mul(self);
        x2.mul(x2).mul(self)
    }

    /// A canonical value (below p) in Montgomery form; None if it is not below p.
    pub fn from_canonical(v: [u64; 4]) -> Option<Fr> {
        if geq(&v, &P) {
            None
        } else {
            Some(Fr(v).mul(Fr(R2)))
        }
    }

    /// Back to the canonical value.
    pub fn to_canonical(self) -> [u64; 4] {
        self.mul(Fr([1, 0, 0, 0])).0
    }
}

/// A big-endian word as little-endian limbs.
pub fn limbs_of(w: &Word) -> [u64; 4] {
    let mut out = [0u64; 4];
    for (o, chunk) in out.iter_mut().zip(w.rchunks_exact(8)) {
        let mut b = [0u8; 8];
        b.copy_from_slice(chunk);
        *o = u64::from_be_bytes(b);
    }
    out
}

pub fn word_of(v: &[u64; 4]) -> Word {
    let mut w = [0u8; 32];
    for (chunk, x) in w.rchunks_exact_mut(8).zip(v) {
        chunk.copy_from_slice(&x.to_be_bytes());
    }
    w
}

/// True if the word is a value below p.
pub fn below_p(w: &Word) -> bool {
    !geq(&limbs_of(w), &P)
}

/// The word's value mod p (as `uint256(x) % P` in Solidity). 2^256 < 6p, so at most five subtractions.
pub fn reduce(w: &Word) -> Word {
    let mut v = limbs_of(w);
    for _ in 0..5 {
        if geq(&v, &P) {
            v = sub_raw(&v, &P);
        }
    }
    word_of(&v)
}

fn mix(s: [Fr; 3]) -> [Fr; 3] {
    let mut out = [Fr::ZERO; 3];
    for (o, row) in out.iter_mut().zip(M) {
        let mut acc = Fr::ZERO;
        for (x, m) in s.iter().zip(row) {
            acc = acc.add(x.mul(Fr(m)));
        }
        *o = acc;
    }
    out
}

/// circomlib's Poseidon([a, b]) for canonical words; None if either is not below p.
pub fn poseidon2(a: &Word, b: &Word) -> Option<Word> {
    let mut s = [
        Fr::ZERO,
        Fr::from_canonical(limbs_of(a))?,
        Fr::from_canonical(limbs_of(b))?,
    ];
    for (r, rc) in C.chunks_exact(3).enumerate().take(ROUNDS_F + ROUNDS_P) {
        let full = !(ROUNDS_F / 2..ROUNDS_F / 2 + ROUNDS_P).contains(&r);
        for (i, (x, c)) in s.iter_mut().zip(rc).enumerate() {
            *x = x.add(Fr(*c));
            if full || i == 0 {
                *x = x.pow5();
            }
        }
        s = mix(s);
    }
    Some(word_of(&s[0].to_canonical()))
}

/// One, in Montgomery form (exported for tests).
pub const MONT_ONE: Fr = Fr(ONE);
