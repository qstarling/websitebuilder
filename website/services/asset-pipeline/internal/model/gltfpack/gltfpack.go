// Package gltfpack runs gltfpack, meshoptimizer's glTF optimiser, compiled to
// WebAssembly (WASI preview1) and run by wazero, so the service still builds
// with plain `go build` and a hostile model that trips a bug in gltfpack can
// only reach the module's own linear memory.
//
// Each run gets a fresh module instance with:
//   - a memory cap (Limits.MemoryPages), past which allocation fails;
//   - a deadline (Limits.Timeout), at which wazero stops the module;
//   - one folder, a new temporary one holding the input and output files,
//     as its whole filesystem;
//   - no environment, network, clock or randomness (the module imports none).
//
// Accepted risk: writes inside the run's folder are not capped. Only the
// output is (Limits.MaxOutputBytes, when it is read back). A module that a
// model had taken over could keep writing files until its deadline: at most
// the disk's write speed times Limits.Timeout, for each run at once. Operators
// should point TMPDIR at a size-limited filesystem, such as a tmpfs mounted
// with size=, or a volume of its own. The folder is removed after every run,
// whether it succeeded or not.
//
// gltfpack.wasm is built by scripts/build-gltfpack.sh from meshoptimizer v1.3
// (commit 9e1f07b159d3cb777f1c67ed31fc11fd117986f4) with wasi-sdk 32, and is
// distributed under the MIT licence in LICENSE.md next to it. The checksum
// test pins its SHA-256.
package gltfpack

import (
	"bytes"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
	"github.com/tetratelabs/wazero/sys"
)

//go:embed gltfpack.wasm
var module []byte

// Module is the embedded gltfpack.wasm.
func Module() []byte { return module }

// Version is the meshoptimizer release the module is built from.
const Version = "1.3"

// PageSize is the size of a Wasm memory page.
const PageSize = 64 << 10

var (
	// ErrTimeout means gltfpack did not finish within Limits.Timeout.
	ErrTimeout = errors.New("gltfpack took too long")
	// ErrMemory means gltfpack ran out of the memory Limits.MemoryPages allows.
	ErrMemory = errors.New("gltfpack ran out of memory")
	// ErrFailed means gltfpack exited with an error or trapped.
	ErrFailed = errors.New("gltfpack failed")
)

// Limits bound one run.
type Limits struct {
	// MemoryPages caps the module's linear memory, in 64 KiB pages.
	MemoryPages uint32
	// Timeout is how long one run may take.
	Timeout time.Duration
	// MaxOutputBytes caps the size of the file gltfpack writes.
	MaxOutputBytes int64
}

// DefaultLimits fit the largest model the validator accepts: a 56 MB GLB of
// 2M triangles and 1M vertices, simplified by half, needs between 320 and
// 384 MB and takes 30 seconds; a 27 MB GLB of 1M triangles runs in 128 MB in
// about 7 seconds.
var DefaultLimits = Limits{MemoryPages: 512 << 20 / PageSize, Timeout: 2 * time.Minute, MaxOutputBytes: 100 << 20}

// MemoryBytes is the memory cap in bytes.
func (l Limits) MemoryBytes() int64 { return int64(l.MemoryPages) * PageSize }

// cache keeps the compiled module for the life of the process, so every Packer
// after the first starts without compiling it again.
var cache = wazero.NewCompilationCache()

// Packer runs gltfpack. It is safe for concurrent use; each call to Pack gets
// its own module instance.
type Packer struct {
	runtime  wazero.Runtime
	compiled wazero.CompiledModule
	limits   Limits
}

// New compiles the module under limits.
func New(ctx context.Context, limits Limits) (*Packer, error) {
	if limits.MemoryPages == 0 || limits.Timeout <= 0 || limits.MaxOutputBytes <= 0 {
		return nil, errors.New("gltfpack limits must be positive")
	}
	cfg := wazero.NewRuntimeConfig().
		WithCompilationCache(cache).
		WithMemoryLimitPages(limits.MemoryPages).
		WithCloseOnContextDone(true)
	rt := wazero.NewRuntimeWithConfig(ctx, cfg)
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, rt); err != nil {
		_ = rt.Close(ctx)
		return nil, err
	}
	compiled, err := rt.CompileModule(ctx, module)
	if err != nil {
		_ = rt.Close(ctx)
		return nil, fmt.Errorf("compiling gltfpack: %w", err)
	}
	return &Packer{runtime: rt, compiled: compiled, limits: limits}, nil
}

// Limits are the packer's limits.
func (p *Packer) Limits() Limits { return p.limits }

// Close releases the runtime.
func (p *Packer) Close(ctx context.Context) error { return p.runtime.Close(ctx) }

// Pack runs gltfpack on a GLB with the given options (for example "-cc") and
// returns the GLB it writes.
func (p *Packer) Pack(ctx context.Context, glb []byte, options ...string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "pb-gltfpack-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "in.glb"), glb, 0o600); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, p.limits.Timeout)
	defer cancel()
	args := append([]string{"gltfpack", "-i", "/job/in.glb", "-o", "/job/out.glb"}, options...)
	if err := p.run(ctx, dir, args); err != nil {
		return nil, err
	}
	return readOutput(filepath.Join(dir, "out.glb"), p.limits.MaxOutputBytes)
}

func (p *Packer) run(ctx context.Context, dir string, args []string) error {
	log := &boundedBuffer{max: 8 << 10}
	cfg := wazero.NewModuleConfig().
		WithName(""). // anonymous, so runs can overlap
		WithArgs(args...).
		WithStdout(log).
		WithStderr(log).
		WithFSConfig(wazero.NewFSConfig().WithDirMount(dir, "/job")).
		WithStartFunctions() // _start is called below, to see the memory after a failure
	mod, err := p.runtime.InstantiateModule(ctx, p.compiled, cfg)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrFailed, err)
	}
	defer mod.Close(context.WithoutCancel(ctx))
	_, err = mod.ExportedFunction("_start").Call(ctx)
	var exit *sys.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 0 {
		err = nil
	}
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return fmt.Errorf("%w (the limit is %s)", ErrTimeout, p.limits.Timeout)
	case outOfMemory(log.String(), memorySize(mod), p.limits.MemoryBytes()):
		return fmt.Errorf("%w (the limit is %d MB)", ErrMemory, p.limits.MemoryBytes()>>20)
	case ctx.Err() != nil:
		return ctx.Err()
	}
	return fmt.Errorf("%w: %s", ErrFailed, failure(err, log.String()))
}

// outOfMemory reports whether a failed run ran out of memory: C++ code
// reports a failed allocation as bad_alloc (which aborts, as the module has no
// exceptions), even when the memory is some way short of its cap because the
// allocation was large; C code may run until the memory is within 1 MB of it.
func outOfMemory(log string, used, limit int64) bool {
	return strings.Contains(log, "bad_alloc") || strings.Contains(log, "out of memory") || used+1<<20 >= limit
}

func memorySize(mod api.Module) int64 {
	if mem := mod.Memory(); mem != nil {
		return int64(mem.Size())
	}
	return 0
}

// failure is the last line gltfpack printed, which is its error message, or
// err when it printed nothing.
func failure(err error, log string) string {
	lines := strings.Split(strings.TrimSpace(log), "\n")
	if last := strings.TrimSpace(lines[len(lines)-1]); last != "" {
		return last
	}
	return err.Error()
}

func readOutput(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("%w: it wrote no output", ErrFailed)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: its output is larger than %d MB", ErrFailed, limit>>20)
	}
	return data, nil
}

// boundedBuffer keeps the first max bytes written to it and drops the rest.
type boundedBuffer struct {
	bytes.Buffer
	max int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if room := b.max - b.Len(); room > 0 {
		b.Buffer.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}
