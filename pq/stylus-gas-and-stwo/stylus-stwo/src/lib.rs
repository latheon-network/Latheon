//! Latheon PQ stage 0: Stwo (Circle STARK, Blake2s) verifier as a Stylus contract.
//! Measurement probe only: Stwo 2.3 proofs are not zero-knowledge. Not for real funds.
#![cfg_attr(not(any(test, feature = "export-abi")), no_main)]
extern crate alloc;

use stylus_sdk::abi::Bytes;
use stylus_sdk::prelude::*;

#[storage]
#[entrypoint]
pub struct StwoVerifier {}

#[public]
impl StwoVerifier {
    pub fn verify(&self, params: u8, proof: Bytes) -> bool {
        let Some(p) = stwoprobe::PARAM_SETS.get(params as usize) else { return false };
        let Ok(proof) = postcard::from_bytes(&proof) else { return false };
        stwoprobe::verify_proof(p, proof)
    }
}
