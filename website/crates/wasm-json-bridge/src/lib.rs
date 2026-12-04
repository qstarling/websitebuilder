//! The raw WebAssembly exports every crate built for the editor shares, so the unsafe part is
//! written once. The host (packages/layout) writes a UTF-8 JSON request into memory it got from
//! `pb_alloc`, then calls `pb_invoke`, which consumes (frees) the request and returns the
//! response's length in bytes. The response starts at `pb_output_ptr()` and stays valid until
//! the next `pb_invoke`.
//!
//! A crate exports them with `wasm_json_bridge::export_json_api!(crate::api::invoke);`, where
//! `invoke` takes the request bytes and returns the response JSON.

#[doc(hidden)]
pub use std::cell::RefCell;

/// Defines `pb_alloc`, `pb_invoke` and `pb_output_ptr`, answering requests with `$invoke`.
#[macro_export]
macro_rules! export_json_api {
    ($invoke:path) => {
        ::std::thread_local! {
            static OUTPUT: $crate::RefCell<::std::vec::Vec<u8>> = const { $crate::RefCell::new(::std::vec::Vec::new()) };
        }

        /// Allocates `len` bytes for the host to write a request into. [`pb_invoke`] frees them.
        #[no_mangle]
        pub extern "C" fn pb_alloc(len: usize) -> *mut u8 {
            let mut buffer = ::std::vec::Vec::<u8>::with_capacity(len);
            let ptr = buffer.as_mut_ptr();
            ::std::mem::forget(buffer);
            ptr
        }

        /// Handles the request in `ptr[..len]` and frees it. Returns the response length.
        ///
        /// # Safety
        /// `ptr` must come from `pb_alloc(len)` with `len` initialised bytes, and is consumed.
        #[no_mangle]
        pub unsafe extern "C" fn pb_invoke(ptr: *mut u8, len: usize) -> usize {
            let input = ::std::vec::Vec::from_raw_parts(ptr, len, len);
            let output: ::std::string::String = $invoke(&input);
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
    };
}
