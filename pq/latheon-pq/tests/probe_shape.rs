//! Prints the shape of one proof of each statement (run with --nocapture). Not a check.
use latheon_pq::*;

#[test]
fn print_shapes() {
    for s in STATEMENTS {
        let w = sample::of(s, 1);
        let p = prove_proof(DEFAULT, &w, [9; 32]);
        let ov = &p.opened_values;
        println!("{s:?}: degree_bits {} ood_pow {:?}", p.degree_bits, p.ood_pow_witness);
        println!("  opened local {} next {:?} quotient {}x{:?} random {:?}", ov.trace_local.len(),
            ov.trace_next.as_ref().map(|v| v.len()), ov.quotient_chunks.len(), ov.quotient_chunks.iter().map(|c| c.len()).collect::<Vec<_>>(), ov.random.as_ref().map(|v| v.len()));
        let (rand_vals, fri) = &p.opening_proof;
        println!("  hiding random openings: {:?}", rand_vals.iter().map(|r| r.iter().map(|m| m.iter().map(|pt| pt.len()).collect::<Vec<_>>()).collect::<Vec<_>>()).collect::<Vec<_>>());
        println!("  fri commits {} final_poly {} commit pows {:?}", fri.commit_phase_commits.len(), fri.final_poly.len(), fri.commit_pow_witnesses.len());
        for (i, o) in fri.commit_phase_openings.iter().enumerate() {
            println!("  round {i}: siblings per query {} queries {} salts {}x{:?} pruned {}", o.sibling_values[0].len(), o.sibling_values.len(),
                o.opening_proof.0.len(), o.opening_proof.0.first().map(|q| q.iter().map(|x| x.len()).collect::<Vec<_>>()), o.opening_proof.1.sibling_hashes.len());
        }
        for (i, b) in fri.input_openings.iter().enumerate() {
            println!("  input batch {i}: queries {} mats {:?} salts {:?} pruned {}", b.opened_values.len(),
                b.opened_values[0].iter().map(|r| r.len()).collect::<Vec<_>>(),
                b.opening_proof.0[0].iter().map(|x| x.len()).collect::<Vec<_>>(), b.opening_proof.1.sibling_hashes.len());
        }
    }
}
