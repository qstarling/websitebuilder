package gltfpack

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

// moduleSHA256 is the SHA-256 of gltfpack.wasm as scripts/build-gltfpack.sh
// builds it. Change it only together with the module, and record the new build
// in the README's provenance section.
const moduleSHA256 = "f39ae7c20d4bebe4118d6c6cf78a3656a7752d8c8ede46115b61a784e6eae7df"

func TestEmbeddedModuleChecksum(t *testing.T) {
	sum := sha256.Sum256(Module())
	if got := hex.EncodeToString(sum[:]); got != moduleSHA256 {
		t.Fatalf("gltfpack.wasm has SHA-256 %s, want %s", got, moduleSHA256)
	}
	licence, err := os.ReadFile("LICENSE.md")
	if err != nil || !bytes.Contains(licence, []byte("MIT License")) {
		t.Fatalf("the MIT licence must ship next to the module: %v", err)
	}
}

func newPacker(t *testing.T, limits Limits) *Packer {
	t.Helper()
	p, err := New(context.Background(), limits)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Close(context.Background()) })
	return p
}

func TestPackCompressesGeometry(t *testing.T) {
	p := newPacker(t, DefaultLimits)
	in := modeltest.GLB(t, modeltest.Sphere(t, 32))
	out, err := p.Pack(context.Background(), in, "-cc")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(out, []byte("glTF")) || len(out) >= len(in) {
		t.Fatalf("output: %d bytes from %d, starts %q", len(out), len(in), out[:min(4, len(out))])
	}
	for _, ext := range []string{"EXT_meshopt_compression", "KHR_mesh_quantization"} {
		if !bytes.Contains(out, []byte(ext)) {
			t.Errorf("output does not use %s", ext)
		}
	}
}

func TestPackRunsSideBySide(t *testing.T) {
	p := newPacker(t, DefaultLimits)
	in := modeltest.GLB(t, modeltest.Sphere(t, 16))
	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Go(func() { _, errs[i] = p.Pack(context.Background(), in, "-c") })
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		t.Fatal(err)
	}
}

func TestPackReportsBadInput(t *testing.T) {
	p := newPacker(t, DefaultLimits)
	_, err := p.Pack(context.Background(), []byte("glTF\x02\x00\x00\x00garbage"))
	t.Log(err)
	if !errors.Is(err, ErrFailed) {
		t.Fatalf("got %v, want ErrFailed", err)
	}
}

func TestPackTimeout(t *testing.T) {
	limits := DefaultLimits
	limits.Timeout = 5 * time.Millisecond
	p := newPacker(t, limits)
	in := modeltest.GLB(t, modeltest.Sphere(t, 400)) // 320k triangles
	start := time.Now()
	_, err := p.Pack(context.Background(), in, "-cc", "-si", "0.5")
	t.Log(err)
	if !errors.Is(err, ErrTimeout) {
		t.Fatalf("got %v, want ErrTimeout", err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the run was stopped after %s", took)
	}
}

func TestPackMemoryLimit(t *testing.T) {
	limits := DefaultLimits
	limits.MemoryPages = 64 // 4 MB: the module itself needs about 1.1
	p := newPacker(t, limits)
	in := modeltest.GLB(t, modeltest.Sphere(t, 200))
	_, err := p.Pack(context.Background(), in, "-cc")
	t.Log(err)
	if !errors.Is(err, ErrMemory) {
		t.Fatalf("got %v, want ErrMemory", err)
	}
}

// A large allocation fails well short of the cap, as libc++'s bad_alloc,
// which is running out of memory too.
func TestOutOfMemory(t *testing.T) {
	const limit = 64 << 20
	for _, tc := range []struct {
		log  string
		used int64
		want bool
	}{
		{"libc++abi: bad_alloc was thrown in -fno-exceptions mode", 20 << 20, true},
		{"Error: out of memory", 20 << 20, true},
		{"", limit - 1<<10, true},
		{"Error loading /job/in.glb: data", 20 << 20, false},
	} {
		if got := outOfMemory(tc.log, tc.used, limit); got != tc.want {
			t.Errorf("%q at %d: %v", tc.log, tc.used, got)
		}
	}
}

func TestPackOutputLimit(t *testing.T) {
	limits := DefaultLimits
	limits.MaxOutputBytes = 1 << 10
	p := newPacker(t, limits)
	if _, err := p.Pack(context.Background(), modeltest.GLB(t, modeltest.Sphere(t, 32))); !errors.Is(err, ErrFailed) {
		t.Fatalf("got %v, want ErrFailed", err)
	}
}

func TestNewRefusesZeroLimits(t *testing.T) {
	if _, err := New(context.Background(), Limits{}); err == nil {
		t.Fatal("zero limits accepted")
	}
}
