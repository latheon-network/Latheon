//! The opening argument: Plonky3's hiding two-adic FRI PCS, for the fixed shape of these proofs.
//!
//! Claims, in Plonky3's order: the random polynomial at zeta (1 matrix, 10 columns), the trace at zeta and at
//! its successor (1 matrix, 81 columns), the 8 quotient chunks at zeta (10 columns each). Every matrix carries
//! 5 extra random codewords (the hiding scheme), and every committed row 5 salt elements. All matrices have
//! height 2^16; FRI folds once by 16 to a final polynomial of 16 coefficients.
use crate::challenger::Challenger;
use crate::field::{Ext, Fp, batch_inverse};
use crate::generated::*;
use crate::proof::{ARITY, CHUNKS, FINAL_LEN, Proof, QUERIES};
use crate::{BATCH_POW, COMMIT_POW, Error, Keccak, LOG_HEIGHT, QUERY_POW, two_adic};
use alloc::vec::Vec;

/// One claimed opening: the values (extension elements) of one matrix at one point.
struct Claim<'a> {
    point: usize, // 0 = zeta, 1 = zeta_next
    batch: usize,
    matrix: usize,
    values: Vec<Ext>,
    _p: core::marker::PhantomData<&'a ()>,
}

fn claims(p: &Proof) -> Vec<Claim<'_>> {
    let h = |k: usize| p.hiding[5 * k..5 * k + 5].iter().copied();
    let mk = |point, batch, matrix, values: Vec<Ext>| Claim { point, batch, matrix, values, _p: Default::default() };
    let mut v = Vec::with_capacity(11);
    v.push(mk(0, 0, 0, p.random.iter().copied().chain(h(0)).collect()));
    v.push(mk(0, 1, 0, p.trace_local.iter().copied().chain(h(1)).collect()));
    v.push(mk(1, 1, 0, p.trace_next.iter().copied().chain(h(2)).collect()));
    for i in 0..CHUNKS {
        v.push(mk(0, 2, i, p.quotient[5 * i..5 * i + 5].iter().copied().chain(h(3 + i)).collect()));
    }
    v
}

fn reverse_bits(x: usize, bits: usize) -> usize {
    x.reverse_bits() >> (usize::BITS as usize - bits)
}

fn leaf<K: Keccak>(k: &K, parts: &[(&[Fp], &[Fp])]) -> [u8; 32] {
    let mut bytes = Vec::with_capacity(4 * 128);
    for (row, salt) in parts {
        for x in row.iter().chain(salt.iter()) {
            bytes.extend_from_slice(&x.bytes());
        }
    }
    k.hash(&bytes)
}

fn compress<K: Keccak>(k: &K, l: &[u8; 32], r: &[u8; 32]) -> [u8; 32] {
    let mut b = [0u8; 64];
    b[..32].copy_from_slice(l);
    b[32..].copy_from_slice(r);
    k.hash(&b)
}

/// Checks a pruned binary multi-opening: `leaves` are (index, digest) for every query, in query order.
/// Siblings come level by level, by ascending node index, each the missing child of its pair.
fn merkle<K: Keccak>(k: &K, root: &[u8; 32], height: usize, leaves: &[(usize, [u8; 32])], siblings: &[[u8; 32]]) -> Result<(), Error> {
    let mut nodes: Vec<(usize, [u8; 32])> = leaves.to_vec();
    nodes.sort_by_key(|n| n.0);
    // A repeated index must carry the same opening.
    let mut uniq: Vec<(usize, [u8; 32])> = Vec::with_capacity(nodes.len());
    for n in nodes {
        match uniq.last() {
            Some(last) if last.0 == n.0 => {
                if last.1 != n.1 {
                    return Err(Error::Merkle);
                }
            }
            _ => {
                if n.0 >> height != 0 {
                    return Err(Error::Merkle);
                }
                uniq.push(n)
            }
        }
    }
    let mut sib = siblings.iter();
    for _ in 0..height {
        let mut next = Vec::with_capacity(uniq.len());
        let mut i = 0;
        while i < uniq.len() {
            let (idx, d) = uniq[i];
            if idx & 1 == 0 && i + 1 < uniq.len() && uniq[i + 1].0 == idx + 1 {
                next.push((idx >> 1, compress(k, &d, &uniq[i + 1].1)));
                i += 2;
            } else {
                let s = sib.next().ok_or(Error::Merkle)?;
                let parent = if idx & 1 == 0 { compress(k, &d, s) } else { compress(k, s, &d) };
                next.push((idx >> 1, parent));
                i += 1;
            }
        }
        uniq = next;
    }
    if sib.next().is_some() || uniq.len() != 1 || uniq[0].1 != *root {
        return Err(Error::Merkle);
    }
    Ok(())
}

/// Lagrange interpolation through (xs[j], ys[j]) evaluated at z.
fn interpolate(xs: &[Fp], ys: &[Ext], z: Ext) -> Ext {
    let n = xs.len();
    // Denominators prod_{m != j} (x_j - x_m) and (z - x_j), inverted together.
    let mut dens = Vec::with_capacity(2 * n);
    for j in 0..n {
        let mut d = Fp::ONE;
        for m in 0..n {
            if m != j {
                d *= xs[j] - xs[m];
            }
        }
        dens.push(Ext::from_base(d));
    }
    for j in 0..n {
        let d = z - Ext::from_base(xs[j]);
        if d.is_zero() {
            return ys[j];
        }
        dens.push(d);
    }
    let inv = batch_inverse(&dens);
    let total = xs.iter().fold(Ext::ONE, |acc, x| acc * (z - Ext::from_base(*x)));
    (0..n).fold(Ext::ZERO, |acc, j| acc + ys[j] * total * inv[j] * inv[n + j])
}

pub fn verify<K: Keccak>(ch: &mut Challenger<'_, K>, p: &Proof, zeta: Ext, zeta_next: Ext) -> Result<(), Error> {
    let k = ch_keccak(ch);
    let claims = claims(p);

    // PCS transcript.
    ch.observe_seed(&PCS_SEED);
    for c in &claims {
        for v in &c.values {
            ch.observe_ext(v);
        }
    }
    if !ch.check_witness(BATCH_POW, p.batch_pow) {
        return Err(Error::ProofOfWork);
    }
    let alpha = ch.sample_ext();

    // FRI transcript.
    ch.observe_seed(&FRI_SEED);
    ch.observe_bytes(&p.fri_root);
    if !ch.check_witness(COMMIT_POW, p.commit_pow) {
        return Err(Error::ProofOfWork);
    }
    let beta = ch.sample_ext();
    for c in &p.final_poly {
        ch.observe_ext(c);
    }
    if !ch.check_witness(QUERY_POW, p.query_pow) {
        return Err(Error::ProofOfWork);
    }
    let indices: Vec<usize> = (0..QUERIES).map(|_| ch.sample_bits(LOG_HEIGHT)).collect();

    // Input openings: the Merkle paths of the three batches.
    let roots = [&p.random_root, &p.trace_root, &p.quotient_root];
    for (b, (queries, siblings)) in p.inputs.iter().enumerate() {
        let leaves: Vec<(usize, [u8; 32])> = queries
            .iter()
            .zip(&indices)
            .map(|(mats, &idx)| {
                let parts: Vec<(&[Fp], &[Fp])> = mats.iter().map(|(r, s)| (r.as_slice(), s.as_slice())).collect();
                (idx, leaf(k, &parts))
            })
            .collect();
        merkle(k, roots[b], LOG_HEIGHT, &leaves, siblings)?;
    }

    // Reduce the openings of each query to one value: sum over claims of
    // (sum_k alpha^(o+k) claimed_k - sum_k alpha^(o+k) row_k) / (z - x), with one running offset o.
    let total: usize = claims.iter().map(|c| c.values.len()).sum();
    let mut alpha_pow = Vec::with_capacity(total);
    let mut a = Ext::ONE;
    for _ in 0..total {
        alpha_pow.push(a);
        a *= alpha;
    }
    let mut offsets = Vec::with_capacity(claims.len());
    let mut sums_at_z = Vec::with_capacity(claims.len());
    let mut o = 0;
    for c in &claims {
        offsets.push(o);
        sums_at_z.push(c.values.iter().enumerate().fold(Ext::ZERO, |acc, (i, v)| acc + alpha_pow[o + i] * *v));
        o += c.values.len();
    }
    let g_max = two_adic(LOG_HEIGHT);
    let xs: Vec<Fp> = indices.iter().map(|&i| Fp(GENERATOR) * g_max.pow(reverse_bits(i, LOG_HEIGHT) as u64)).collect();
    let mut dens = Vec::with_capacity(2 * QUERIES);
    for x in &xs {
        for z in [zeta, zeta_next] {
            let d = z - Ext::from_base(*x);
            if d.is_zero() {
                return Err(Error::Degenerate);
            }
            dens.push(d);
        }
    }
    let inv = batch_inverse(&dens);

    // Fold each query once by 16 and compare with the final polynomial.
    let log_folded = LOG_HEIGHT - 4;
    let g_folded = two_adic(4); // order 16
    let mut fri_leaves = Vec::with_capacity(QUERIES);
    for q in 0..QUERIES {
        let mut ro = Ext::ZERO;
        for (c, (&off, &sz)) in claims.iter().zip(offsets.iter().zip(&sums_at_z)) {
            let row = &p.inputs[c.batch].0[q][c.matrix].0;
            if row.len() != c.values.len() {
                return Err(Error::Malformed);
            }
            let sx = row.iter().enumerate().fold(Ext::ZERO, |acc, (i, v)| acc + alpha_pow[off + i] * *v);
            ro += (sz - sx) * inv[2 * q + c.point];
        }
        let idx = indices[q];
        let (sibs, salt) = &p.fri_step.0[q];
        let pos = idx % ARITY;
        let mut evals = [Ext::ZERO; ARITY];
        let mut s = sibs.iter();
        for (j, e) in evals.iter_mut().enumerate() {
            *e = if j == pos { ro } else { *s.next().ok_or(Error::Malformed)? };
        }
        let group = idx >> 4;
        let start = two_adic(LOG_HEIGHT).pow(reverse_bits(group, log_folded) as u64);
        let mut pts = [Fp::ZERO; ARITY];
        let mut x = start;
        for j in 0..ARITY {
            pts[reverse_bits(j, 4)] = x;
            x *= g_folded;
        }
        let folded = interpolate(&pts, &evals, beta);
        // Final polynomial (constant term first) at the folded point.
        let xf = two_adic(LOG_HEIGHT).pow(reverse_bits(group, LOG_HEIGHT) as u64);
        let mut f = Ext::ZERO;
        for c in p.final_poly.iter().rev() {
            f = f * xf + *c;
        }
        if f != folded {
            return Err(Error::Fri);
        }
        let row: Vec<Fp> = evals.iter().flat_map(|e| e.0).collect();
        fri_leaves.push((group, leaf(k, &[(row.as_slice(), salt.as_slice())])));
    }
    merkle(k, &p.fri_root, log_folded, &fri_leaves, &p.fri_step.1)?;
    let _ = FINAL_LEN;
    Ok(())
}

fn ch_keccak<'a, K: Keccak>(ch: &Challenger<'a, K>) -> &'a K {
    ch.keccak()
}
