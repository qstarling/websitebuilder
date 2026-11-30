package imaging

import (
	"bytes"
	"encoding/binary"
	"errors"
	"image"
	"image/jpeg"
	"reflect"
	"testing"
)

func TestStripJPEGMetadata(t *testing.T) {
	plain := mustEncode(t, gradient(40, 20), JPEG)
	tagged := withOrientation(plain, 6, binary.BigEndian)
	comment := append([]byte{0xFF, 0xFE, 0, 7}, "hello"...)
	tagged = append(append(append([]byte{}, tagged[:2]...), comment...), tagged[2:]...)

	stripped, err := StripJPEGMetadata(tagged)
	if err != nil {
		t.Fatal(err)
	}
	if ExifOrientation(stripped) != 1 || bytes.Contains(stripped, []byte("Exif")) || bytes.Contains(stripped, []byte("hello")) {
		t.Fatal("metadata survived")
	}
	// The pixels are untouched.
	want, _ := jpeg.Decode(bytes.NewReader(plain))
	got, err := jpeg.Decode(bytes.NewReader(stripped))
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("the image changed: %v", err)
	}
	for _, bad := range [][]byte{nil, []byte("\xFF\xD8"), tagged[:30], []byte("\x89PNG")} {
		if _, err := StripJPEGMetadata(bad); !errors.Is(err, ErrCorrupt) {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

// Data appended after the end of the image (a Motion Photo's video, say) goes.
func TestStripJPEGMetadataDropsTrailingData(t *testing.T) {
	plain := mustEncode(t, gradient(40, 20), JPEG)
	withJunk := append(bytes.Clone(plain), bytes.Repeat([]byte("ftypmp42"), 128)...)
	stripped, err := StripJPEGMetadata(withJunk)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(stripped, plain) {
		t.Fatalf("got %d bytes, want the JPEG's %d", len(stripped), len(plain))
	}
	// A JPEG cut before its end marker is refused, so the caller decodes it instead.
	if _, err := StripJPEGMetadata(plain[:len(plain)-2]); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("no EOI: %v", err)
	}
}

func TestEncodeWebPLosslessKeepsEveryValue(t *testing.T) {
	src := ToRGBA(gradient(33, 17))
	data, err := EncodeWebPLossless(src)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(data, DefaultLimits)
	if err != nil {
		t.Fatal(err)
	}
	if got := ToRGBA(decoded.Image); !bytes.Equal(got.Pix, src.Pix) || got.Bounds() != image.Rect(0, 0, 33, 17) {
		t.Fatal("lossless WebP changed the pixels")
	}
}
