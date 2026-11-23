package imaging

import (
	"image"
	"math"

	xdraw "golang.org/x/image/draw"
)

// Resize scales img to width, keeping its aspect ratio, with a Catmull-Rom
// filter. It never enlarges: a width at or above the image's returns img.
//
// The result is bit for bit what golang.org/x/image/draw's CatmullRom.Scale
// makes, but without its scratch buffer of 32 bytes for every source row times
// every destination column: shrinking a 7000x7000 image to 2560 wide took 573 MB
// there. Here each source row is filtered horizontally when the vertical pass
// first needs it and kept only while it does, so the scratch is a few rows.
func Resize(img *image.RGBA, width int) *image.RGBA {
	b := img.Bounds()
	if width >= b.Dx() {
		return img
	}
	height := ScaledHeight(b.Dx(), b.Dy(), width)
	dst := image.NewRGBA(image.Rect(0, 0, width, height))
	scale(dst, img)
	return dst
}

// ScaledHeight is the height of a w x h image scaled to width, rounded, at least 1.
func ScaledHeight(w, h, width int) int {
	return max(1, (h*width+w/2)/w)
}

type contrib struct {
	coord  int
	weight float64
}

// span is one destination column's (or row's) source pixels: contribs[i:j].
type span struct {
	i, j           int
	invTotalWeight float64
}

type distrib struct {
	spans    []span
	contribs []contrib
}

// newDistrib spreads sw source pixels over dw destination pixels the way
// x/image/draw's kernel scaler does, so the arithmetic, and the result, match it.
func newDistrib(dw, sw int) distrib {
	kernel := xdraw.CatmullRom
	scale := float64(sw) / float64(dw)
	halfWidth, argScale := kernel.Support, 1.0
	if scale > 1 {
		halfWidth *= scale
		argScale = 1 / scale
	}
	d := distrib{spans: make([]span, dw)}
	for x := range dw {
		center := float64((float64(x)+0.5)*scale) - 0.5
		lo := max(0, int(math.Floor(center-halfWidth)))
		hi := max(lo, min(sw, int(math.Ceil(center+halfWidth))))
		total := 0.0
		start := len(d.contribs)
		for coord := lo; coord < hi; coord++ {
			t := math.Abs((center - float64(coord)) * argScale)
			if t >= kernel.Support {
				continue
			}
			w := kernel.At(t)
			if w == 0 {
				continue
			}
			total += w
			d.contribs = append(d.contribs, contrib{coord, w})
		}
		d.spans[x] = span{i: start, j: len(d.contribs), invTotalWeight: 1 / total}
	}
	return d
}

// scale fills dst with src resampled to dst's size. Both have their origin at 0,0.
func scale(dst, src *image.RGBA) {
	dw, dh := dst.Rect.Dx(), dst.Rect.Dy()
	sw, sh := src.Rect.Dx(), src.Rect.Dy()
	horizontal := newDistrib(dw, sw)
	vertical := newDistrib(dh, sh)

	// The rows one destination row reads are a window that only moves down, so
	// a ring of the widest window's size holds every row still needed.
	window := 1
	for _, s := range vertical.spans {
		if s.j > s.i {
			window = max(window, vertical.contribs[s.j-1].coord-vertical.contribs[s.i].coord+1)
		}
	}
	ring := make([][4]float64, window*dw)
	next := 0 // the next source row to filter horizontally

	for dy, s := range vertical.spans {
		if s.j == s.i {
			continue
		}
		for last := vertical.contribs[s.j-1].coord; next <= last; next++ {
			row := ring[(next%window)*dw:][:dw]
			pix := src.Pix[next*src.Stride:]
			for dx, h := range horizontal.spans {
				var pr, pg, pb, pa float64
				for _, c := range horizontal.contribs[h.i:h.j] {
					p := pix[c.coord*4:]
					pr += float64(float64(uint32(p[0])*0x101) * c.weight)
					pg += float64(float64(uint32(p[1])*0x101) * c.weight)
					pb += float64(float64(uint32(p[2])*0x101) * c.weight)
					pa += float64(float64(uint32(p[3])*0x101) * c.weight)
				}
				f := h.invTotalWeight / 0xffff
				row[dx] = [4]float64{pr * f, pg * f, pb * f, pa * f}
			}
		}
		out := dst.Pix[dy*dst.Stride:]
		for dx := range dw {
			var pr, pg, pb, pa float64
			for _, c := range vertical.contribs[s.i:s.j] {
				p := &ring[(c.coord%window)*dw+dx]
				pr += float64(p[0] * c.weight)
				pg += float64(p[1] * c.weight)
				pb += float64(p[2] * c.weight)
				pa += float64(p[3] * c.weight)
			}
			pr, pg, pb = min(pr, pa), min(pg, pa), min(pb, pa)
			o := out[dx*4:]
			o[0] = toByte(pr * s.invTotalWeight)
			o[1] = toByte(pg * s.invTotalWeight)
			o[2] = toByte(pb * s.invTotalWeight)
			o[3] = toByte(pa * s.invTotalWeight)
		}
	}
}

// toByte maps [0, 1] to [0, 255] as x/image/draw does: through 16 bits, rounded, clamped.
func toByte(f float64) uint8 {
	i := int32(float64(0xffff*f) + 0.5)
	return uint8(min(max(i, 0), 0xffff) >> 8)
}
