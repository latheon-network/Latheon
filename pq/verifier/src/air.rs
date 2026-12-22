//! The three Latheon statements, evaluated at the out-of-domain point. This file mirrors
//! `pq/latheon-pq/src/air.rs` constraint by constraint, in the same order: Plonky3 folds the constraints as
//! acc = acc * alpha + c, so the order is part of the protocol.
use crate::field::{Ext, Fp};
use crate::generated::*;
use alloc::vec::Vec;

pub const D: usize = 9;
pub const W: usize = 24;
pub const ROWS: usize = 128;
pub const ROWS_PER_PERM: usize = 5;
pub const DEPTH: usize = 20;
pub const MAX_PUB: usize = 5;

const S: usize = 0;
const A: usize = S + W;
const C: usize = A + W;
const K: usize = C + D;
const B: usize = K + 2 * D;

const P_FIRST: usize = 0;
const P_FULL: usize = 1;
const P_PART: usize = 2;
const P_LAST: usize = 3;
const P_CARRY: usize = 4;
const P_TAG: usize = 5;
const P_A_SPEND: usize = 6;
const P_A_VIEW: usize = 7;
const P_B_VIEW: usize = 8;
const P_NEXT: usize = 9;
const P_PATH: usize = 10;
const P_IN: usize = 11;
const P_OUT: usize = P_IN + MAX_PUB;
const P_RA: usize = P_OUT + MAX_PUB;
const P_RB: usize = P_RA + W;
pub const PERIODIC: usize = P_RB + W;

#[derive(Clone, Copy)]
enum InA {
    Spend,
    View,
    None, // the previous output or a tree node: bound by the previous hash's output link
}
#[derive(Clone, Copy)]
enum InB {
    View,
    Public(usize),
    None,
}
#[derive(Clone, Copy)]
enum Out {
    Next,
    Path,
    Public(usize),
}
#[derive(Clone, Copy)]
struct Hash(u32, InA, InB, Out);

const NK: Hash = Hash(1, InA::Spend, InB::View, Out::Next);
const NULL: Hash = Hash(2, InA::None, InB::Public(2), Out::Public(1));
const NODE: Hash = Hash(4, InA::None, InB::None, Out::Path);

/// Statement ids: 1 withdrawal, 2 disclosure, 3 receipt.
pub struct Statement {
    pub id: u8,
    pub label: &'static [u8],
    pub digests: usize,
    pub seed: &'static [u32],
    program: Vec<Hash>,
}

impl Statement {
    pub fn get(id: u8) -> Option<Statement> {
        let (label, digests, seed, program): (&[u8], usize, &[u32], Vec<Hash>) = match id {
            1 => {
                let mut p = alloc::vec![NK, NULL, Hash(3, InA::Spend, InB::View, Out::Path)];
                p.extend(core::iter::repeat_n(NODE, DEPTH - 1));
                p.push(Hash(4, InA::None, InB::None, Out::Public(0)));
                (b"latheon.pq.v1.withdraw", 4, &STARK_SEED_WITHDRAW, p)
            }
            2 => (
                b"latheon.pq.v1.disclose",
                3,
                &STARK_SEED_DISCLOSE,
                alloc::vec![
                    Hash(3, InA::Spend, InB::View, Out::Public(0)),
                    Hash(5, InA::View, InB::Public(2), Out::Public(1)),
                ],
            ),
            3 => (
                b"latheon.pq.v1.receipt",
                5,
                &STARK_SEED_RECEIPT,
                alloc::vec![
                    NK,
                    NULL,
                    Hash(3, InA::Spend, InB::View, Out::Public(0)),
                    Hash(5, InA::View, InB::Public(3), Out::Public(4)),
                ],
            ),
            _ => return None,
        };
        Some(Statement { id, label, digests, seed, program })
    }

    pub fn public_len(&self) -> usize {
        self.digests * D
    }

    /// The periodic columns at a point, from the Lagrange basis `lag` of the 128-row domain at that point.
    pub fn periodic_at(&self, lag: &[Ext]) -> Vec<Ext> {
        let mut c = alloc::vec![Ext::ZERO; PERIODIC];
        // Sum of the basis over row r of every hash, for the round constants.
        let mut by_row = [Ext::ZERO; ROWS_PER_PERM];
        for (p, h) in self.program.iter().enumerate() {
            let r0 = p * ROWS_PER_PERM;
            let l = &lag[r0..r0 + ROWS_PER_PERM];
            c[P_FIRST] += l[0];
            c[P_FULL] += l[1] + l[3];
            c[P_PART] += l[2];
            c[P_LAST] += l[4];
            c[P_CARRY] += l[0] + l[1] + l[2] + l[3];
            c[P_TAG] += l[0] * Fp::new(h.0);
            match h.1 {
                InA::Spend => c[P_A_SPEND] += l[0],
                InA::View => c[P_A_VIEW] += l[0],
                InA::None => {}
            }
            match h.2 {
                InB::View => c[P_B_VIEW] += l[0],
                InB::Public(j) => c[P_IN + j] += l[0],
                InB::None => {}
            }
            match h.3 {
                Out::Next => c[P_NEXT] += l[4],
                Out::Path => c[P_PATH] += l[4],
                Out::Public(j) => c[P_OUT + j] += l[4],
            }
            for r in 0..ROWS_PER_PERM {
                by_row[r] += l[r];
            }
        }
        // Row r of a hash: (first, second) full-round constants. Row 2 (partial rounds) has none.
        let consts: [(&[u32], &[u32]); 4] = [
            (&RC_INITIAL[0..24], &RC_INITIAL[24..48]),
            (&RC_INITIAL[48..72], &RC_INITIAL[72..96]),
            (&RC_FINAL[0..24], &RC_FINAL[24..48]),
            (&RC_FINAL[48..72], &RC_FINAL[72..96]),
        ];
        for (k, r) in [0usize, 1, 3, 4].into_iter().enumerate() {
            let (ra, rb) = consts[k];
            for i in 0..W {
                c[P_RA + i] += by_row[r] * Fp(ra[i]);
                c[P_RB + i] += by_row[r] * Fp(rb[i]);
            }
        }
        c
    }

    /// Folds every constraint at the point: acc = acc * alpha + c, in the AIR's order.
    pub fn fold(&self, l: &[Ext], n: &[Ext], p: &[Ext], pubs: &[Fp], is_transition: Ext, alpha: Ext) -> Ext {
        let mut acc = Ext::ZERO;
        let mut c = |x: Ext| acc = acc * alpha + x;

        let mixed = external(core::array::from_fn(|i| l[S + i]));
        let first = round(&mixed, &p[P_RA..]);
        let plain = round(&l[S..S + W], &p[P_RA..]);
        let second = round(&l[A..A + W], &p[P_RB..]);
        let inner = p[P_FULL] + p[P_LAST];
        let to_next = p[P_FIRST] + p[P_FULL];
        for i in 0..W {
            c(p[P_FIRST] * (l[A + i] - first[i]));
            c(inner * (l[A + i] - plain[i]));
            c(to_next * (n[S + i] - second[i]));
        }
        let mut s: [Ext; W] = core::array::from_fn(|i| l[S + i]);
        for k in 0..RC_PARTIAL.len() {
            let x = s[0] + Ext::from_base(Fp(RC_PARTIAL[k]));
            c(p[P_PART] * (l[A + k] - x.cube()));
            s[0] = l[A + k];
            internal(&mut s);
        }
        for i in 0..W {
            c(p[P_PART] * (n[S + i] - s[i]));
        }
        for i in 0..D {
            c(p[P_FIRST] * (l[C + i] - l[S + i]));
            c(p[P_CARRY] * (n[C + i] - l[C + i]));
        }
        for i in 0..2 * D {
            c(is_transition * (n[K + i] - l[K + i]));
        }
        c(p[P_FIRST] * (l[S + 2 * D] - p[P_TAG]));
        for i in 2 * D + 1..W {
            c(p[P_FIRST] * l[S + i]);
        }
        let bit = n[B];
        c(l[B] * (l[B] - Ext::ONE));
        for i in 0..D {
            let (a, bb) = (l[S + i], l[S + D + i]);
            let (spend, view) = (l[K + i], l[K + D + i]);
            c(p[P_A_SPEND] * (a - spend) + p[P_A_VIEW] * (a - view));
            let mut in_b = p[P_B_VIEW] * (bb - view);
            for j in 0..self.digests {
                in_b += p[P_IN + j] * (bb - Ext::from_base(pubs[j * D + i]));
            }
            c(in_b);
            let out = second[i] + l[C + i];
            let (left, right) = (n[S + i], n[S + D + i]);
            let child = left * (Ext::ONE - bit) + right * bit;
            let mut link = p[P_NEXT] * (left - out) + p[P_PATH] * (child - out);
            for j in 0..self.digests {
                link += p[P_OUT + j] * (out - Ext::from_base(pubs[j * D + i]));
            }
            c(link);
        }
        acc
    }
}

fn round(state: &[Ext], rc: &[Ext]) -> [Ext; W] {
    external(core::array::from_fn(|i| (state[i] + rc[i]).cube()))
}

/// Poseidon2's external layer for width 24: M4 on each block of four, then the sum of the blocks added to each.
fn external(mut s: [Ext; W]) -> [Ext; W] {
    for b in 0..W / 4 {
        let x: [Ext; 4] = core::array::from_fn(|i| s[4 * b + i]);
        for r in 0..4 {
            let mut y = Ext::ZERO;
            for k in 0..4 {
                y += x[k] * Fp(M4[r * 4 + k]);
            }
            s[4 * b + r] = y;
        }
    }
    let sums: [Ext; 4] = core::array::from_fn(|r| (0..W / 4).fold(Ext::ZERO, |acc, b| acc + s[4 * b + r]));
    for i in 0..W {
        s[i] += sums[i % 4];
    }
    s
}

/// Poseidon2's internal layer: the sum of the state plus diag(d) times the state.
fn internal(s: &mut [Ext; W]) {
    let sum = s.iter().fold(Ext::ZERO, |a, x| a + *x);
    for i in 0..W {
        s[i] = sum + s[i] * Fp(INTERNAL_DIAG[i]);
    }
}
