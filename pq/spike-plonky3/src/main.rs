use latheon_pq_spike::*;
use std::time::Instant;

fn main() {
    println!("rows {} columns {} (plus zk masking)", air::ROWS, air::COLS);
    println!("| blowup | queries | grinding (query/batch/fold) | proven bits | conjectured bits | proof bytes | prove ms | verify ms |");
    println!("|---|---|---|---|---|---|---|---|");
    for target in [100, 120] {
        for log_blowup in 3..=8 {
            for (query_pow, batch_pow, commit_pow) in [(16, 10, 10), (20, 16, 10)] {
                let mk = |queries| Params { log_blowup, queries, query_pow, batch_pow, commit_pow, ..DEFAULT };
                // Plonky3 refuses more than 54 queries for 128 rows: more would exhaust the zk masks.
                let Some(q) = (1..=54).find(|&q| security(mk(q)).0 >= target) else {
                    println!("| {} | - | {query_pow}/{batch_pow}/{commit_pow} | {target} not reached within 54 queries (best {}) | | | | |", 1 << log_blowup, security(mk(54)).0);
                    continue;
                };
                let p = mk(q);
                let (proven, conj) = security(p);
                let (mut tp, mut tv, mut size) = (vec![], vec![], vec![]);
                for i in 0..5u8 {
                    let w = sample_witness(i as u64);
                    let t = Instant::now();
                    let proof = withdraw(p, &w, [i + 1; 32]);
                    tp.push(t.elapsed().as_secs_f64() * 1e3);
                    let t = Instant::now();
                    assert!(check(p, &proof, &w.public()));
                    tv.push(t.elapsed().as_secs_f64() * 1e3);
                    size.push(proof.len() as f64);
                }
                let med = |v: &mut Vec<f64>| { v.sort_by(f64::total_cmp); v[v.len() / 2] };
                println!("| {} | {q} | {query_pow}/{batch_pow}/{commit_pow} | {proven} | {conj} | {:.0} | {:.0} | {:.1} |", 1 << log_blowup, med(&mut size), med(&mut tp), med(&mut tv));
            }
        }
    }
}
