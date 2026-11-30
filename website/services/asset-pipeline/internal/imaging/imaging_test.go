package imaging

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"testing"
)

// gradient is an opaque test image whose pixels all differ.
func gradient(w, h int) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetNRGBA(x, y, color.NRGBA{uint8(x * 255 / max(1, w-1)), uint8(y * 255 / max(1, h-1)), 128, 255})
		}
	}
	return img
}

func mustEncode(t *testing.T, img image.Image, f Format) []byte {
	t.Helper()
	var buf bytes.Buffer
	var err error
	switch f {
	case JPEG:
		err = jpeg.Encode(&buf, img, nil)
	case PNG:
		err = png.Encode(&buf, img)
	case GIF:
		err = gif.Encode(&buf, img, nil)
	case WebP:
		var data []byte
		data, err = Encode(img, OutWebP, DefaultQuality)
		buf.Write(data)
	case AVIF:
		var data []byte
		data, err = Encode(img, OutAVIF, DefaultQuality)
		buf.Write(data)
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestSniffAndDecodeEveryFormat(t *testing.T) {
	src := gradient(40, 30)
	for _, f := range []Format{JPEG, PNG, GIF, WebP, AVIF} {
		t.Run(string(f), func(t *testing.T) {
			data := mustEncode(t, src, f)
			got, err := Sniff(data)
			if err != nil || got != f {
				t.Fatalf("Sniff = %q, %v; want %q", got, err, f)
			}
			decoded, err := Decode(data, DefaultLimits)
			if err != nil {
				t.Fatal(err)
			}
			if b := decoded.Image.Bounds(); b.Dx() != 40 || b.Dy() != 30 || decoded.Format != f {
				t.Fatalf("decoded %v as %s", b, decoded.Format)
			}
		})
	}
}

func TestSniffRejects(t *testing.T) {
	cases := map[string]struct {
		data []byte
		want error
	}{
		"svg":        {[]byte(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), ErrSVG},
		"svg spaced": {[]byte("  \n<SVG></SVG>"), ErrSVG},
		"html":       {[]byte("<!doctype html><p>hi"), ErrUnsupported},
		"empty":      {nil, ErrUnsupported},
		"pdf":        {[]byte("%PDF-1.7"), ErrUnsupported},
		"other ftyp": {append([]byte{0, 0, 0, 16}, []byte("ftypmp42\x00\x00\x00\x00")...), ErrUnsupported},
	}
	for name, tc := range cases {
		if _, err := Sniff(tc.data); !errors.Is(err, tc.want) {
			t.Errorf("%s: err = %v, want %v", name, err, tc.want)
		}
	}
}

func TestDecodeChecksSizeBeforeDecoding(t *testing.T) {
	data := mustEncode(t, gradient(100, 100), PNG)
	if _, err := Decode(data, Limits{MaxPixels: 9_999, MaxSide: 1000}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("pixel limit: err = %v", err)
	}
	if _, err := Decode(data, Limits{MaxPixels: 1 << 20, MaxSide: 99}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("side limit: err = %v", err)
	}
	if _, err := Decode(data, Limits{MaxPixels: 10_000, MaxSide: 100}); err != nil {
		t.Fatalf("at the limit: %v", err)
	}
}

func TestDecodeRejectsCorruptImages(t *testing.T) {
	data := mustEncode(t, gradient(64, 64), PNG)
	if _, err := Decode(data[:len(data)/2], DefaultLimits); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("truncated: err = %v", err)
	}
	if _, err := Decode(data[:20], DefaultLimits); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("header only: err = %v", err)
	}
}

// withOrientation inserts an EXIF APP1 segment with the orientation tag after the SOI marker.
func withOrientation(jpg []byte, orientation uint16, order binary.ByteOrder) []byte {
	tiff := make([]byte, 8+2+12+4)
	if order == binary.LittleEndian {
		copy(tiff, "II")
	} else {
		copy(tiff, "MM")
	}
	order.PutUint16(tiff[2:], 42)
	order.PutUint32(tiff[4:], 8)
	order.PutUint16(tiff[8:], 1)
	order.PutUint16(tiff[10:], 0x0112)
	order.PutUint16(tiff[12:], 3)
	order.PutUint32(tiff[14:], 1)
	order.PutUint16(tiff[18:], orientation)
	payload := append([]byte("Exif\x00\x00"), tiff...)
	segment := []byte{0xFF, 0xE1, 0, 0}
	binary.BigEndian.PutUint16(segment[2:], uint16(len(payload)+2))
	segment = append(segment, payload...)
	out := append([]byte{}, jpg[:2]...)
	out = append(out, segment...)
	return append(out, jpg[2:]...)
}

func TestExifOrientation(t *testing.T) {
	jpg := mustEncode(t, gradient(8, 8), JPEG)
	if got := ExifOrientation(jpg); got != 1 {
		t.Errorf("no EXIF: %d", got)
	}
	for o := uint16(1); o <= 8; o++ {
		for _, order := range []binary.ByteOrder{binary.LittleEndian, binary.BigEndian} {
			if got := ExifOrientation(withOrientation(jpg, o, order)); got != int(o) {
				t.Errorf("orientation %d (%v): got %d", o, order, got)
			}
		}
	}
	if got := ExifOrientation(withOrientation(jpg, 9, binary.BigEndian)); got != 1 {
		t.Errorf("out of range value: %d", got)
	}
	// Truncated metadata must not panic.
	tagged := withOrientation(jpg, 6, binary.BigEndian)
	for n := range 60 {
		_ = ExifOrientation(tagged[:n])
	}
}

func TestDecodeTurnsJPEGUpright(t *testing.T) {
	jpg := withOrientation(mustEncode(t, gradient(60, 20), JPEG), 6, binary.BigEndian)
	decoded, err := Decode(jpg, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	if b := decoded.Image.Bounds(); b.Dx() != 20 || b.Dy() != 60 {
		t.Fatalf("size %v, want 20x60", b)
	}
	stored, err := DecodeUnoriented(jpg, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	if b := stored.Image.Bounds(); b.Dx() != 60 || b.Dy() != 20 {
		t.Fatalf("unoriented size %v, want 60x20", b)
	}
}

func TestOrientMapsEveryCorner(t *testing.T) {
	// A 3x2 image with a distinct value per pixel: value = 10*y + x.
	src := image.NewNRGBA(image.Rect(0, 0, 3, 2))
	for y := range 2 {
		for x := range 3 {
			src.SetNRGBA(x, y, color.NRGBA{uint8(10*y + x), 0, 0, 255})
		}
	}
	// Each row is the expected upright image, read row by row.
	want := map[int][][]uint8{
		1: {{0, 1, 2}, {10, 11, 12}},
		2: {{2, 1, 0}, {12, 11, 10}},
		3: {{12, 11, 10}, {2, 1, 0}},
		4: {{10, 11, 12}, {0, 1, 2}},
		5: {{0, 10}, {1, 11}, {2, 12}},
		6: {{10, 0}, {11, 1}, {12, 2}},
		7: {{12, 2}, {11, 1}, {10, 0}},
		8: {{2, 12}, {1, 11}, {0, 10}},
	}
	for o, rows := range want {
		got := Orient(src, o)
		b := got.Bounds()
		if b.Dy() != len(rows) || b.Dx() != len(rows[0]) {
			t.Errorf("orientation %d: size %v", o, b)
			continue
		}
		for y, row := range rows {
			for x, v := range row {
				r, _, _, _ := got.At(x, y).RGBA()
				if uint8(r>>8) != v {
					t.Errorf("orientation %d: pixel %d,%d = %d, want %d", o, x, y, r>>8, v)
				}
			}
		}
	}
}

func TestResize(t *testing.T) {
	src := ToRGBA(gradient(400, 300))
	small := Resize(src, 100)
	if b := small.Bounds(); b.Dx() != 100 || b.Dy() != 75 {
		t.Fatalf("resized to %v", b)
	}
	if Resize(src, 800) != src {
		t.Fatal("Resize enlarged the image")
	}
	if got := ScaledHeight(1000, 1, 10); got != 1 {
		t.Fatalf("ScaledHeight never goes below 1, got %d", got)
	}
}

func TestOpaque(t *testing.T) {
	if !Opaque(ToRGBA(gradient(4, 4))) {
		t.Fatal("opaque image reported as transparent")
	}
	img := gradient(4, 4)
	img.SetNRGBA(1, 1, color.NRGBA{0, 0, 0, 10})
	if Opaque(ToRGBA(img)) {
		t.Fatal("transparent pixel missed")
	}
}

func TestEncodeOutputsAreTheirFormat(t *testing.T) {
	img := ToRGBA(gradient(32, 32))
	want := map[Output]Format{OutJPEG: JPEG, OutPNG: PNG, OutWebP: WebP, OutAVIF: AVIF}
	for out, format := range want {
		data, err := Encode(img, out, DefaultQuality)
		if err != nil {
			t.Fatalf("%s: %v", out, err)
		}
		if got, err := Sniff(data); err != nil || got != format {
			t.Errorf("%s encoded as %q (%v)", out, got, err)
		}
	}
	if _, err := Encode(img, "bmp", DefaultQuality); err == nil {
		t.Error("unknown format accepted")
	}
}

// L4: a GIF whose first frame covers only part of its canvas is drawn onto a
// transparent canvas of the header's size instead of being refused as damaged.
func TestDecodeGIFWithSmallFirstFrame(t *testing.T) {
	pal := color.Palette{color.NRGBA{0, 0, 0, 0}, color.NRGBA{255, 0, 0, 255}}
	frame := image.NewPaletted(image.Rect(5, 4, 15, 10), pal)
	for i := range frame.Pix {
		frame.Pix[i] = 1
	}
	var buf bytes.Buffer
	err := gif.EncodeAll(&buf, &gif.GIF{
		Image: []*image.Paletted{frame}, Delay: []int{0},
		Config: image.Config{ColorModel: pal, Width: 30, Height: 20},
	})
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(buf.Bytes(), DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	img := decoded.Image
	if img.Bounds() != image.Rect(0, 0, 30, 20) {
		t.Fatalf("bounds %v, want the 30x20 canvas", img.Bounds())
	}
	if _, _, _, a := img.At(0, 0).RGBA(); a != 0 {
		t.Errorf("outside the frame is not transparent: alpha %d", a)
	}
	if r, _, _, a := img.At(5, 4).RGBA(); r>>8 != 255 || a>>8 != 255 {
		t.Errorf("the frame's corner is %d/%d, want opaque red", r>>8, a>>8)
	}
	if _, _, _, a := img.At(15, 10).RGBA(); a != 0 {
		t.Errorf("just past the frame is not transparent: alpha %d", a)
	}
}

func TestProbeReadsOnlyTheHeader(t *testing.T) {
	data := mustEncode(t, gradient(40, 30), PNG)
	format, cfg, err := Probe(data, DefaultLimits)
	if err != nil || format != PNG || cfg.Width != 40 || cfg.Height != 30 {
		t.Fatalf("Probe = %q %v %v", format, cfg, err)
	}
	if _, _, err := Probe(data, Limits{MaxPixels: 1000, MaxSide: 100}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("over the limit: %v", err)
	}
	// The header alone is enough: the pixel data can be missing.
	if _, _, err := Probe(data[:40], DefaultLimits); err != nil {
		t.Fatalf("header only: %v", err)
	}
}
