//! A raw Stylus contract around `pq/verifier`, for size and gas measurement only (stage 1).
//!
//! Calldata: statement (1 byte) | number of public values (u16 LE) | public values (u32 LE each) | LPQ1 proof.
//! Returns one 32-byte word: 1 if the proof is valid, 0 otherwise. Stage 2 gives the pool a Solidity ABI.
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
    let Some(n) = input.get(0..4) else { return false };
    let n = u32::from_le_bytes(n.try_into().unwrap());
    let mut d = [Fp::ONE; 8];
    for i in 0..n {
        d = compress(&d, &[Fp::new(i); 8]);
    }
    d[0].canonical() & 1 == 1
}

#[cfg(not(feature = "probe-poseidon2"))]
fn run(input: &[u8]) -> bool {
    let (Some(&statement), Some(n)) = (input.first(), input.get(1..3)) else { return false };
    let n = u16::from_le_bytes([n[0], n[1]]) as usize;
    let Some(pubs) = input.get(3..3 + 4 * n) else { return false };
    let public: Vec<u32> = pubs.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect();
    verify(statement, &public, &input[3 + 4 * n..], &Chain).is_ok()
}

#[unsafe(no_mangle)]
pub extern "C" fn user_entrypoint(len: usize) -> i32 {
    let mut input = vec![0u8; len];
    unsafe { read_args(input.as_mut_ptr()) };
    let mut out = [0u8; 32];
    out[31] = run(&input) as u8;
    unsafe { write_result(out.as_ptr(), 32) };
    0
}
