//! Stage 2 of the post-quantum Latheon generation: the pool and the verifier registry, as raw Stylus programs
//! (no SDK), with the logic behind a `Host` trait so the same code runs in native tests.
//!
//! Not reviewed, not audited, not deployed, not for real funds.
#![cfg_attr(target_arch = "wasm32", no_std)]
extern crate alloc;

pub mod abi;
pub mod hash;
pub mod host;
pub mod pool;
pub mod registry;

#[cfg(all(target_arch = "wasm32", any(feature = "pool", feature = "registry")))]
mod wasm;
