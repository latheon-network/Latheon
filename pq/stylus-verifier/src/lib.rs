//! A raw Stylus contract around `pq/verifier` (stage 1: size and gas; stage 2: the verifier the registry names).
//!
//! Since stage 2 it has a Solidity ABI: `verifyProof(uint8 statement, uint32[] publicValues, bytes proof)
//! returns (bool)`, the call the pool (`pq/pool`) makes and anyone can make with `eth_call`, for example an
//! auditor checking a disclosure (statement 2) or a receipt (statement 3). Malformed arguments give false;
//! any other function reverts. (Stage 1's raw format, statement | n | values | proof, is gone.)
//! Keccak-256 is the chain's own (`native_keccak256`), not hashed in WebAssembly.
#![no_std]
#![no_main]
#![cfg_attr(feature = "probe-poseidon2", allow(unused))]
extern crate alloc;

use alloc::vec;
use alloc::vec::Vec;
use core::alloc::{GlobalAlloc, Layout};
use latheon_pq_verifier::{Keccak, verify};

#[link(wasm_import_module = "vm_hooks")]
unsafe extern "C" {
    fn read_args(dest: *mut u8);
    fn write_result(data: *const u8, len: usize);
    fn native_keccak256(bytes: *const u8, len: usize, output: *mut u8);
    fn pay_for_memory_grow(pages: u16);
    fn msg_value(value: *mut u8);
}

struct Chain;
impl Keccak for Chain {
    fn hash(&self, data: &[u8]) -> [u8; 32] {
        let mut out = [0u8; 32];
        unsafe { native_keccak256(data.as_ptr(), data.len(), out.as_mut_ptr()) };
        out
    }
}

/// Bump allocator that never frees: one call allocates well under a megabyte.
struct Bump;
static mut NEXT: usize = 0;
static mut END: usize = 0;

unsafe impl GlobalAlloc for Bump {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        unsafe {
            let start = (NEXT + l.align() - 1) & !(l.align() - 1);
            let end = start + l.size();
            if end > END {
                let pages = (end - END).div_ceil(65536);
                pay_for_memory_grow(pages as u16);
                let old = core::arch::wasm32::memory_grow(0, pages);
                if old == usize::MAX {
                    return core::ptr::null_mut();
                }
                if END == 0 {
                    // First call: start at the old end of memory.
                    let base = old * 65536;
                    NEXT = base;
                    END = base + pages * 65536;
                    return self.alloc(l);
                }
                END += pages * 65536;
            }
            NEXT = end;
            start as *mut u8
        }
    }
    unsafe fn dealloc(&self, _: *mut u8, _: Layout) {}
}

#[global_allocator]
static ALLOC: Bump = Bump;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(feature = "probe-poseidon2")]
fn run(input: &[u8]) -> bool {
    use latheon_pq_verifier::field::Fp;
    use latheon_pq_verifier::poseidon2_16::compress;
    let Some(n) = input.get(0..4) else {
        return false;
    };
    let n = u32::from_le_bytes(n.try_into().unwrap());
    let mut d = [Fp::ONE; 8];
    for i in 0..n {
        d = compress(&d, &[Fp::new(i); 8]);
    }
    d[0].canonical() & 1 == 1
}

/// keccak256("verifyProof(uint8,uint32[],bytes)")[..4]
const VERIFY_PROOF: [u8; 4] = [0x19, 0x5c, 0x69, 0x17];

/// A word holding a uint that fits in 8 bytes.
#[cfg(not(feature = "probe-poseidon2"))]
fn small(data: &[u8], at: usize) -> Option<u64> {
    let w = data.get(at..at.checked_add(32)?)?;
    w[..24]
        .iter()
        .all(|&b| b == 0)
        .then(|| u64::from_be_bytes(w[24..].try_into().unwrap()))
}

/// verifyProof(uint8 statement, uint32[] publicValues, bytes proof): None if the arguments are malformed.
#[cfg(not(feature = "probe-poseidon2"))]
fn run(input: &[u8]) -> Option<bool> {
    let a = input.get(4..)?;
    let statement = u8::try_from(small(a, 0)?).ok()?;
    let (pubs_at, proof_at) = (small(a, 32)? as usize, small(a, 64)? as usize);
    let n = small(a, pubs_at)? as usize;
    if n > 64 {
        return None;
    }
    let mut public: Vec<u32> = Vec::with_capacity(n);
    for i in 0..n {
        public.push(u32::try_from(small(a, pubs_at + 32 + 32 * i)?).ok()?);
    }
    let len = small(a, proof_at)? as usize;
    let proof = a.get(proof_at + 32..(proof_at + 32).checked_add(len)?)?;
    Some(verify(statement, &public, proof, &Chain).is_ok())
}

#[unsafe(no_mangle)]
pub extern "C" fn user_entrypoint(len: usize) -> i32 {
    let mut input = vec![0u8; len];
    unsafe { read_args(input.as_mut_ptr()) };
    let mut out = [0u8; 32];
    #[cfg(not(feature = "probe-poseidon2"))]
    {
        // Only verifyProof, and no value: anything else reverts with empty data.
        let mut value = [0u8; 32];
        unsafe { msg_value(value.as_mut_ptr()) };
        if input.get(..4) != Some(&VERIFY_PROOF[..]) || value != [0u8; 32] {
            return 1;
        }
        out[31] = run(&input).unwrap_or(false) as u8;
    }
    #[cfg(feature = "probe-poseidon2")]
    {
        out[31] = run(&input) as u8;
    }
    unsafe { write_result(out.as_ptr(), 32) };
    0
}
