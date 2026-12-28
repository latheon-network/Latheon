//! What the programs need from the chain. `wasm.rs` implements it with Stylus host calls; the tests implement
//! it with a small in-memory chain (`tests/common/mod.rs`).
use alloc::vec::Vec;

pub type Address = [u8; 20];
pub type Word = [u8; 32];

pub trait Host {
    fn load(&mut self, key: &Word) -> Word;
    /// Writes go to a cache; `flush` writes them through. The programs flush before every outgoing call and
    /// before they return.
    fn store(&mut self, key: &Word, value: &Word);
    fn flush(&mut self);
    fn keccak(&self, data: &[u8]) -> Word;
    fn sender(&self) -> Address;
    fn this(&self) -> Address;
    /// msg.value, big-endian.
    fn value(&self) -> Word;
    fn chain_id(&self) -> u64;
    fn timestamp(&self) -> u64;
    /// True when this call re-enters the program (it is already on the call stack).
    fn reentrant(&self) -> bool;
    /// True if `a` has code (an EOA has none).
    fn has_code(&self, a: &Address) -> bool;
    fn log(&mut self, topics: &[Word], data: &[u8]);
    /// A call that sends `value` (big-endian) with at most `gas` gas and copies no return data.
    fn pay(&mut self, to: &Address, value: &Word, gas: u64) -> bool;
    /// A static call; the return data on success.
    fn static_call(&mut self, to: &Address, data: &[u8]) -> Option<Vec<u8>>;
    /// A call that sends `value` with all the gas it may; the return data on success, the revert data (at most
    /// MAX_RETURN bytes, else empty) on failure.
    fn call(&mut self, to: &Address, value: &Word, data: &[u8]) -> Result<Vec<u8>, Vec<u8>>;
}

/// Longest return or revert data a program copies back from a call.
pub const MAX_RETURN: usize = 4096;
