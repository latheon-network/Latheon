use latheon_pq_spike::*;
fn main() {
    println!("| blowup | queries | grinding | bits (Plonky3 calc, proven / conjectured) | proof bytes |");
    for lb in [8usize, 6] {
        for q in [1usize, 2, 4, 6, 8, 10, 12, 16, 22] {
            for pow in [0usize, 16] {
                let p = Params { log_blowup: lb, queries: q, query_pow: pow, batch_pow: if pow == 0 { 0 } else { 10 }, commit_pow: if pow == 0 { 0 } else { 10 }, ..DEFAULT };
                let (pr, cj) = security(p);
                let mut sizes: Vec<usize> = (0..3).map(|s| withdraw(p, &sample_witness(s), [s as u8 + 1; 32]).len()).collect();
                sizes.sort();
                println!("| {} | {q} | {pow} | {pr} / {cj} | {} |", 1 << lb, sizes[1]);
            }
        }
    }
}
