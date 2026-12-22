//! Print Plonky3's proven / conjectured security for a grid of FRI parameters on this AIR.
use p3probe::*;
fn main() {
    for (b, q, pow, arity) in [(4, 21, 20, 3), (4, 40, 20, 3), (4, 60, 20, 3), (5, 17, 20, 3), (5, 40, 24, 3), (5, 60, 24, 3), (6, 50, 24, 3)] {
        let p = Params { name: "grid", log_blowup: b, num_queries: q, query_pow_bits: pow, commit_pow_bits: 0, max_log_arity: arity, log_final_poly_len: 2 };
        let (proven, conj) = security_report(&p);
        println!("blowup 2^{b} queries {q} pow {pow}: proven {proven} bits, conjectured {conj} bits, rows {}", rows_for(&p));
    }
}
