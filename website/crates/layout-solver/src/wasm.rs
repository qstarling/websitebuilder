//! The raw WebAssembly exports. The host (packages/layout) writes a UTF-8 JSON request
//! into memory it got from `pb_alloc`, calls `pb_invoke`, then reads the response from
//! `pb_output_ptr`/`pb_output_len`. The response stays valid until the next call.

use std::cell::RefCell;

thread_local! {
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Allocates `len` bytes for the host to write a request into.
#[no_mangle]
pub extern "C" fn pb_alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len);
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// Frees memory from [`pb_alloc`].
///
/// # Safety
/// `ptr` and `len` must come from one earlier `pb_alloc(len)` call, freed once.
#[no_mangle]
pub unsafe extern "C" fn pb_dealloc(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len));
}

/// Handles the request in `ptr[..len]` and frees it. Returns the response length.
///
/// # Safety
/// `ptr` must come from `pb_alloc(len)` with `len` initialised bytes, and is consumed.
#[no_mangle]
pub unsafe extern "C" fn pb_invoke(ptr: *mut u8, len: usize) -> usize {
    let input = Vec::from_raw_parts(ptr, len, len);
    let output = crate::api::invoke(&input);
    OUTPUT.with(|cell| {
        let mut buffer = cell.borrow_mut();
        *buffer = output.into_bytes();
        buffer.len()
    })
}

/// Where the last response starts.
#[no_mangle]
pub extern "C" fn pb_output_ptr() -> *const u8 {
    OUTPUT.with(|cell| cell.borrow().as_ptr())
}
