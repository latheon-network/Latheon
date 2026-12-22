//! Verify one saved proof (for profiling). Args: params-name proof.bin pv.txt
use p3probe::*;
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let p = PARAM_SETS.iter().find(|p| p.name == a[1]).unwrap();
    let proof = proof_from_bytes(&std::fs::read(&a[2]).unwrap());
    let pv: Vec<u32> = std::fs::read_to_string(&a[3]).unwrap().split(',').map(|x| x.parse().unwrap()).collect();
    assert!(verify(p, &proof, &pv_from_u32(&pv)));
}
