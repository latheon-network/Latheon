//! Stylus host calls and the program's entry point. Build with exactly one of the features `pool`, `registry`,
//! `hybrid`, `hybrid-registry`, `hybrid-router`, `hybrid-pay`.
#[cfg(any(
    all(feature = "pool", any(feature = "registry", feature = "hybrid", feature = "hybrid-registry", feature = "hybrid-router")),
    all(feature = "registry", any(feature = "hybrid", feature = "hybrid-registry", feature = "hybrid-router")),
    all(feature = "hybrid", any(feature = "hybrid-registry", feature = "hybrid-router")),
    all(feature = "hybrid-registry", feature = "hybrid-router"),
    all(feature = "hybrid-pay", any(feature = "pool", feature = "registry", feature = "hybrid", feature = "hybrid-registry", feature = "hybrid-router")),
))]
compile_error!("build one program at a time: --features pool, registry, hybrid, hybrid-registry, hybrid-router or hybrid-pay");

use crate::host::{Address, Host, Word};
use alloc::vec;
use alloc::vec::Vec;
use core::alloc::{GlobalAlloc, Layout};

#[link(wasm_import_module = "vm_hooks")]
unsafe extern "C" {
    fn read_args(dest: *mut u8);
    fn write_result(data: *const u8, len: usize);
    fn native_keccak256(bytes: *const u8, len: usize, output: *mut u8);
    fn pay_for_memory_grow(pages: u16);
    fn storage_load_bytes32(key: *const u8, dest: *mut u8);
    fn storage_cache_bytes32(key: *const u8, value: *const u8);
    fn storage_flush_cache(clear: bool);
    fn msg_sender(sender: *mut u8);
    fn msg_value(value: *mut u8);
    fn msg_reentrant() -> bool;
    fn contract_address(address: *mut u8);
    fn chainid() -> u64;
    fn block_timestamp() -> u64;
    fn account_code_size(address: *const u8) -> usize;
    fn emit_log(data: *const u8, len: usize, topics: usize);
    fn call_contract(
        contract: *const u8,
        calldata: *const u8,
        calldata_len: usize,
        value: *const u8,
        gas: u64,
        return_data_len: *mut usize,
    ) -> u8;
    fn static_call_contract(
        contract: *const u8,
        calldata: *const u8,
        calldata_len: usize,
        gas: u64,
        return_data_len: *mut usize,
    ) -> u8;
    fn read_return_data(dest: *mut u8, offset: usize, size: usize) -> usize;
}

struct Chain;

impl Host for Chain {
    fn load(&mut self, key: &Word) -> Word {
        let mut out = [0u8; 32];
        unsafe { storage_load_bytes32(key.as_ptr(), out.as_mut_ptr()) };
        out
    }
    fn store(&mut self, key: &Word, value: &Word) {
        unsafe { storage_cache_bytes32(key.as_ptr(), value.as_ptr()) }
    }
    fn flush(&mut self) {
        unsafe { storage_flush_cache(false) }
    }
    fn keccak(&self, data: &[u8]) -> Word {
        let mut out = [0u8; 32];
        unsafe { native_keccak256(data.as_ptr(), data.len(), out.as_mut_ptr()) };
        out
    }
    fn sender(&self) -> Address {
        let mut a = [0u8; 20];
        unsafe { msg_sender(a.as_mut_ptr()) };
        a
    }
    fn this(&self) -> Address {
        let mut a = [0u8; 20];
        unsafe { contract_address(a.as_mut_ptr()) };
        a
    }
    fn value(&self) -> Word {
        let mut v = [0u8; 32];
        unsafe { msg_value(v.as_mut_ptr()) };
        v
    }
    fn chain_id(&self) -> u64 {
        unsafe { chainid() }
    }
    fn timestamp(&self) -> u64 {
        unsafe { block_timestamp() }
    }
    fn reentrant(&self) -> bool {
        unsafe { msg_reentrant() }
    }
    fn has_code(&self, a: &Address) -> bool {
        unsafe { account_code_size(a.as_ptr()) > 0 }
    }
    fn log(&mut self, topics: &[Word], data: &[u8]) {
        let mut buf = Vec::with_capacity(32 * topics.len() + data.len());
        topics.iter().for_each(|t| buf.extend(t));
        buf.extend(data);
        unsafe { emit_log(buf.as_ptr(), buf.len(), topics.len()) }
    }
    fn pay(&mut self, to: &Address, value: &Word, gas: u64) -> bool {
        let mut ret_len = 0usize;
        // No return data is read, so none is copied.
        unsafe {
            call_contract(
                to.as_ptr(),
                [].as_ptr(),
                0,
                value.as_ptr(),
                gas,
                &mut ret_len,
            ) == 0
        }
    }
    fn static_call(&mut self, to: &Address, data: &[u8]) -> Option<Vec<u8>> {
        let mut ret_len = 0usize;
        let status = unsafe {
            static_call_contract(
                to.as_ptr(),
                data.as_ptr(),
                data.len(),
                u64::MAX,
                &mut ret_len,
            )
        };
        if status != 0 || ret_len > 4096 {
            return None;
        }
        let mut out = vec![0u8; ret_len];
        unsafe { read_return_data(out.as_mut_ptr(), 0, ret_len) };
        Some(out)
    }
    fn call(&mut self, to: &Address, value: &Word, data: &[u8]) -> Result<Vec<u8>, Vec<u8>> {
        let mut ret_len = 0usize;
        let status = unsafe {
            call_contract(to.as_ptr(), data.as_ptr(), data.len(), value.as_ptr(), u64::MAX, &mut ret_len)
        };
        let mut out = vec![0u8; if ret_len > crate::host::MAX_RETURN { 0 } else { ret_len }];
        if !out.is_empty() {
            unsafe { read_return_data(out.as_mut_ptr(), 0, out.len()) };
        }
        if status == 0 { Ok(out) } else { Err(out) }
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

#[unsafe(no_mangle)]
pub extern "C" fn user_entrypoint(len: usize) -> i32 {
    let mut input = vec![0u8; len];
    unsafe { read_args(input.as_mut_ptr()) };
    #[cfg(feature = "pool")]
    let r = crate::pool::run(&mut Chain, &input);
    #[cfg(feature = "registry")]
    let r = crate::registry::run(&mut Chain, &input);
    #[cfg(feature = "hybrid")]
    let r = crate::hybrid::run(&mut Chain, &input);
    #[cfg(feature = "hybrid-registry")]
    let r = crate::hybrid_registry::run(&mut Chain, &input);
    #[cfg(feature = "hybrid-router")]
    let r = crate::hybrid_router::run(&mut Chain, &input);
    #[cfg(feature = "hybrid-pay")]
    let r = crate::hybrid_pay::run(&mut Chain, &input);
    match r {
        Ok(out) => {
            unsafe { write_result(out.as_ptr(), out.len()) };
            0
        }
        Err(out) => {
            unsafe { write_result(out.as_ptr(), out.len()) };
            1
        }
    }
}
