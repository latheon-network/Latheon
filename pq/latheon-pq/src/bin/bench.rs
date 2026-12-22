//! Native proving and verifying times and proof sizes, both configurations (one thread, median of runs).
use latheon_pq::*;
use std::time::Instant;

fn med(mut v: Vec<f64>) -> f64 {
    v.sort_by(f64::total_cmp);
    v[v.len() / 2]
}

fn main() {
    let runs = 5;
    println!("| Statement | Configuration | Proof bytes | Prove ms | Verify ms |");
    println!("|---|---|---|---|---|");
    for s in STATEMENTS {
        for keccak in [true, false] {
            let (mut tp, mut tv, mut size) = (vec![], vec![], vec![]);
            for i in 0..runs {
                let w = sample::of(s, i);
                let t = Instant::now();
                let (proof, len) = if keccak {
                    let p = prove_proof(DEFAULT, &w, [i as u8 + 1; 32]);
                    let len = codec::encode(s, &p).unwrap().len();
                    (bincode::serialize(&p).unwrap(), len)
                } else {
                    let b = inner::prove_bytes(DEFAULT, &w, [i as u8 + 1; 32]);
                    let l = b.len();
                    (b, l)
                };
                tp.push(t.elapsed().as_secs_f64() * 1e3);
                size.push(len as f64);
                let t = Instant::now();
                let ok = if keccak { verify_bytes(s, DEFAULT, &proof, &w.public()) } else { inner::verify_bytes(s, DEFAULT, &proof, &w.public()) };
                assert!(ok);
                tv.push(t.elapsed().as_secs_f64() * 1e3);
            }
            let name = if keccak { "Keccak trees (on chain), LPQ1 bytes" } else { "Poseidon2 trees (for recursion), bincode" };
            println!("| {s:?} | {name} | {:.0} | {:.0} | {:.1} |", med(size), med(tp), med(tv));
        }
    }
}
