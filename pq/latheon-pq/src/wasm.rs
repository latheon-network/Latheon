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

// ---- Stage 3: what the SDK (`pq/sdk`) needs, so the browser computes nothing on its own. ----

/// Like `prove`, but the proof is in the compact on-chain format (LPQ1, `codec`) that the pool and the
/// verifier read. Leaves the public values (u32 LE) followed by the proof in the buffer; returns the proof
/// length, or 0 if the witness is malformed.
#[cfg(feature = "prover")]
#[unsafe(no_mangle)]
pub extern "C" fn prove_lpq1(statement: u8, witness_words: usize) -> usize {
    let Some(s) = Statement::from_id(statement) else { return 0 };
    let (seed, w) = BUF.with_borrow(|b| (b[..32].try_into().unwrap(), words(&b[32..32 + 4 * witness_words])));
    let Some(w) = Witness::from_u32s(s, &w) else { return 0 };
    let public = w.public();
    let Some(proof) = codec::encode(s, &prove_proof(DEFAULT, &w, seed)) else { return 0 };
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

/// H(tag, a, b) with the statements' Poseidon2 hash. In: a then b, nine u32 LE each. Out: the digest, nine
/// u32 LE, at the start of the buffer. Returns 0 (and writes nothing) for an unknown tag or a value not below p.
/// Tags: NK=1 NULL=2 COMMIT=3 NODE=4 DISC=5, and KEY=6 (wallet side only, see keys.rs).
#[unsafe(no_mangle)]
pub extern "C" fn hash_digests(tag: u32) -> u32 {
    // The statements' tags, and TAG_KEY for deriving notes from a master key (keys.rs).
    if !(TAG_NK..=TAG_DISC).contains(&tag) && tag != keys::TAG_KEY {
        return 0;
    }
    let ok = BUF.with_borrow(|b| {
        let v = words(&b[..8 * D]);
        let a = encode::digest_from_u32(&v[..D].try_into().unwrap())?;
        let c = encode::digest_from_u32(&v[D..].try_into().unwrap())?;
        Some(encode::digest_u32(&hash(tag, &a, &c)))
    });
    let Some(out) = ok else { return 0 };
    BUF.with_borrow_mut(|b| {
        for (i, x) in out.iter().enumerate() {
            b[4 * i..4 * i + 4].copy_from_slice(&x.to_le_bytes());
        }
    });
    1
}

/// limbs(keccak256(first `len` bytes of the buffer)): how the pool turns `abi.encode(...)` into a digest
/// (ctx, extDataHash). Out: nine u32 LE at the start of the buffer. Returns 0 if `len` exceeds the buffer.
#[unsafe(no_mangle)]
pub extern "C" fn keccak_limbs(len: usize) -> u32 {
    let Some(k) = BUF.with_borrow(|b| b.get(..len).map(encode::keccak256)) else { return 0 };
    let out = encode::digest_u32(&encode::limbs(&k));
    BUF.with_borrow_mut(|b| {
        for (i, x) in out.iter().enumerate() {
            b[4 * i..4 * i + 4].copy_from_slice(&x.to_le_bytes());
        }
    });
    1
}

/// keccak256 of the first `len` bytes of the buffer; the 32 bytes at the start of the buffer. Returns 0 if
/// `len` exceeds the buffer. (Function selectors, event topics and transaction hashes in the SDK.)
#[unsafe(no_mangle)]
pub extern "C" fn keccak(len: usize) -> u32 {
    let Some(k) = BUF.with_borrow(|b| b.get(..len).map(encode::keccak256)) else { return 0 };
    BUF.with_borrow_mut(|b| b[..32].copy_from_slice(&k));
    1
}
