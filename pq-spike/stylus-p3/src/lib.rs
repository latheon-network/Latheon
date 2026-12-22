//! Latheon PQ stage 0: Plonky3 withdraw-proof verifier as a Stylus contract.
//! Measurement probe only. Not audited, not for real funds.
#![cfg_attr(not(any(test, feature = "export-abi")), no_main)]
extern crate alloc;

use alloc::vec::Vec;
use stylus_sdk::abi::Bytes;
use stylus_sdk::prelude::*;

#[storage]
#[entrypoint]
pub struct PqVerifier {}

#[public]
impl PqVerifier {
    /// params: index into p3probe::PARAM_SETS. pv: the 31 public values (root, nullifier, ctx, extDataHash).
    pub fn verify(&self, params: u8, proof: Bytes, pv: Vec<u32>) -> bool {
        let Some(p) = p3probe::PARAM_SETS.get(params as usize) else { return false };
        if pv.len() != p3probe::NUM_PV || pv.iter().any(|&x| x >= p3probe::field_size_check()) {
            return false;
        }
        let Ok(proof) = postcard::from_bytes::<p3probe::Proof>(&proof) else { return false };
        p3probe::verify(p, &proof, &p3probe::pv_from_u32(&pv))
    }
}
