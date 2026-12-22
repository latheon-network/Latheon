//! Writes calldata for pq/stylus-verifier: statement | n (u16 LE) | public values (u32 LE) | LPQ1 proof.
//! Usage: cargo run --release --bin calldata -- OUT_DIR [count]. Seeds come from the OS generator.
use latheon_pq::*;
use p3_field::PrimeField32;

fn main() {
    let dir = std::env::args().nth(1).expect("output directory");
    let count: u64 = std::env::args().nth(2).map_or(3, |c| c.parse().unwrap());
    std::fs::create_dir_all(&dir).unwrap();
    for s in STATEMENTS {
        for i in 0..count {
            let w = sample::of(s, 100 + i);
            let mut seed = [0u8; 32];
            getrandom_fill(&mut seed);
            let proof = codec::encode(s, &prove_proof(DEFAULT, &w, seed)).unwrap();
            let public = w.public();
            let mut out = vec![s.id()];
            out.extend((public.len() as u16).to_le_bytes());
            public.iter().for_each(|x| out.extend(x.as_canonical_u32().to_le_bytes()));
            out.extend(&proof);
            let name = format!("{dir}/{:?}-{i}.bin", s).to_lowercase();
            std::fs::write(&name, &out).unwrap();
            println!("{name} proof {} calldata {}", proof.len(), out.len());
        }
    }
}

fn getrandom_fill(b: &mut [u8]) {
    use std::io::Read;
    std::fs::File::open("/dev/urandom").unwrap().read_exact(b).unwrap();
}
