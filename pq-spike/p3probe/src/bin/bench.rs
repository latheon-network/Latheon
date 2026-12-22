//! Native and WASI bench: prove + verify once per parameter set, print JSON lines.
use p3probe::*;
use std::time::Instant;

fn main() {
    let only: Option<String> = std::env::args().nth(1);
    let w = Witness::sample(7);
    // warm-up (allocs, constants)
    let _ = w.public_values();
    for p in PARAM_SETS {
        if let Some(o) = &only { if o != p.name { continue; } }
        let t0 = Instant::now();
        let (proof, pv) = prove(p, &w, 0xC0FFEE);
        let prove_ms = t0.elapsed().as_secs_f64() * 1e3;
        let bytes = proof_bytes(&proof);
        let t1 = Instant::now();
        let back = proof_from_bytes(&bytes);
        let ok = verify(p, &back, &pv);
        let verify_ms = t1.elapsed().as_secs_f64() * 1e3;
        let (proven, conj) = security_report(p);
        let path = format!("proof-{}.bin", p.name);
        std::fs::write(&path, &bytes).ok();
        std::fs::write(format!("pv-{}.txt", p.name), pv_u32(&pv).iter().map(|x| x.to_string()).collect::<Vec<_>>().join(",")).ok();
        println!(
            "{{\"stack\":\"plonky3\",\"params\":\"{}\",\"cols\":{},\"rows\":{},\"proof_bytes\":{},\"prove_ms\":{:.1},\"verify_ms\":{:.2},\"ok\":{},\"proven_bits\":{},\"conjectured_bits\":{}}}",
            p.name, TOTAL_COLS, rows_for(p), bytes.len(), prove_ms, verify_ms, ok, proven, conj
        );
    }
}
