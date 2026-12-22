//! Write one proof of pq/spike-plonky3 (DEFAULT parameters: blowup 256, 22 queries, 103 proven bits)
//! and its public values, for the Stylus gas measurement.
use latheon_pq_spike::*;
use p3_field::PrimeField32;
fn main() {
    let dir = std::env::args().nth(1).unwrap_or(".".into());
    let w = sample_witness(1);
    let proof = withdraw(DEFAULT, &w, [7; 32]);
    assert!(check(DEFAULT, &proof, &w.public()));
    std::fs::write(format!("{dir}/proof-p3b-default.bin"), &proof).unwrap();
    let pv: Vec<String> = w.public().iter().map(|x| x.as_canonical_u32().to_string()).collect();
    std::fs::write(format!("{dir}/pv-p3b-default.txt"), pv.join(",")).unwrap();
    println!("proof {} bytes, {} public values, security {:?}", proof.len(), pv.len(), security(DEFAULT));
}
