//! Withdrawal circuit: the V8.1 withdrawal rules on Poseidon2 over KoalaBear, five rows per permutation.
//!
//! One 128-row trace holds 23 permutations of width 24:
//!   0      nk         = H(NK,     spendKey, viewKey)
//!   1      nullifier  = H(NULL,   nk, ctx)
//!   2      commitment = H(COMMIT, spendKey, viewKey)
//!   3..22  node       = H(NODE,   left, right)        20 tree levels
//! H(tag, a, b) = trunc9(P(x) + x) with x = a(9) || b(9) || tag || 0(5). The feed-forward makes the
//! compression one-way: a truncated permutation alone can be inverted.
//!
//! Difference from V8.1: Poseidon(TAG_NULL, spendKey, viewKey, ctx) is split into two hashes, because the
//! four inputs do not fit one width-24 permutation. The nullifier still depends on spendKey, viewKey, ctx.
use std::borrow::Cow;

use p3_air::{Air, AirBuilder, BaseAir, WindowAccess};
use p3_field::PrimeCharacteristicRing;
use p3_koala_bear::{
    GenericPoseidon2LinearLayersKoalaBear as Lin, KOALABEAR_POSEIDON2_RC_24_EXTERNAL_FINAL as RC_F,
    KOALABEAR_POSEIDON2_RC_24_EXTERNAL_INITIAL as RC_I, KOALABEAR_POSEIDON2_RC_24_INTERNAL as RC_P, KoalaBear,
};
use p3_matrix::dense::RowMajorMatrix;
use p3_poseidon2::GenericPoseidon2LinearLayers;

pub type F = KoalaBear;
/// Elements per hash. Nine give about 279 bits, so about 139 bits against collisions; eight would give 124.
pub const D: usize = 9;
pub const W: usize = 24;
pub const DEPTH: usize = 20;
pub const ROWS: usize = 128;
pub const ROWS_PER_PERM: usize = 5;
pub const PERMS: usize = 3 + DEPTH;
/// Public values: root, nullifier, ctx, extDataHash.
pub const PUBLIC: usize = 4 * D;

pub const TAG_NK: u32 = 1;
pub const TAG_NULL: u32 = 2;
pub const TAG_COMMIT: u32 = 3;
pub const TAG_NODE: u32 = 4;

// Columns.
pub const S: usize = 0; // state at the start of the row
pub const A: usize = S + W; // state after the first full round, or the 23 partial S-box outputs
pub const C: usize = A + W; // first D input elements, carried for the feed-forward
pub const K: usize = C + D; // spendKey || viewKey, the same in every row
pub const B: usize = K + 2 * D; // path bit
pub const COLS: usize = B + 1;

// Periodic (public, not committed) columns.
const P_FIRST: usize = 0;
const P_FULL: usize = 1;
const P_PART: usize = 2;
const P_LAST: usize = 3;
const P_CARRY: usize = 4;
const P_TAG: usize = 5;
const P_KEYS: usize = 6; // first row of nk and commitment
const P_CTX: usize = 7; // first row of nullifier
const P_NK_OUT: usize = 8;
const P_NULL_OUT: usize = 9;
const P_PATH: usize = 10; // last row of commitment and of nodes 0..18
const P_ROOT: usize = 11;
const P_RA: usize = 12;
const P_RB: usize = P_RA + W;
const PERIODIC: usize = P_RB + W;

pub type Digest = [F; D];

pub fn hash(tag: u32, a: &Digest, b: &Digest) -> Digest {
    let x = input(tag, a, b);
    let mut rows = Vec::new();
    permute_rows(x, &mut rows)
}

fn input(tag: u32, a: &Digest, b: &Digest) -> [F; W] {
    let mut x = [F::ZERO; W];
    x[..D].copy_from_slice(a);
    x[D..2 * D].copy_from_slice(b);
    x[2 * D] = F::from_u32(tag);
    x
}

fn full(s: &mut [F; W], rc: &[F; W]) {
    for i in 0..W {
        s[i] = (s[i] + rc[i]).cube();
    }
    Lin::external_linear_layer(s);
}

/// Runs one permutation, records (state, aux) for its five rows, returns the hash output.
fn permute_rows(x: [F; W], rows: &mut Vec<([F; W], [F; W])>) -> Digest {
    let mut s = x;
    for r in 0..ROWS_PER_PERM {
        let start = s;
        let mut aux = [F::ZERO; W];
        if r == 2 {
            for k in 0..RC_P.len() {
                s[0] = (s[0] + RC_P[k]).cube();
                aux[k] = s[0];
                Lin::internal_linear_layer(&mut s);
            }
        } else {
            if r == 0 {
                Lin::external_linear_layer(&mut s);
            }
            let (ra, rb) = full_constants(r);
            full(&mut s, ra);
            aux = s;
            full(&mut s, rb);
        }
        rows.push((start, aux));
    }
    core::array::from_fn(|i| s[i] + x[i])
}

/// The five trace rows of one tree node, keys and path bit left at zero (used by the tests).
pub fn node_rows(a: &Digest, b: &Digest) -> Vec<Vec<F>> {
    let x = input(TAG_NODE, a, b);
    let mut rows = Vec::new();
    let _ = permute_rows(x, &mut rows);
    rows.iter()
        .map(|(s, aux)| {
            let mut row = vec![F::ZERO; COLS];
            row[S..S + W].copy_from_slice(s);
            row[A..A + W].copy_from_slice(aux);
            row[C..C + D].copy_from_slice(a);
            row
        })
        .collect()
}

fn full_constants(r: usize) -> (&'static [F; W], &'static [F; W]) {
    match r {
        0 => (&RC_I[0], &RC_I[1]),
        1 => (&RC_I[2], &RC_I[3]),
        3 => (&RC_F[0], &RC_F[1]),
        4 => (&RC_F[2], &RC_F[3]),
        _ => unreachable!(),
    }
}

#[derive(Clone, Debug)]
pub struct Witness {
    pub spend: Digest,
    pub view: Digest,
    pub path: [Digest; DEPTH],
    pub index: u32,
    pub ctx: Digest,
    pub ext: Digest,
}

impl Witness {
    pub fn commitment(&self) -> Digest {
        hash(TAG_COMMIT, &self.spend, &self.view)
    }
    pub fn nullifier(&self) -> Digest {
        hash(TAG_NULL, &hash(TAG_NK, &self.spend, &self.view), &self.ctx)
    }
    fn pair(&self, level: usize, cur: &Digest) -> (Digest, Digest) {
        if self.index >> level & 1 == 0 { (*cur, self.path[level]) } else { (self.path[level], *cur) }
    }
    pub fn root(&self) -> Digest {
        (0..DEPTH).fold(self.commitment(), |cur, l| {
            let (a, b) = self.pair(l, &cur);
            hash(TAG_NODE, &a, &b)
        })
    }
    pub fn public(&self) -> Vec<F> {
        [self.root(), self.nullifier(), self.ctx, self.ext].concat()
    }
    pub fn trace(&self) -> RowMajorMatrix<F> {
        let mut out = vec![F::ZERO; ROWS * COLS];
        for row in out.chunks_exact_mut(COLS) {
            row[K..K + D].copy_from_slice(&self.spend);
            row[K + D..K + 2 * D].copy_from_slice(&self.view);
        }
        let mut cur = [F::ZERO; D];
        for p in 0..PERMS {
            let (x, bit) = match p {
                0 => (input(TAG_NK, &self.spend, &self.view), 0),
                1 => (input(TAG_NULL, &cur, &self.ctx), 0),
                2 => (input(TAG_COMMIT, &self.spend, &self.view), 0),
                _ => {
                    let (a, b) = self.pair(p - 3, &cur);
                    (input(TAG_NODE, &a, &b), self.index >> (p - 3) & 1)
                }
            };
            let mut rows = Vec::new();
            cur = permute_rows(x, &mut rows);
            for (r, (s, a)) in rows.iter().enumerate() {
                let row = &mut out[(p * ROWS_PER_PERM + r) * COLS..][..COLS];
                row[S..S + W].copy_from_slice(s);
                row[A..A + W].copy_from_slice(a);
                row[C..C + D].copy_from_slice(&x[..D]);
                row[B] = F::from_u32(bit);
            }
        }
        RowMajorMatrix::new(out, COLS)
    }
}

pub struct WithdrawAir {
    periodic: Vec<Vec<F>>,
}

impl Default for WithdrawAir {
    fn default() -> Self {
        let mut c = vec![vec![F::ZERO; ROWS]; PERIODIC];
        for p in 0..PERMS {
            let r0 = p * ROWS_PER_PERM;
            let last = r0 + ROWS_PER_PERM - 1;
            c[P_FIRST][r0] = F::ONE;
            c[P_FULL][r0 + 1] = F::ONE;
            c[P_FULL][r0 + 3] = F::ONE;
            c[P_PART][r0 + 2] = F::ONE;
            c[P_LAST][last] = F::ONE;
            for r in r0..last {
                c[P_CARRY][r] = F::ONE;
            }
            c[P_TAG][r0] = F::from_u32(match p {
                0 => TAG_NK,
                1 => TAG_NULL,
                2 => TAG_COMMIT,
                _ => TAG_NODE,
            });
            match p {
                0 => (c[P_KEYS][r0], c[P_NK_OUT][last]) = (F::ONE, F::ONE),
                1 => (c[P_CTX][r0], c[P_NULL_OUT][last]) = (F::ONE, F::ONE),
                2 => (c[P_KEYS][r0], c[P_PATH][last]) = (F::ONE, F::ONE),
                _ if p == PERMS - 1 => c[P_ROOT][last] = F::ONE,
                _ => c[P_PATH][last] = F::ONE,
            }
            for r in [0, 1, 3, 4] {
                let (ra, rb) = full_constants(r);
                for i in 0..W {
                    c[P_RA + i][r0 + r] = ra[i];
                    c[P_RB + i][r0 + r] = rb[i];
                }
            }
        }
        Self { periodic: c }
    }
}

impl BaseAir<F> for WithdrawAir {
    fn width(&self) -> usize {
        COLS
    }
    fn num_public_values(&self) -> usize {
        PUBLIC
    }
    fn num_periodic_columns(&self) -> usize {
        PERIODIC
    }
    fn periodic_columns(&self) -> Cow<'_, [Vec<F>]> {
        Cow::Borrowed(&self.periodic)
    }
}

impl<AB: AirBuilder<F = F>> Air<AB> for WithdrawAir {
    fn eval(&self, b: &mut AB) {
        let main = b.main();
        let l: Vec<AB::Expr> = main.current_slice().iter().map(|&v| v.into()).collect();
        let n: Vec<AB::Expr> = main.next_slice().iter().map(|&v| v.into()).collect();
        let p: Vec<AB::Expr> = b.periodic_values().iter().map(|&v| v.into()).collect();
        let pubs: Vec<AB::Expr> = b.public_values().iter().map(|&v| v.into()).collect();

        let round = |state: &[AB::Expr], rc: usize| -> [AB::Expr; W] {
            let mut s: [AB::Expr; W] = core::array::from_fn(|i| (state[i].clone() + p[rc + i].clone()).cube());
            Lin::external_linear_layer(&mut s);
            s
        };

        // Permutation rows.
        let mut mixed: [AB::Expr; W] = core::array::from_fn(|i| l[S + i].clone());
        Lin::external_linear_layer(&mut mixed);
        let first = round(&mixed, P_RA);
        let plain = round(&l[S..S + W], P_RA);
        let second = round(&l[A..A + W], P_RB);
        let inner = p[P_FULL].clone() + p[P_LAST].clone();
        let to_next = p[P_FIRST].clone() + p[P_FULL].clone();
        for i in 0..W {
            b.assert_zero(p[P_FIRST].clone() * (l[A + i].clone() - first[i].clone()));
            b.assert_zero(inner.clone() * (l[A + i].clone() - plain[i].clone()));
            b.assert_zero(to_next.clone() * (n[S + i].clone() - second[i].clone()));
        }
        let mut s: [AB::Expr; W] = core::array::from_fn(|i| l[S + i].clone());
        for k in 0..RC_P.len() {
            let x = s[0].clone() + AB::Expr::from(RC_P[k]);
            b.assert_zero(p[P_PART].clone() * (l[A + k].clone() - x.cube()));
            s[0] = l[A + k].clone();
            Lin::internal_linear_layer(&mut s);
        }
        for i in 0..W {
            b.assert_zero(p[P_PART].clone() * (n[S + i].clone() - s[i].clone()));
        }

        // Feed-forward carry and constant keys.
        for i in 0..D {
            b.assert_zero(p[P_FIRST].clone() * (l[C + i].clone() - l[S + i].clone()));
            b.assert_zero(p[P_CARRY].clone() * (n[C + i].clone() - l[C + i].clone()));
        }
        for i in 0..2 * D {
            b.when_transition().assert_eq(n[K + i].clone(), l[K + i].clone());
            b.assert_zero(p[P_KEYS].clone() * (l[S + i].clone() - l[K + i].clone()));
        }

        // Domain tag and zero padding of every hash input.
        b.assert_zero(p[P_FIRST].clone() * (l[S + 2 * D].clone() - p[P_TAG].clone()));
        for i in 2 * D + 1..W {
            b.assert_zero(p[P_FIRST].clone() * l[S + i].clone());
        }

        // Links between hashes. The path bit is forced to be a bit (the V3-V6 flaw, THREAT-MODEL.md 8.0).
        let bit = n[B].clone();
        b.assert_zero(l[B].clone() * (l[B].clone() - AB::Expr::ONE));
        for i in 0..D {
            let out = second[i].clone() + l[C + i].clone();
            let (left, right) = (n[S + i].clone(), n[S + D + i].clone());
            let child = left.clone() * (AB::Expr::ONE - bit.clone()) + right * bit.clone();
            b.assert_zero(p[P_NK_OUT].clone() * (left - out.clone()));
            b.assert_zero(p[P_PATH].clone() * (child - out.clone()));
            b.assert_zero(p[P_ROOT].clone() * (out.clone() - pubs[i].clone()));
            b.assert_zero(p[P_NULL_OUT].clone() * (out - pubs[D + i].clone()));
            b.assert_zero(p[P_CTX].clone() * (l[S + D + i].clone() - pubs[2 * D + i].clone()));
        }
        // extDataHash (pubs[3D..4D]) has no constraint: the proof is bound to it by the transcript.
    }
}
