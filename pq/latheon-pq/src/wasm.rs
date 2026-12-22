//! Plain WebAssembly exports for the browser and Node. The host writes into `buffer()`:
//!   prove:  seed (32 bytes) || statement witness as little-endian u32 values (see `Witness::from_u32s`)
//!   verify: public values as little-endian u32 || proof
//! The seed must come from `crypto.getRandomValues`: whoever knows it can strip the masks from the proof.
use super::*;
use std::cell::RefCell;

thread_local!(static BUF: RefCell<Vec<u8>> = RefCell::new(vec![0; 1 << 18]));

fn words(b: &[u8]) -> Vec<u32> {
    b.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect()
}

#[unsafe(no_mangle)]
pub extern "C" fn buffer() -> *mut u8 {
    BUF.with_borrow_mut(|b| b.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn buffer_len() -> usize {
    BUF.with_borrow(|b| b.len())
}

/// Proves; leaves the public values (u32 LE) followed by the proof in the buffer. Returns the proof length,
/// or 0 if the witness is malformed.
#[cfg(feature = "prover")]
#[unsafe(no_mangle)]
pub extern "C" fn prove(statement: u8, witness_words: usize) -> usize {
    let Some(s) = Statement::from_id(statement) else { return 0 };
    let (seed, w) = BUF.with_borrow(|b| (b[..32].try_into().unwrap(), words(&b[32..32 + 4 * witness_words])));
    let Some(w) = Witness::from_u32s(s, &w) else { return 0 };
    let public = w.public();
    let proof = prove_bytes(DEFAULT, &w, seed);
    BUF.with_borrow_mut(|b| {
        let mut at = 0;
        for v in &public {
            b[at..at + 4].copy_from_slice(&p3_field::PrimeField32::as_canonical_u32(v).to_le_bytes());
            at += 4;
        }
        b[at..at + proof.len()].copy_from_slice(&proof);
    });
    proof.len()
}

/// Verifies with Plonky3's verifier. Returns 1 if the proof is valid for these public values.
#[unsafe(no_mangle)]
pub extern "C" fn verify(statement: u8, proof_len: usize) -> u32 {
    let Some(s) = Statement::from_id(statement) else { return 0 };
    BUF.with_borrow(|b| {
        let n = s.public_len();
        let Some(public) = words(&b[..4 * n]).iter().map(|&x| (x < <F as p3_field::PrimeField32>::ORDER_U32).then(|| F::new(x))).collect::<Option<Vec<F>>>() else { return 0 };
        verify_bytes(s, DEFAULT, &b[4 * n..4 * n + proof_len], &public) as u32
    })
}
