// Stubs linked into the WASI build of gltfpack (scripts/build-gltfpack.sh).
//
// wasi-sdk's libc++ is built without exceptions, and wazero does not run the
// Wasm exception-handling proposal, so a C++ throw (in practice only
// std::bad_alloc, when the module's memory limit is reached) aborts instead.
// abort() is a Wasm trap, which the Go side reports as a failed run.
//
// Unlike upstream's gltf/wasistubs.cpp, nothing here renames WASI imports: the
// module imports the standard wasi_snapshot_preview1 functions, so wazero's
// implementation of them can run it.
#include <stddef.h>
#include <stdlib.h>

extern "C" void __cxa_throw(void*, void*, void*)
{
	abort();
}

extern "C" void* __cxa_allocate_exception(size_t)
{
	abort();
}
