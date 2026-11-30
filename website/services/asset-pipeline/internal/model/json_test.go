package model

import (
	"errors"
	"runtime"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

// allocated is how many bytes f allocates.
func allocated(f func()) uint64 {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	f()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

// manyNodes is a .gltf of n empty nodes: n+3 objects and arrays, each node
// the costliest thing to decode for its size.
func manyNodes(n int) []byte {
	return []byte(`{"asset":{"version":"2.0"},"nodes":[` + strings.TrimSuffix(strings.Repeat("{},", n), ",") + `]}`)
}

// The JSON is bounded before it is decoded: a file of empty nodes just under
// the container cap is the worst case, and one over it costs almost nothing.
func TestCheckBoundsDecodingMemory(t *testing.T) {
	limits := DefaultLimits
	under := manyNodes(limits.MaxJSONContainers - 3)
	var err error
	n := allocated(func() { _, err = Check(under, limits) })
	t.Logf("%d empty nodes: %d MB allocated", limits.MaxJSONContainers-3, n>>20)
	if n > 256<<20 || !errors.Is(err, ErrTooComplex) {
		t.Errorf("under the cap: %d MB allocated, %v", n>>20, err)
	}
	over := manyNodes(limits.MaxJSONContainers)
	if n := allocated(func() { _, err = Check(over, limits) }); n > 1<<20 || !strings.Contains(fmtErr(err), "objects and arrays") {
		t.Errorf("over the cap: %d KB allocated, %v", n>>10, err)
	}
	long := []byte(`{"asset":{"version":"2.0","generator":"` + strings.Repeat("x", limits.MaxJSONBytes) + `"}}`)
	if n := allocated(func() { _, err = Check(long, limits) }); n > 1<<20 || !strings.Contains(fmtErr(err), "JSON is larger") {
		t.Errorf("long JSON: %d KB allocated, %v", n>>10, err)
	}
}

// Embedded data does not count towards MaxJSONBytes.
func TestCheckAcceptsLargeEmbeddedData(t *testing.T) {
	data := modeltest.JSON(t, modeltest.Sphere(t, 300))
	if len(data) <= DefaultLimits.MaxJSONBytes {
		t.Fatalf("the model is only %d bytes", len(data))
	}
	if _, err := Check(data, DefaultLimits); err != nil {
		t.Fatal(err)
	}
}
