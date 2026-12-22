use latheon_pq::*;
use std::time::Instant;
fn main() {
    for (lb, q) in [(4usize, 43usize), (6, 29), (8, 22)] {
        let p = Params { log_blowup: lb, queries: q, ..DEFAULT };
        let bits = security(Statement::Withdraw, p).0;
        let mut t = vec![]; let mut size = 0; let mut tv = vec![];
        for i in 0..3 {
            let w = sample::withdraw(i);
            let s = Instant::now();
            let b = inner::prove_bytes(p, &w, [i as u8 + 3; 32]);
            t.push(s.elapsed().as_millis()); size = b.len();
            let s = Instant::now();
            assert!(inner::verify_bytes(Statement::Withdraw, p, &b, &w.public()));
            tv.push(s.elapsed().as_millis());
        }
        t.sort(); tv.sort();
        println!("inner blowup {} queries {} proven bits {} size {} prove ms {} verify ms {}", 1 << lb, q, bits, size, t[1], tv[1]);
    }
}
