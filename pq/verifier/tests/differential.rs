use latheon_pq::{DEFAULT, STATEMENTS, codec, prove_proof, sample, verify_proof};
use latheon_pq_verifier::{NativeKeccak, verify};
use p3_field::PrimeField32;

fn public(w: &latheon_pq::Witness) -> Vec<u32> {
    w.public().iter().map(|x| x.as_canonical_u32()).collect()
}

#[test]
fn honest_proofs_verify() {
    for s in STATEMENTS {
        for seed in 0..3 {
            let w = sample::of(s, seed);
            let p = prove_proof(DEFAULT, &w, [seed as u8 + 1; 32]);
            assert!(verify_proof(s, DEFAULT, &p, &w.public()));
            let bytes = codec::encode(s, &p).expect("fixed shape");
            assert_eq!(verify(s.id(), &public(&w), &bytes, &NativeKeccak), Ok(()), "{s:?} seed {seed}");
        }
    }
}

fn proof_bytes(s: latheon_pq::Statement, seed: u64) -> (Vec<u32>, Vec<u8>) {
    let w = sample::of(s, seed);
    let p = prove_proof(DEFAULT, &w, [5; 32]);
    (public(&w), codec::encode(s, &p).unwrap())
}

#[test]
fn every_public_value_is_bound() {
    for s in STATEMENTS {
        let (public, bytes) = proof_bytes(s, 11);
        for i in 0..public.len() {
            let mut p = public.clone();
            p[i] = (p[i] + 1) % 0x7f00_0001;
            assert!(verify(s.id(), &p, &bytes, &NativeKeccak).is_err(), "{s:?} public {i}");
        }
        let mut p = public.clone();
        p[0] = 0x7f00_0001;
        assert!(verify(s.id(), &p, &bytes, &NativeKeccak).is_err(), "non-canonical public value");
    }
}

#[test]
fn statements_do_not_cross() {
    for s in STATEMENTS {
        let (public, bytes) = proof_bytes(s, 12);
        for t in STATEMENTS {
            if t == s {
                continue;
            }
            let mut p = public.clone();
            p.resize(t.public_len(), 0);
            assert!(verify(t.id(), &p, &bytes, &NativeKeccak).is_err());
            let mut b = bytes.clone();
            b[4] = t.id();
            assert!(verify(t.id(), &p, &b, &NativeKeccak).is_err());
        }
    }
}

/// Every single-bit change of an honest proof is refused (the whole withdrawal proof; every 7th byte of the
/// others). A changed proof-of-work witness could pass by chance with probability 2^-10 or less per site.
#[test]
fn every_bit_flip_is_refused() {
    for s in STATEMENTS {
        let (public, bytes) = proof_bytes(s, 13);
        let step = if s == latheon_pq::Statement::Withdraw { 1 } else { 7 };
        let mut accepted = vec![];
        for at in (0..bytes.len()).step_by(step) {
            let mut b = bytes.clone();
            b[at] ^= 1 << (at % 8);
            if verify(s.id(), &public, &b, &NativeKeccak).is_ok() {
                accepted.push(at);
            }
        }
        assert!(accepted.is_empty(), "{s:?}: accepted flips at {accepted:?}");
        let mut long = bytes.clone();
        long.push(0);
        assert!(verify(s.id(), &public, &long, &NativeKeccak).is_err());
        assert!(verify(s.id(), &public, &bytes[..bytes.len() - 1], &NativeKeccak).is_err());
    }
}

/// A prover that claims a false statement: the trace of one note, the public values of another.
/// Plonky3's prover still emits a proof in release builds; both verifiers must refuse it.
#[test]
fn false_statements_are_refused_by_both() {
    let mut made = 0;
    for s in STATEMENTS {
        let w = sample::of(s, 14);
        let other = sample::of(s, 15).public();
        let config = latheon_pq::config(s, DEFAULT, [3; 32]);
        let air = latheon_pq::LatheonAir::new(s);
        let Ok(p) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| p3_uni_stark::prove(&config, &air, w.trace(), &other))) else {
            continue; // the prover refused outright
        };
        let p = p.expect("prove");
        assert!(!verify_proof(s, DEFAULT, &p, &other));
        let bytes = codec::encode(s, &p).unwrap();
        let pubs: Vec<u32> = other.iter().map(|x| x.as_canonical_u32()).collect();
        assert!(verify(s.id(), &pubs, &bytes, &NativeKeccak).is_err(), "{s:?}");
        made += 1;
    }
    assert_eq!(made, 3, "the prover refused some false statements, so they were not tested");
}
