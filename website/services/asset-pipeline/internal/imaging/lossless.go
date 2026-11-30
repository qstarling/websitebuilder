package imaging

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"

	"github.com/gen2brain/webp"
)

// EncodeWebPLossless writes img as lossless WebP: for images whose values are
// data rather than colour, such as a 3D model's normal maps.
func EncodeWebPLossless(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	if err := webp.Encode(&buf, img, webp.Options{Lossless: true, Method: 4}); err != nil {
		return nil, fmt.Errorf("encoding lossless webp: %w", err)
	}
	return buf.Bytes(), nil
}

// StripJPEGMetadata returns a JPEG without its metadata segments (APP1 to
// APP13, APP15 and comments: EXIF, GPS positions, XMP, ICC profiles), keeping
// every byte of the image data, so the pixels decode exactly as before. JFIF
// (APP0) and Adobe (APP14) segments stay: they say how to read the colours.
// EXIF orientation goes with EXIF, so viewers draw the pixels as stored.
// Anything after the end-of-image marker (phones append whole videos there,
// as in Motion Photos) is dropped too. In entropy-coded data a 0xFF byte is
// always followed by 0x00 or a marker other than EOI, so the first FF D9
// after the first scan starts is the end of the image.
func StripJPEGMetadata(data []byte) ([]byte, error) {
	if !bytes.HasPrefix(data, []byte{0xFF, 0xD8}) {
		return nil, fmt.Errorf("%w: no JPEG start marker", ErrCorrupt)
	}
	out := []byte{0xFF, 0xD8}
	for i := 2; ; {
		if i+4 > len(data) || data[i] != 0xFF {
			return nil, fmt.Errorf("%w: a JPEG segment is cut short", ErrCorrupt)
		}
		marker := data[i+1]
		if marker == 0xFF { // fill byte
			i++
			continue
		}
		length := int(binary.BigEndian.Uint16(data[i+2:]))
		end := i + 2 + length
		if length < 2 || end > len(data) {
			return nil, fmt.Errorf("%w: a JPEG segment is cut short", ErrCorrupt)
		}
		if marker == 0xDA { // start of scan: the image data follows, up to EOI
			eoi := bytes.Index(data[i:], []byte{0xFF, 0xD9})
			if eoi < 0 {
				return nil, fmt.Errorf("%w: the JPEG has no end marker", ErrCorrupt)
			}
			return append(out, data[i:i+eoi+2]...), nil
		}
		if !isMetadataMarker(marker) {
			out = append(out, data[i:end]...)
		}
		i = end
	}
}

func isMetadataMarker(m byte) bool {
	return (m >= 0xE1 && m <= 0xED) || m == 0xEF || m == 0xFE
}
