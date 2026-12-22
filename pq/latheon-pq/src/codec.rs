//! The compact proof format read by `pq/verifier` ("LPQ1"). All integers little-endian; field elements as
//! canonical u32 below p; an extension element as its five coefficients. The shape is fixed for all three
//! statements (`pq/verifier/src/proof.rs` documents the layout); `encode` refuses any other shape.
use crate::{Ch, Config, F};
use p3_field::{BasedVectorSpace, PrimeCharacteristicRing, PrimeField32};
use p3_uni_stark::Proof;

pub const MAGIC: &[u8; 4] = b"LPQ1";

struct W(Vec<u8>);
impl W {
    fn f(&mut self, x: &F) {
        self.0.extend(x.as_canonical_u32().to_le_bytes());
    }
    fn e(&mut self, x: &Ch) {
        for c in x.as_basis_coefficients_slice() {
            self.f(c);
        }
    }
    fn es(&mut self, v: &[Ch]) {
        v.iter().for_each(|x| self.e(x));
    }
    fn digests(&mut self, d: &[[u8; 32]]) {
        self.0.extend((d.len() as u16).to_le_bytes());
        d.iter().for_each(|x| self.0.extend(x));
    }
}

/// None if the proof does not have the fixed stage 1 shape.
pub fn encode(statement: crate::Statement, p: &Proof<Config>) -> Option<Vec<u8>> {
    let mut w = W(Vec::with_capacity(64 * 1024));
    w.0.extend(MAGIC);
    w.0.push(statement.id());
    (p.degree_bits == 8 && p.ood_pow_witness == F::ZERO).then_some(())?;
    let c = &p.commitments;
    for cap in [&c.trace, &c.quotient_chunks, c.random.as_ref()?] {
        let roots = cap.roots();
        (roots.len() == 1).then_some(())?;
        w.0.extend(roots[0]);
    }
    let o = &p.opened_values;
    (o.trace_local.len() == crate::COLS && o.preprocessed.is_none()).then_some(())?;
    w.es(&o.trace_local);
    let next = o.trace_next.as_ref()?;
    (next.len() == crate::COLS).then_some(())?;
    w.es(next);
    (o.quotient_chunks.len() == 8).then_some(())?;
    for q in &o.quotient_chunks {
        (q.len() == 5).then_some(())?;
        w.es(q);
    }
    let r = o.random.as_ref()?;
    (r.len() == 5).then_some(())?;
    w.es(r);

    let (rand_openings, fri) = &p.opening_proof;
    let points = [1usize, 2, 1, 1, 1, 1, 1, 1, 1, 1];
    let flat: Vec<&Vec<Ch>> = rand_openings.iter().flatten().flatten().collect();
    (flat.len() == points.iter().sum::<usize>() && flat.iter().all(|v| v.len() == 5)).then_some(())?;
    flat.iter().for_each(|v| w.es(v));

    w.f(&fri.batch_pow_witness);
    (fri.commit_phase_commits.len() == 1 && fri.commit_pow_witnesses.len() == 1).then_some(())?;
    let roots = fri.commit_phase_commits[0].roots();
    (roots.len() == 1).then_some(())?;
    w.0.extend(roots[0]);
    w.f(&fri.commit_pow_witnesses[0]);
    (fri.final_poly.len() == 16).then_some(())?;
    w.es(&fri.final_poly);
    w.f(&fri.query_pow_witness);

    let widths: [&[usize]; 3] = [&[10], &[81], &[10; 8]];
    (fri.input_openings.len() == 3).then_some(())?;
    for (b, batch) in fri.input_openings.iter().enumerate() {
        let (salts, pruned) = &batch.opening_proof;
        (batch.opened_values.len() == 22 && salts.len() == 22).then_some(())?;
        for (rows, salt_rows) in batch.opened_values.iter().zip(salts) {
            (rows.len() == widths[b].len() && salt_rows.len() == rows.len()).then_some(())?;
            for ((row, salt), &width) in rows.iter().zip(salt_rows).zip(widths[b]) {
                (row.len() == width && salt.len() == 5).then_some(())?;
                row.iter().chain(salt).for_each(|x| w.f(x));
            }
        }
        w.digests(&pruned.sibling_hashes);
    }
    let step = &fri.commit_phase_openings;
    (step.len() == 1).then_some(())?;
    let (salts, pruned) = &step[0].opening_proof;
    (step[0].sibling_values.len() == 22 && salts.len() == 22).then_some(())?;
    for (sib, salt) in step[0].sibling_values.iter().zip(salts) {
        (sib.len() == 15 && salt.len() == 1 && salt[0].len() == 5).then_some(())?;
        w.es(sib);
        salt[0].iter().for_each(|x| w.f(x));
    }
    w.digests(&pruned.sibling_hashes);
    Some(w.0)
}
