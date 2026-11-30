package model

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"image"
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

// loadImages loads every image's bytes, each probed like an uploaded image:
// its format from its bytes and its size from its header, against the
// texture limits, before any pixels are decoded. Images with the same bytes
// are one source (p.SameAs), probed and counted once, and the pixels of all
// sources together are capped, since each is decoded and encoded again.
func (p *Parsed) loadImages(limits Limits) error {
	p.Images = make([][]byte, len(p.Doc.Images))
	p.SameAs = make([]int, len(p.Doc.Images))
	first := map[[sha256.Size]byte]int{}
	total := 0
	for i, img := range p.Doc.Images {
		data, err := imageBytes(p.Doc, img)
		if err != nil {
			return err
		}
		p.Images[i], p.SameAs[i] = data, i
		key := sha256.Sum256(data)
		if j, ok := first[key]; ok {
			p.SameAs[i] = j
			continue
		}
		first[key] = i
		pixels, err := probeTexture(i, data, limits.Image)
		if err != nil {
			return err
		}
		p.TexturePixels = max(p.TexturePixels, pixels)
		if total += pixels; total > limits.MaxTexturePixels {
			return tooComplex("its textures have more than %d pixels together", limits.MaxTexturePixels)
		}
	}
	return nil
}

func imageBytes(doc *gltf.Document, img *gltf.Image) ([]byte, error) {
	if img.BufferView == nil {
		return decodeDataURI(img.URI, 0, "image/png", "image/jpeg", "image/webp", "image/ktx2")
	}
	v := doc.BufferViews[*img.BufferView]
	return doc.Buffers[v.Buffer].Data[v.ByteOffset : v.ByteOffset+v.ByteLength], nil
}

// probeTexture checks one texture image and returns its pixel count.
func probeTexture(i int, data []byte, limits imaging.Limits) (int, error) {
	if bytes.HasPrefix(data, ktx2Magic) {
		return 0, fmt.Errorf("%w: texture image %d is KTX2 (%s); export it with PNG, JPEG or WebP textures",
			ErrUnsupportedExtension, i, extBasisu)
	}
	// Sniffed first, so bytes of any other format never reach its decoder.
	format, err := imaging.Sniff(data)
	if err == nil && !slices.Contains(textureFormats, format) {
		err = imaging.ErrUnsupported
	}
	var cfg image.Config
	if err == nil {
		_, cfg, err = imaging.Probe(data, limits)
	}
	if errors.Is(err, imaging.ErrTooLarge) {
		return 0, tooComplex("texture image %d is too large: %s", i,
			strings.TrimPrefix(err.Error(), imaging.ErrTooLarge.Error()+": "))
	}
	if err != nil {
		return 0, corrupt("texture image %d is not a readable PNG, JPEG or WebP image", i)
	}
	return cfg.Width * cfg.Height, nil
}
