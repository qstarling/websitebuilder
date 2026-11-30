package model

import (
	"bytes"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

// textureFormats are the image formats a texture may be in: glTF's own two,
// and WebP through EXT_texture_webp.
var textureFormats = []imaging.Format{imaging.PNG, imaging.JPEG, imaging.WebP}

// ktx2Magic starts every KTX2 file.
var ktx2Magic = []byte("\xABKTX 20\xBB\r\n\x1A\n")

// loadImages returns every image's bytes, each probed like an uploaded image:
// its format from its bytes and its size from its header, against the image
// limits, before any pixels are decoded.
func loadImages(doc *gltf.Document, limits Limits) ([][]byte, error) {
	images := make([][]byte, len(doc.Images))
	for i, img := range doc.Images {
		data, err := imageBytes(doc, img)
		if err != nil {
			return nil, err
		}
		if err := probeTexture(i, data, limits.Image); err != nil {
			return nil, err
		}
		images[i] = data
	}
	return images, nil
}

func imageBytes(doc *gltf.Document, img *gltf.Image) ([]byte, error) {
	if img.BufferView == nil {
		return decodeDataURI(img.URI, 0, "image/png", "image/jpeg", "image/webp", "image/ktx2")
	}
	v := doc.BufferViews[*img.BufferView]
	return doc.Buffers[v.Buffer].Data[v.ByteOffset : v.ByteOffset+v.ByteLength], nil
}

func probeTexture(i int, data []byte, limits imaging.Limits) error {
	if bytes.HasPrefix(data, ktx2Magic) {
		return fmt.Errorf("%w: texture image %d is KTX2 (%s); export it with PNG, JPEG or WebP textures",
			ErrUnsupportedExtension, i, extBasisu)
	}
	// Sniffed first, so bytes of any other format never reach its decoder.
	format, err := imaging.Sniff(data)
	if err == nil && !slices.Contains(textureFormats, format) {
		err = imaging.ErrUnsupported
	}
	if err == nil {
		_, _, err = imaging.Probe(data, limits)
	}
	if errors.Is(err, imaging.ErrTooLarge) {
		return tooComplex("texture image %d is too large: %s", i,
			strings.TrimPrefix(err.Error(), imaging.ErrTooLarge.Error()+": "))
	}
	if err != nil {
		return corrupt("texture image %d is not a readable PNG, JPEG or WebP image", i)
	}
	return nil
}
