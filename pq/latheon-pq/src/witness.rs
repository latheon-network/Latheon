//! Private inputs of the three statements, the public values they produce, and the trace.
use crate::air::*;
use p3_field::PrimeCharacteristicRing;
use p3_matrix::dense::RowMajorMatrix;

#[derive(Clone, Debug)]
pub enum Witness {
    /// Spend a note: membership in the pool's tree, nullifier for this pool, bound to extData.
    Withdraw { spend: Digest, view: Digest, path: [Digest; DEPTH], index: u32, ctx: Digest, ext: Digest },
    /// "This deposit is mine", for one auditor's code. No nullifier.
    Disclose { spend: Digest, view: Digest, nonce: Digest },
    /// "This deposit and this nullifier are one note in this pool", for one auditor's code.
    Receipt { spend: Digest, view: Digest, ctx: Digest, nonce: Digest },
}

impl Witness {
    pub fn statement(&self) -> Statement {
        match self {
            Witness::Withdraw { .. } => Statement::Withdraw,
            Witness::Disclose { .. } => Statement::Disclose,
            Witness::Receipt { .. } => Statement::Receipt,
        }
    }
    fn keys(&self) -> (&Digest, &Digest) {
        match self {
            Witness::Withdraw { spend, view, .. }
            | Witness::Disclose { spend, view, .. }
            | Witness::Receipt { spend, view, .. } => (spend, view),
        }
    }
    /// Public digests that are inputs (the rest are filled in by the program).
    fn inputs(&self) -> Vec<Option<Digest>> {
        let mut pubs = vec![None; self.statement().digests()];
        match self {
            Witness::Withdraw { ctx, ext, .. } => (pubs[2], pubs[3]) = (Some(*ctx), Some(*ext)),
            Witness::Disclose { nonce, .. } => pubs[2] = Some(*nonce),
            Witness::Receipt { ctx, nonce, .. } => (pubs[2], pubs[3]) = (Some(*ctx), Some(*nonce)),
        }
        pubs
    }

    pub fn commitment(&self) -> Digest {
        let (spend, view) = self.keys();
        hash(TAG_COMMIT, spend, view)
    }

    /// Runs the program. Returns the public digests and, per hash, its input and path bit.
    fn run(&self) -> (Vec<Digest>, Vec<([F; W], u32)>) {
        let (spend, view) = self.keys();
        let mut pubs = self.inputs();
        let mut cur = [F::ZERO; D];
        let mut level = 0;
        let mut steps = Vec::new();
        for h in self.statement().program() {
            let mut bit = 0;
            let (a, b) = if h.a == InA::Path {
                let Witness::Withdraw { path, index, .. } = self else { unreachable!() };
                bit = index >> level & 1;
                let pair = if bit == 0 { (cur, path[level]) } else { (path[level], cur) };
                level += 1;
                pair
            } else {
                let a = match h.a {
                    InA::Spend => *spend,
                    InA::View => *view,
                    InA::Prev => cur,
                    InA::Path => unreachable!(),
                };
                let b = match h.b {
                    InB::View => *view,
                    InB::Public(j) => pubs[j].expect("public input"),
                    InB::Path => unreachable!(),
                };
                (a, b)
            };
            let x = input(h.tag, &a, &b);
            cur = permute_rows(x, &mut Vec::new());
            if let Out::Public(j) = h.out {
                pubs[j] = Some(cur);
            }
            steps.push((x, bit));
        }
        (pubs.into_iter().map(|d| d.expect("every public digest is set")).collect(), steps)
    }

    pub fn public_digests(&self) -> Vec<Digest> {
        self.run().0
    }

    pub fn public(&self) -> Vec<F> {
        self.public_digests().concat()
    }

    pub fn trace(&self) -> RowMajorMatrix<F> {
        let (spend, view) = self.keys();
        let mut out = vec![F::ZERO; ROWS * COLS];
        for row in out.chunks_exact_mut(COLS) {
            row[K..K + D].copy_from_slice(spend);
            row[K + D..K + 2 * D].copy_from_slice(view);
        }
        for (p, (x, bit)) in self.run().1.into_iter().enumerate() {
            let mut rows = Vec::new();
            let _ = permute_rows(x, &mut rows);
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

/// Root of a tree that holds `leaf` at `index` with the given siblings (used by tests and the SDK).
pub fn root(leaf: &Digest, path: &[Digest; DEPTH], index: u32) -> Digest {
    (0..DEPTH).fold(*leaf, |cur, l| {
        if index >> l & 1 == 0 { hash(TAG_NODE, &cur, &path[l]) } else { hash(TAG_NODE, &path[l], &cur) }
    })
}

/// The nullifier of a note in the pool with context `ctx`.
pub fn nullifier(spend: &Digest, view: &Digest, ctx: &Digest) -> Digest {
    hash(TAG_NULL, &hash(TAG_NK, spend, view), ctx)
}

/// The tag that binds a disclosure to one auditor's code.
pub fn disclosure_tag(view: &Digest, nonce: &Digest) -> Digest {
    hash(TAG_DISC, view, nonce)
}

impl Witness {
    /// The witness as u32 values (the browser API): spend, view, then
    /// withdraw: 20 path digests, index, ctx, extDataHash; disclose: auditorNonce; receipt: ctx, auditorNonce.
    pub fn to_u32s(&self) -> Vec<u32> {
        use p3_field::PrimeField32;
        let mut v: Vec<F> = Vec::new();
        let (spend, view) = self.keys();
        v.extend(spend);
        v.extend(view);
        match self {
            Witness::Withdraw { path, index, ctx, ext, .. } => {
                path.iter().for_each(|p| v.extend(p));
                v.push(F::from_u32(*index));
                v.extend(ctx);
                v.extend(ext);
            }
            Witness::Disclose { nonce, .. } => v.extend(nonce),
            Witness::Receipt { ctx, nonce, .. } => {
                v.extend(ctx);
                v.extend(nonce);
            }
        }
        v.iter().map(|x| x.as_canonical_u32()).collect()
    }

    /// None if the length is wrong, a value is not below p, or the leaf index has more than DEPTH bits.
    pub fn from_u32s(s: Statement, v: &[u32]) -> Option<Witness> {
        use p3_field::PrimeField32;
        let digest = |at: usize| -> Option<Digest> {
            let d = v.get(at..at + D)?;
            d.iter().all(|&x| x < F::ORDER_U32).then(|| core::array::from_fn(|i| F::from_u32(d[i])))
        };
        let (spend, view) = (digest(0)?, digest(D)?);
        let w = match s {
            Statement::Withdraw => {
                let mut path = [[F::ZERO; D]; DEPTH];
                for (l, p) in path.iter_mut().enumerate() {
                    *p = digest(2 * D + l * D)?;
                }
                let at = 2 * D + DEPTH * D;
                let index = *v.get(at)?;
                (index < 1 << DEPTH).then_some(())?;
                Witness::Withdraw { spend, view, path, index, ctx: digest(at + 1)?, ext: digest(at + 1 + D)? }
            }
            Statement::Disclose => Witness::Disclose { spend, view, nonce: digest(2 * D)? },
            Statement::Receipt => Witness::Receipt { spend, view, ctx: digest(2 * D)?, nonce: digest(3 * D)? },
        };
        (v.len() == w.to_u32s().len()).then_some(w)
    }
}
