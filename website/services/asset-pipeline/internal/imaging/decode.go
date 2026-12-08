// Package imaging decodes uploaded images safely, resizes them and encodes them
// into the formats the published site serves.
package imaging

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/draw"
	"image/gif"
	"image/jpeg"
	"image/png"

	"github.com/gen2brain/avif"
	"golang.org/x/image/webp"
)

// Format is a source image format the pipeline accepts.
type Format string

const (
	JPEG Format = "jpeg"
	PNG  Format = "png"
	GIF  Format = "gif"
	WebP Format = "webp"
	AVIF Format = "avif"
)

// MimeType is the media type of the format.
func (f Format) MimeType() string { return "image/" + string(f) }

var (
	// ErrUnsupported means the bytes are not an image format the pipeline accepts.
	ErrUnsupported = errors.New("unsupported image format")
	// ErrSVG means the upload is an SVG, which is refused because it can carry scripts.
	ErrSVG = errors.New("SVG images are not accepted: they can contain scripts")
	// ErrTooLarge means the image's dimensions exceed the configured limits.
	ErrTooLarge = errors.New("image dimensions are too large")
	// ErrCorrupt means the image header was recognised but the image could not be decoded.
	ErrCorrupt = errors.New("image could not be decoded")
)

// Limits bound what Decode is willing to decode. The header is read first, so an
// image that would exceed them is rejected before any pixels are allocated.
type Limits struct {
	// MaxPixels is the largest width*height accepted.
	MaxPixels int
	// MaxSide is the largest width or height accepted.
	MaxSide int
}

// DefaultLimits accept photos from any current camera (about 50 megapixels)
// while keeping the decoded image under about 200 MB.
var DefaultLimits = Limits{MaxPixels: 50_000_000, MaxSide: 16_384}

// Sniff identifies the format from the file's magic bytes, ignoring any name or
// declared content type.
func Sniff(data []byte) (Format, error) {
	switch {
	case bytes.HasPrefix(data, []byte{0xFF, 0xD8, 0xFF}):
		return JPEG, nil
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		return PNG, nil
	case bytes.HasPrefix(data, []byte("GIF87a")), bytes.HasPrefix(data, []byte("GIF89a")):
		return GIF, nil
	case len(data) >= 12 && bytes.Equal(data[0:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return WebP, nil
	case isAVIF(data):
		return AVIF, nil
	case looksLikeSVG(data):
		return "", ErrSVG
	}
	return "", ErrUnsupported
}

// isAVIF checks the ISO-BMFF `ftyp` box for an AVIF major or compatible brand.
func isAVIF(data []byte) bool {
	if len(data) < 16 || !bytes.Equal(data[4:8], []byte("ftyp")) {
		return false
	}
	size := int(data[0])<<24 | int(data[1])<<16 | int(data[2])<<8 | int(data[3])
	if size < 16 || size > len(data) {
		size = min(len(data), 64)
	}
	// Major brand at 8..12, minor version at 12..16, then compatible brands.
	for i := 8; i+4 <= size; i += 4 {
		if i == 12 {
			continue
		}
		brand := string(data[i : i+4])
		if brand == "avif" || brand == "avis" {
			return true
		}
	}
	return false
}

func looksLikeSVG(data []byte) bool {
	head := bytes.ToLower(bytes.TrimSpace(data[:min(len(data), 1024)]))
	return bytes.Contains(head, []byte("<svg"))
}

// Decoded is an upright image and what it was decoded from.
type Decoded struct {
	Image  image.Image
	Format Format
}

// Probe identifies data and reads its size from the header, checking it
// against limits, without decoding any pixels. It is cheap enough to run before
// waiting for a turn to process the image.
func Probe(data []byte, limits Limits) (Format, image.Config, error) {
	format, err := Sniff(data)
	if err != nil {
		return "", image.Config{}, err
	}
	cfg, err := decodeConfig(format, data)
	if err != nil {
		return "", image.Config{}, fmt.Errorf("%w: %v", ErrCorrupt, err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		return "", image.Config{}, fmt.Errorf("%w: it has no pixels", ErrCorrupt)
	}
	if cfg.Width > limits.MaxSide || cfg.Height > limits.MaxSide || cfg.Width*cfg.Height > limits.MaxPixels {
		return "", image.Config{}, fmt.Errorf("%w: %dx%d (the limit is %d pixels, at most %d on a side)",
			ErrTooLarge, cfg.Width, cfg.Height, limits.MaxPixels, limits.MaxSide)
	}
	return format, cfg, nil
}

// Decode identifies, bounds-checks and decodes data. JPEG images are turned
// upright according to their EXIF orientation, and every other piece of
// metadata (EXIF, GPS position, colour profiles) is dropped, because only the
// pixels are kept. Animated GIF, WebP and AVIF images keep their first frame.
func Decode(data []byte, limits Limits) (Decoded, error) {
	decoded, err := DecodeUnoriented(data, limits)
	if err == nil && decoded.Format == JPEG {
		decoded.Image = Orient(decoded.Image, ExifOrientation(data))
	}
	return decoded, err
}

// DecodeUnoriented is Decode without turning JPEGs upright: for a model's
// textures, whose texture coordinates address the pixels as stored and which
// glTF viewers draw without reading EXIF.
func DecodeUnoriented(data []byte, limits Limits) (Decoded, error) {
	format, cfg, err := Probe(data, limits)
	if err != nil {
		return Decoded{}, err
	}
	img, err := decodeImage(format, data)
	if err != nil {
		return Decoded{}, fmt.Errorf("%w: %v", ErrCorrupt, err)
	}
	canvas := image.Rect(0, 0, cfg.Width, cfg.Height)
	if b := img.Bounds(); format == GIF && b != canvas && b.In(canvas) {
		// A GIF's first frame can cover only part of its canvas (the decoder
		// returns the frame at its own position); the rest is transparent.
		full := image.NewRGBA(canvas)
		draw.Draw(full, b, img, b.Min, draw.Src)
		img = full
	}
	if b := img.Bounds(); b.Dx() != cfg.Width || b.Dy() != cfg.Height {
		return Decoded{}, fmt.Errorf("%w: its size does not match its header", ErrCorrupt)
	}
	return Decoded{Image: img, Format: format}, nil
}

func decodeConfig(format Format, data []byte) (image.Config, error) {
	r := bytes.NewReader(data)
	switch format {
	case JPEG:
		return jpeg.DecodeConfig(r)
	case PNG:
		return png.DecodeConfig(r)
	case GIF:
		return gif.DecodeConfig(r)
	case WebP:
		return webp.DecodeConfig(r)
	case AVIF:
		return avif.DecodeConfig(r)
	}
	return image.Config{}, ErrUnsupported
}

func decodeImage(format Format, data []byte) (image.Image, error) {
	r := bytes.NewReader(data)
	switch format {
	case JPEG:
		return jpeg.Decode(r)
	case PNG:
		return png.Decode(r)
	case GIF:
		return gif.Decode(r)
	case WebP:
		return webp.Decode(r)
	case AVIF:
		return avif.Decode(r, avif.Options{AutoRotate: true})
	}
	return nil, ErrUnsupported
}
