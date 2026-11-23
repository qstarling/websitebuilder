package imaging

import (
	"bytes"
	"image"
	"math/rand/v2"
	"runtime"
	"testing"

	xdraw "golang.org/x/image/draw"
)

// The streaming resize must make exactly what x/image/draw's CatmullRom.Scale
// makes, so replacing it changed no variant (and no file name) the store holds.
func TestResizeMatchesXDraw(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	sizes := []struct{ w, h, width int }{
		{400, 300, 100}, {401, 999, 320}, {97, 13, 96}, {2000, 7, 3}, {7, 2000, 3}, {640, 640, 639}, {33, 1, 16},
	}
	for _, size := range sizes {
		src := image.NewRGBA(image.Rect(0, 0, size.w, size.h))
		for i := 0; i < len(src.Pix); i += 4 {
			// Premultiplied: no channel above alpha.
			a := uint8(rng.IntN(256))
			if rng.IntN(3) == 0 {
				a = 255
			}
			for c := range 3 {
				src.Pix[i+c] = uint8(rng.IntN(int(a) + 1))
			}
			src.Pix[i+3] = a
		}
		got := Resize(src, size.width)
		want := image.NewRGBA(got.Rect)
		xdraw.CatmullRom.Scale(want, want.Rect, src, src.Rect, xdraw.Src, nil)
		if !bytes.Equal(got.Pix, want.Pix) {
			t.Errorf("%dx%d to %d wide differs from x/image/draw", size.w, size.h, size.width)
		}
	}
}

// M1: shrinking a tall image used to allocate 32 bytes per source row per
// destination column; now it is the destination plus a few rows.
func TestResizeScratchIsSmall(t *testing.T) {
	src := image.NewRGBA(image.Rect(0, 0, 3000, 3000))
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	Resize(src, 1000)
	runtime.ReadMemStats(&after)
	// x/image/draw needed 1000*3000*32 bytes (96 MB) of scratch here.
	dst := uint64(1000 * 1000 * 4)
	if used := after.TotalAlloc - before.TotalAlloc; used > dst+4<<20 {
		t.Fatalf("Resize allocated %d bytes, want about %d", used, dst)
	}
}
