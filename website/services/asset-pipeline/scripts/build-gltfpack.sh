#!/usr/bin/env bash
# Builds internal/model/gltfpack/gltfpack.wasm: gltfpack from meshoptimizer
# v1.3, compiled with wasi-sdk 32 into a plain WASI preview1 command, which
# wazero runs. The Go build only embeds the result; run this to rebuild it, then
# update the checksum in internal/model/gltfpack/gltfpack_test.go and the
# provenance section of the service's README.
#
# Why not the .wasm in the gltfpack npm package: it is a library, not a command,
# and imports two renamed WASI functions (path_open32, fd_seek32) that only its
# own JavaScript host provides.
#
# Usage: scripts/build-gltfpack.sh [work-dir]   (default: a new temporary folder)
set -euo pipefail

MESHOPT_TAG=v1.3
MESHOPT_COMMIT=9e1f07b159d3cb777f1c67ed31fc11fd117986f4
WASI_SDK_VERSION=32
WASI_SDK_SHA256=55fc523ebfbc98f69d1034fcfcb83d1ff5610cd9ab7eceef6cd097a30ba4ef93

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/../internal/model/gltfpack/gltfpack.wasm"
work="${1:-$(mktemp -d)}"
mkdir -p "$work"
cd "$work"

if [ ! -d meshoptimizer ]; then
	git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$MESHOPT_TAG" https://github.com/zeux/meshoptimizer meshoptimizer
fi
got="$(git -C meshoptimizer rev-parse HEAD)"
if [ "$got" != "$MESHOPT_COMMIT" ]; then
	echo "meshoptimizer $MESHOPT_TAG is $got, expected $MESHOPT_COMMIT" >&2
	exit 1
fi

sdk="wasi-sdk-$WASI_SDK_VERSION.0-x86_64-linux"
if [ ! -d "$sdk" ]; then
	curl -sSfLo wasi-sdk.tar.gz \
		"https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-$WASI_SDK_VERSION/$sdk.tar.gz"
	echo "$WASI_SDK_SHA256  wasi-sdk.tar.gz" | sha256sum -c --quiet
	tar xzf wasi-sdk.tar.gz
fi

# Upstream's gltf/library.wasm flags, as a command (_start) instead of a
# library, without wasistubs.cpp's renamed imports, and with a 1 MB stack for
# deep node hierarchies. -mcpu=mvp plus bulk memory and sign extension keeps to
# features every wazero release runs.
sources=(meshoptimizer/src/*.cpp)
for f in meshoptimizer/gltf/*.cpp; do
	[ "$(basename "$f")" = wasistubs.cpp ] || sources+=("$f")
done
"$sdk/bin/clang++" \
	--target=wasm32-wasip1 --sysroot="$sdk/share/wasi-sysroot" \
	-std=c++11 -Os -DNDEBUG -Wall -Wno-deprecated -fno-exceptions \
	-mcpu=mvp -mbulk-memory -msign-ext -mmutable-globals \
	"${sources[@]}" "$here/gltfpack-stubs.cpp" \
	-Wl,-z,stack-size=1048576 -Wl,-s \
	-o gltfpack.wasm

cp gltfpack.wasm "$out"
cp meshoptimizer/LICENSE.md "$(dirname "$out")/LICENSE.md"
sha256sum "$out"
