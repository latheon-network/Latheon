//! Latheon PQ stage 0, Stwo probe (Circle STARK over M31).
//!
//! Same hashing load as the Plonky3 withdraw probe: 22 Poseidon2-shaped permutations
//! (width 16, x^5 S-box, 4+4 full rounds, 14 partial rounds), one per row, 32 rows.
//! The permutation uses placeholder round constants: cost and proof size do not depend on
//! their values. Merkle-link and nullifier wiring constraints are NOT included, so this is a
//! lower bound on Stwo's cost for the full statement.
//!
//! Stwo 2.3 has no zero-knowledge mode (no trace masking, unsalted Merkle leaves). Proofs
//! below would reveal information about the witness. Measurement only.
#![cfg_attr(feature = "prover", feature(portable_simd))]
#![cfg_attr(not(feature = "prover"), no_std)]
extern crate alloc;

mod air;
pub use air::*;

#[cfg(feature = "prover")]
mod prover;
#[cfg(feature = "prover")]
pub use prover::*;
