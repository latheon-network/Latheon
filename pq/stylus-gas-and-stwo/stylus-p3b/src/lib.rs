//! Stylus wrapper around pq/spike-plonky3's verifier (DEFAULT parameters). Gas measurement only.
#![cfg_attr(not(any(test, feature = "export-abi")), no_main)]
extern crate alloc;
use alloc::vec::Vec;
use p3_field::PrimeCharacteristicRing;
use stylus_sdk::abi::Bytes;
use stylus_sdk::prelude::*;

#[storage]
#[entrypoint]
pub struct PqVerifierB {}

#[public]
impl PqVerifierB {
    pub fn verify(&self, _params: u8, proof: Bytes, pv: Vec<u32>) -> bool {
        if pv.iter().any(|&x| x >= 0x7f00_0001) {
            return false;
        }
        let public: Vec<latheon_pq_spike::air::F> = pv.iter().map(|&x| latheon_pq_spike::air::F::from_u32(x)).collect();
        latheon_pq_spike::check(latheon_pq_spike::DEFAULT, &proof, &public)
    }
}
