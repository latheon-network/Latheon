use std::time::Instant;
use stwoprobe::*;
fn main() {
    let only = std::env::args().nth(1);
    for p in PARAM_SETS {
        if let Some(o) = &only { if o != p.name { continue; } }
        let t0 = Instant::now();
        let (proof, comp) = prove_once(p, 7);
        let prove_ms = t0.elapsed().as_secs_f64() * 1e3;
        let bytes = proof_bytes(&proof);
        std::fs::write(format!("stwo-proof-{}.bin", p.name), &bytes).ok();
        let est = proof.size_estimate();
        let t1 = Instant::now();
        let ok = verify_once(p, proof, &comp);
        let verify_ms = t1.elapsed().as_secs_f64() * 1e3;
        println!("{{\"stack\":\"stwo\",\"params\":\"{}\",\"cols\":{},\"rows\":{},\"proof_bytes\":{},\"size_estimate\":{},\"prove_ms\":{:.1},\"verify_ms\":{:.2},\"ok\":{},\"conjectured_bits\":{}}}",
            p.name, N_COLS, 1 << LOG_ROWS, bytes.len(), est, prove_ms, verify_ms, ok, p.log_blowup as usize * p.n_queries + p.pow_bits as usize);
    }
}
