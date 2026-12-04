package model

import (
	"fmt"
	"image"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

// MaxTextureSide is the longest side a texture is written at. Larger ones are
// scaled down to it; none is enlarged.
const MaxTextureSide = 2048

// colourSlots are the material slots whose textures hold colours. Every other
// slot (normals, metallic-roughness, occlusion, clearcoat, thickness, and so
// on) holds data, which lossy compression would distort.
var colourSlots = map[string]bool{
	"baseColorTexture":     true,
	"emissiveTexture":      true,
	"sheenColorTexture":    true,
	"specularColorTexture": true,
	"diffuseTexture":       true, // KHR_materials_pbrSpecularGlossiness
}

// dataImages reports, for each image, whether any material uses it for data
// rather than colour. Images no material uses count as colour.
func dataImages(doc *gltf.Document) ([]bool, error) {
	isData := make([]bool, len(doc.Images))
	for _, m := range doc.Materials {
		slots, err := textureSlots(m, len(doc.Textures))
		if err != nil {
			return nil, err
		}
		for _, s := range slots {
			if colourSlots[s.name] {
				continue
			}
			t := doc.Textures[s.texture]
			for _, img := range []*int{t.Source, webpSource(t)} {
				if img != nil {
					isData[*img] = true
				}
			}
		}
	}
	return isData, nil
}

// texture is a re-encoded image.
type texture struct {
	data     []byte
	mimeType string
}

// reencodeTexture writes a texture image (already probed) again, at most
// MaxTextureSide on a side, keeping only its pixels, so metadata such as EXIF
// and GPS positions is dropped. JPEG orientation is not applied: texture
// coordinates address the pixels as stored.
//
// A colour texture becomes WebP with opts.WebP, else JPEG, or PNG when any
// pixel is transparent. A data texture is never compressed with loss again:
// a JPEG that needs no scaling keeps its image data (without its metadata),
// and anything else becomes lossless WebP with opts.WebP, else PNG.
func reencodeTexture(data []byte, isData bool, opts Options) (texture, error) {
	format, cfg, err := imaging.Probe(data, opts.Limits.Image)
	if err != nil {
		return texture{}, err
	}
	fits := cfg.Width <= MaxTextureSide && cfg.Height <= MaxTextureSide
	if isData && format == imaging.JPEG && fits {
		if stripped, err := imaging.StripJPEGMetadata(data); err == nil {
			return texture{data: stripped, mimeType: imaging.JPEG.MimeType()}, nil
		}
	}
	decoded, err := imaging.DecodeUnoriented(data, opts.Limits.Image)
	if err != nil {
		return texture{}, err
	}
	src := imaging.ToRGBA(decoded.Image)
	if !fits {
		width := MaxTextureSide
		if cfg.Height > cfg.Width {
			width = max(1, cfg.Width*MaxTextureSide/cfg.Height)
		}
		src = imaging.Resize(src, width)
	}
	encoded, out, err := encodeTexture(src, isData, opts)
	if err != nil {
		return texture{}, fmt.Errorf("re-encoding a texture: %w", err)
	}
	return texture{data: encoded, mimeType: out.MimeType()}, nil
}

func encodeTexture(src *image.RGBA, isData bool, opts Options) ([]byte, imaging.Output, error) {
	switch {
	case isData && opts.WebP:
		data, err := imaging.EncodeWebPLossless(src)
		return data, imaging.OutWebP, err
	case isData:
		data, err := imaging.Encode(src, imaging.OutPNG, opts.Quality)
		return data, imaging.OutPNG, err
	}
	out := imaging.OutJPEG
	switch {
	case opts.WebP:
		out = imaging.OutWebP
	case !imaging.Opaque(src):
		out = imaging.OutPNG
	}
	data, err := imaging.Encode(src, out, opts.Quality)
	return data, out, err
}
