//! Prints the native verification time of the stand-alone verifier (run with --nocapture). Not a check.
use latheon_pq::{DEFAULT, STATEMENTS, codec, prove_proof, sample};
use latheon_pq_verifier::{NativeKeccak, verify};
use p3_field::PrimeField32;

#[test]
fn print_verify_time() {
    for s in STATEMENTS {
        let w = sample::of(s, 21);
        let b = codec::encode(s, &prove_proof(DEFAULT, &w, [8; 32])).unwrap();
        let public: Vec<u32> = w.public().iter().map(|x| x.as_canonical_u32()).collect();
        let mut t: Vec<f64> = (0..21).map(|_| { let i = std::time::Instant::now(); verify(s.id(), &public, &b, &NativeKeccak).unwrap(); i.elapsed().as_secs_f64() * 1e3 }).collect();
        t.sort_by(f64::total_cmp);
        println!("{s:?}: stand-alone verify {:.2} ms (median of 21), proof {} bytes", t[10], b.len());
    }
}
