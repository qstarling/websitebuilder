package imaging

import (
	"bytes"
	"fmt"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"

	"github.com/gen2brain/avif"
	"github.com/gen2brain/webp"
	xdraw "golang.org/x/image/draw"
)

// Output is an encoded format the pipeline writes.
type Output string

const (
	OutAVIF Output = "avif"
	OutWebP Output = "webp"
	OutJPEG Output = "jpeg"
	OutPNG  Output = "png"
)

// MimeType is the media type of the output format.
func (o Output) MimeType() string { return "image/" + string(o) }

// Ext is the file extension, without the dot.
func (o Output) Ext() string {
	if o == OutJPEG {
		return "jpg"
	}
	return string(o)
}

// Quality settings. They are part of the pipeline's fingerprint, so changing one
// re-processes images uploaded again instead of returning the old variants.
type Quality struct {
	JPEG      int
	WebP      int
	AVIF      int
	AVIFSpeed int
}

// DefaultQuality favours small files that still look clean on photos.
var DefaultQuality = Quality{JPEG: 82, WebP: 80, AVIF: 60, AVIFSpeed: 8}

// ToRGBA copies img into a premultiplied RGBA image with its origin at 0,0.
// Resizing in premultiplied space keeps transparent edges from darkening.
func ToRGBA(img image.Image) *image.RGBA {
	if rgba, ok := img.(*image.RGBA); ok && rgba.Rect.Min == (image.Point{}) {
		return rgba
	}
	b := img.Bounds()
	dst := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), img, b.Min, draw.Src)
	return dst
}

// Opaque reports whether every pixel of img is fully opaque.
func Opaque(img *image.RGBA) bool {
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 0xFF {
			return false
		}
	}
	return true
}

// Resize scales img to width, keeping its aspect ratio, with a Catmull-Rom
// filter. It never enlarges: a width at or above the image's returns img.
func Resize(img *image.RGBA, width int) *image.RGBA {
	b := img.Bounds()
	if width >= b.Dx() {
		return img
	}
	height := ScaledHeight(b.Dx(), b.Dy(), width)
	dst := image.NewRGBA(image.Rect(0, 0, width, height))
	xdraw.CatmullRom.Scale(dst, dst.Bounds(), img, b, xdraw.Src, nil)
	return dst
}

// ScaledHeight is the height of a w x h image scaled to width, rounded, at least 1.
func ScaledHeight(w, h, width int) int {
	return max(1, (h*width+w/2)/w)
}

// Encode writes img in the output format.
func Encode(img image.Image, out Output, q Quality) ([]byte, error) {
	var buf bytes.Buffer
	var err error
	switch out {
	case OutJPEG:
		err = jpeg.Encode(&buf, img, &jpeg.Options{Quality: q.JPEG})
	case OutPNG:
		err = (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&buf, img)
	case OutWebP:
		err = webp.Encode(&buf, img, webp.Options{Quality: q.WebP, Method: 4})
	case OutAVIF:
		err = avif.Encode(&buf, img, avif.Options{Quality: q.AVIF, QualityAlpha: q.AVIF, Speed: q.AVIFSpeed})
	default:
		return nil, fmt.Errorf("unknown output format %q", out)
	}
	if err != nil {
		return nil, fmt.Errorf("encoding %s: %w", out, err)
	}
	return buf.Bytes(), nil
}
