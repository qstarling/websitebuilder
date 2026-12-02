package imaging

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/gif"
	"image/jpeg"
	"image/png"
	"testing"
)

// fuzzLimits keep each decode small, so the fuzzer spends its time on the parsers rather than on pixels.
var fuzzLimits = Limits{MaxPixels: 1 << 20, MaxSide: 2048}

// seedImage encodes a small gradient in f, for a fuzz corpus.
func seedImage(tb testing.TB, f Format) []byte {
	tb.Helper()
	src := gradient(9, 7)
	var buf bytes.Buffer
	var err error
	switch f {
	case JPEG:
		err = jpeg.Encode(&buf, src, nil)
	case PNG:
		err = png.Encode(&buf, src)
	case GIF:
		err = gif.Encode(&buf, src, nil)
	case WebP:
		var data []byte
		data, err = Encode(src, OutWebP, DefaultQuality)
		buf.Write(data)
	case AVIF:
		var data []byte
		data, err = Encode(src, OutAVIF, DefaultQuality)
		buf.Write(data)
	}
	if err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

// FuzzDecode feeds untrusted uploads to Decode. Whatever the bytes, it must not panic, must not decode
// beyond its limits, must refuse with one of its own errors, and must return an image of the size the
// header declared.
func FuzzDecode(f *testing.F) {
	for _, format := range []Format{JPEG, PNG, GIF, WebP, AVIF} {
		f.Add(seedImage(f, format))
	}
	jpg := seedImage(f, JPEG)
	f.Add(withOrientation(jpg, 6, binary.BigEndian))
	f.Add(withOrientation(jpg, 8, binary.LittleEndian))
	f.Add([]byte("  <svg></svg>"))
	f.Fuzz(func(t *testing.T, data []byte) {
		format, cfg, probeErr := Probe(data, fuzzLimits)
		decoded, err := Decode(data, fuzzLimits)
		if err != nil {
			if !errors.Is(err, ErrCorrupt) && !errors.Is(err, ErrTooLarge) && !errors.Is(err, ErrUnsupported) &&
				!errors.Is(err, ErrSVG) {
				t.Fatalf("Decode refused with an error of no known kind: %v", err)
			}
			return
		}
		if probeErr != nil {
			t.Fatalf("Decode accepted what Probe refused: %v", probeErr)
		}
		if decoded.Format != format {
			t.Fatalf("Decode says %s, Probe says %s", decoded.Format, format)
		}
		w, h := cfg.Width, cfg.Height
		if o := ExifOrientation(data); format == JPEG && o >= 5 {
			w, h = h, w // Orientations 5 to 8 turn the image a quarter.
		}
		if b := decoded.Image.Bounds(); b.Dx() != w || b.Dy() != h {
			t.Fatalf("decoded %v from a %dx%d header", b, cfg.Width, cfg.Height)
		}
		if w*h > fuzzLimits.MaxPixels || w > fuzzLimits.MaxSide || h > fuzzLimits.MaxSide {
			t.Fatalf("decoded %dx%d, beyond the limits", w, h)
		}
	})
}

// FuzzExifOrientation reads the orientation from arbitrary bytes: always 1 to 8, never a panic.
func FuzzExifOrientation(f *testing.F) {
	jpg := seedImage(f, JPEG)
	f.Add(jpg)
	for o := range 9 {
		f.Add(withOrientation(jpg, uint16(o), binary.LittleEndian))
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		if o := ExifOrientation(data); o < 1 || o > 8 {
			t.Fatalf("orientation %d", o)
		}
		if img := Orient(image.NewRGBA(image.Rect(0, 0, 3, 2)), ExifOrientation(data)); img == nil {
			t.Fatal("Orient returned nothing")
		}
	})
}
