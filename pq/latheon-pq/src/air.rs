//! One AIR, three programs: the V8.1 withdrawal, disclosure and receipt on Poseidon2 over KoalaBear.
//!
//! Every statement uses the same 128-row trace of 76 columns and the same constraints. A statement is a list
//! of hashes ("program"); public periodic columns say, row by row, which constraints apply and which public
//! digest a hash reads or writes. Five rows per Poseidon2 permutation, as in stage 0 (`pq/spike-plonky3`).
//!
//! H(tag, a, b) = trunc9(P(x) + x) with x = a(9) || b(9) || tag || 0(5).
use std::borrow::Cow;

use p3_air::{Air, AirBuilder, BaseAir, WindowAccess};
use p3_field::PrimeCharacteristicRing;
use p3_koala_bear::{
    GenericPoseidon2LinearLayersKoalaBear as Lin, KOALABEAR_POSEIDON2_RC_24_EXTERNAL_FINAL as RC_F,
    KOALABEAR_POSEIDON2_RC_24_EXTERNAL_INITIAL as RC_I, KOALABEAR_POSEIDON2_RC_24_INTERNAL as RC_P, KoalaBear,
};
use p3_poseidon2::GenericPoseidon2LinearLayers;

pub type F = KoalaBear;
/// Elements per digest: about 279 bits, about 139 bits against collisions.
pub const D: usize = 9;
pub const W: usize = 24;
pub const DEPTH: usize = 20;
pub const ROWS: usize = 128;
pub const ROWS_PER_PERM: usize = 5;
/// Most public digests of any statement (the receipt has five).
pub const MAX_PUB: usize = 5;

pub const TAG_NK: u32 = 1;
pub const TAG_NULL: u32 = 2;
pub const TAG_COMMIT: u32 = 3;
pub const TAG_NODE: u32 = 4;
pub const TAG_DISC: u32 = 5;

// Committed columns.
pub const S: usize = 0; // state at the start of the row
pub const A: usize = S + W; // state after the first full round, or the 23 partial S-box outputs
pub const C: usize = A + W; // first D input elements, carried for the feed-forward
pub const K: usize = C + D; // spendKey || viewKey, the same in every row
pub const B: usize = K + 2 * D; // path bit
pub const COLS: usize = B + 1;

// Periodic (public, not committed) columns.
pub const P_FIRST: usize = 0; // first row of a permutation
pub const P_FULL: usize = 1; // rows 1 and 3: two full rounds, starting from S
pub const P_PART: usize = 2; // row 2: 23 partial rounds
pub const P_LAST: usize = 3; // row 4: two full rounds, then the output
pub const P_CARRY: usize = 4; // rows 0..3: carry the feed-forward columns to the next row
pub const P_TAG: usize = 5; // the domain tag, on the first row
pub const P_A_SPEND: usize = 6; // first row: a = spendKey
pub const P_A_VIEW: usize = 7; // first row: a = viewKey
pub const P_B_VIEW: usize = 8; // first row: b = viewKey
pub const P_NEXT: usize = 9; // last row: output = a of the next permutation
pub const P_PATH: usize = 10; // last row: output = the child (a or b by the next row's bit) of the next node
pub const P_IN: usize = 11; // MAX_PUB columns; first row: b = public digest j
pub const P_OUT: usize = P_IN + MAX_PUB; // MAX_PUB columns; last row: output = public digest j
pub const P_RA: usize = P_OUT + MAX_PUB; // W columns: constants of the first full round of the row
pub const P_RB: usize = P_RA + W; // W columns: constants of the second full round of the row
pub const PERIODIC: usize = P_RB + W;

pub type Digest = [F; D];

/// Where the left half of a hash input comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InA {
    Spend,
    View,
    /// The output of the previous hash.
    Prev,
    /// A tree node: the current value or the sibling, by the path bit.
    Path,
}

/// Where the right half of a hash input comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InB {
    View,
    Public(usize),
    Path,
}

/// Where the output of a hash goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Out {
    /// The left input of the next hash.
    Next,
    /// The next tree node.
    Path,
    Public(usize),
}

#[derive(Clone, Copy, Debug)]
pub struct Hash {
    pub tag: u32,
    pub a: InA,
    pub b: InB,
    pub out: Out,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Statement {
    /// `withdraw_v7`. Public: root, nullifier, ctx, extDataHash.
    Withdraw,
    /// `disclose_v2`. Public: commitment, disclosureTag, auditorNonce.
    Disclose,
    /// `disclose_link_v2`. Public: commitment, nullifier, ctx, auditorNonce, disclosureTag.
    Receipt,
}

pub const STATEMENTS: [Statement; 3] = [Statement::Withdraw, Statement::Disclose, Statement::Receipt];

impl Statement {
    /// Number of public digests.
    pub fn digests(self) -> usize {
        match self {
            Statement::Withdraw => 4,
            Statement::Disclose => 3,
            Statement::Receipt => 5,
        }
    }
    pub fn public_len(self) -> usize {
        self.digests() * D
    }
    /// Transcript label: a proof of one statement is never read as another.
    pub fn label(self) -> &'static [u8] {
        match self {
            Statement::Withdraw => b"latheon.pq.v1.withdraw",
            Statement::Disclose => b"latheon.pq.v1.disclose",
            Statement::Receipt => b"latheon.pq.v1.receipt",
        }
    }
    pub fn id(self) -> u8 {
        match self {
            Statement::Withdraw => 1,
            Statement::Disclose => 2,
            Statement::Receipt => 3,
        }
    }
    pub fn from_id(id: u8) -> Option<Self> {
        STATEMENTS.into_iter().find(|s| s.id() == id)
    }

    /// The hashes of the statement, in trace order.
    pub fn program(self) -> Vec<Hash> {
        use {InA as Ia, InB as Ib};
        let h = |tag, a, b, out| Hash { tag, a, b, out };
        match self {
            Statement::Withdraw => {
                let mut p = vec![
                    h(TAG_NK, Ia::Spend, Ib::View, Out::Next),
                    h(TAG_NULL, Ia::Prev, Ib::Public(2), Out::Public(1)),
                    h(TAG_COMMIT, Ia::Spend, Ib::View, Out::Path),
                ];
                for level in 0..DEPTH {
                    let out = if level + 1 == DEPTH { Out::Public(0) } else { Out::Path };
                    p.push(h(TAG_NODE, Ia::Path, Ib::Path, out));
                }
                p
            }
            Statement::Disclose => vec![
                h(TAG_COMMIT, Ia::Spend, Ib::View, Out::Public(0)),
                h(TAG_DISC, Ia::View, Ib::Public(2), Out::Public(1)),
            ],
            Statement::Receipt => vec![
                h(TAG_NK, Ia::Spend, Ib::View, Out::Next),
                h(TAG_NULL, Ia::Prev, Ib::Public(2), Out::Public(1)),
                h(TAG_COMMIT, Ia::Spend, Ib::View, Out::Public(0)),
                h(TAG_DISC, Ia::View, Ib::Public(3), Out::Public(4)),
            ],
        }
    }

    /// The public columns of the statement: PERIODIC columns of ROWS values.
    pub fn periodic(self) -> Vec<Vec<F>> {
        let program = self.program();
        assert!(program.len() * ROWS_PER_PERM <= ROWS);
        let mut c = vec![vec![F::ZERO; ROWS]; PERIODIC];
        for (p, h) in program.iter().enumerate() {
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
            c[P_TAG][r0] = F::from_u32(h.tag);
            match h.a {
                InA::Spend => c[P_A_SPEND][r0] = F::ONE,
                InA::View => c[P_A_VIEW][r0] = F::ONE,
                InA::Prev | InA::Path => {}
            }
            match h.b {
                InB::View => c[P_B_VIEW][r0] = F::ONE,
                InB::Public(j) => c[P_IN + j][r0] = F::ONE,
                InB::Path => {}
            }
            match h.out {
                Out::Next => c[P_NEXT][last] = F::ONE,
                Out::Path => c[P_PATH][last] = F::ONE,
                Out::Public(j) => c[P_OUT + j][last] = F::ONE,
            }
            for r in [0, 1, 3, 4] {
                let (ra, rb) = full_constants(r);
                for i in 0..W {
                    c[P_RA + i][r0 + r] = ra[i];
                    c[P_RB + i][r0 + r] = rb[i];
                }
            }
        }
        c
    }
}

pub fn hash(tag: u32, a: &Digest, b: &Digest) -> Digest {
    permute_rows(input(tag, a, b), &mut Vec::new())
}

pub fn input(tag: u32, a: &Digest, b: &Digest) -> [F; W] {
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
pub fn permute_rows(x: [F; W], rows: &mut Vec<([F; W], [F; W])>) -> Digest {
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

pub fn full_constants(r: usize) -> (&'static [F; W], &'static [F; W]) {
    match r {
        0 => (&RC_I[0], &RC_I[1]),
        1 => (&RC_I[2], &RC_I[3]),
        3 => (&RC_F[0], &RC_F[1]),
        4 => (&RC_F[2], &RC_F[3]),
        _ => unreachable!(),
    }
}

pub struct LatheonAir {
    pub statement: Statement,
    periodic: Vec<Vec<F>>,
}

impl LatheonAir {
    pub fn new(statement: Statement) -> Self {
        Self { statement, periodic: statement.periodic() }
    }
}

impl BaseAir<F> for LatheonAir {
    fn width(&self) -> usize {
        COLS
    }
    fn num_public_values(&self) -> usize {
        self.statement.public_len()
    }
    fn num_periodic_columns(&self) -> usize {
        PERIODIC
    }
    fn periodic_columns(&self) -> Cow<'_, [Vec<F>]> {
        Cow::Borrowed(&self.periodic)
    }
}

impl<AB: AirBuilder<F = F>> Air<AB> for LatheonAir {
    fn eval(&self, b: &mut AB) {
        let main = b.main();
        let l: Vec<AB::Expr> = main.current_slice().iter().map(|&v| v.into()).collect();
        let n: Vec<AB::Expr> = main.next_slice().iter().map(|&v| v.into()).collect();
        let p: Vec<AB::Expr> = b.periodic_values().iter().map(|&v| v.into()).collect();
        let pubs: Vec<AB::Expr> = b.public_values().iter().map(|&v| v.into()).collect();
        let digests = self.statement.digests();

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
        }

        // Domain tag and zero padding of every hash input.
        b.assert_zero(p[P_FIRST].clone() * (l[S + 2 * D].clone() - p[P_TAG].clone()));
        for i in 2 * D + 1..W {
            b.assert_zero(p[P_FIRST].clone() * l[S + i].clone());
        }

        // Inputs, outputs and links. The path bit is forced to be a bit (the V3-V6 flaw, THREAT-MODEL.md 8.0).
        let bit = n[B].clone();
        b.assert_zero(l[B].clone() * (l[B].clone() - AB::Expr::ONE));
        for i in 0..D {
            let (a, bb) = (l[S + i].clone(), l[S + D + i].clone());
            let (spend, view) = (l[K + i].clone(), l[K + D + i].clone());
            b.assert_zero(p[P_A_SPEND].clone() * (a.clone() - spend) + p[P_A_VIEW].clone() * (a - view.clone()));
            let mut in_b = p[P_B_VIEW].clone() * (bb.clone() - view);
            for j in 0..digests {
                in_b += p[P_IN + j].clone() * (bb.clone() - pubs[j * D + i].clone());
            }
            b.assert_zero(in_b);

            let out = second[i].clone() + l[C + i].clone();
            let (left, right) = (n[S + i].clone(), n[S + D + i].clone());
            let child = left.clone() * (AB::Expr::ONE - bit.clone()) + right * bit.clone();
            let mut link = p[P_NEXT].clone() * (left - out.clone()) + p[P_PATH].clone() * (child - out.clone());
            for j in 0..digests {
                link += p[P_OUT + j].clone() * (out.clone() - pubs[j * D + i].clone());
            }
            b.assert_zero(link);
        }
        // A public digest with neither an input nor an output (the withdrawal's extDataHash) is bound to the
        // proof by the transcript, which absorbs every public value.
    }
}
