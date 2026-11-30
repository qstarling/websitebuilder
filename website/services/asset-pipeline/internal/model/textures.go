package model

import (
	"fmt"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

// MaxTextureSide is the longest side a texture is written at. Larger ones are
// scaled down to it; none is enlarged.
const MaxTextureSide = 2048

// texture is a re-encoded image.
type texture struct {
	data     []byte
	mimeType string
}

// reencodeTexture decodes a texture image (already probed) and writes it again
// at most MaxTextureSide on a side: as WebP with opts.WebP, else as JPEG, or
// PNG when any pixel is transparent. Only the pixels are kept, so metadata
// such as EXIF and GPS positions is dropped. JPEG orientation is not applied:
// texture coordinates address the pixels as stored.
func reencodeTexture(data []byte, opts Options) (texture, error) {
	decoded, err := imaging.DecodeUnoriented(data, opts.Limits.Image)
	if err != nil {
		return texture{}, err
	}
	src := imaging.ToRGBA(decoded.Image)
	if w, h := src.Bounds().Dx(), src.Bounds().Dy(); w > MaxTextureSide || h > MaxTextureSide {
		width := MaxTextureSide
		if h > w {
			width = max(1, w*MaxTextureSide/h)
		}
		src = imaging.Resize(src, width)
	}
	out := imaging.OutJPEG
	switch {
	case opts.WebP:
		out = imaging.OutWebP
	case !imaging.Opaque(src):
		out = imaging.OutPNG
	}
	encoded, err := imaging.Encode(src, out, opts.Quality)
	if err != nil {
		return texture{}, fmt.Errorf("re-encoding a texture: %w", err)
	}
	return texture{data: encoded, mimeType: out.MimeType()}, nil
}
