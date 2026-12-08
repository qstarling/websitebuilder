// Package model turns an uploaded glTF model into one optimised GLB: it
// validates the untrusted input, folds it into a self-contained GLB with its
// textures re-encoded, shrinks the geometry with gltfpack (quantisation and
// EXT_meshopt_compression, optionally simplified), and validates the result.
package model

import (
	"errors"
	"fmt"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

var (
	// ErrTooLarge means the upload is larger than Limits.MaxBytes.
	ErrTooLarge = errors.New("the model file is too large")
	// ErrCorrupt means the bytes are not a well-formed, self-contained glTF 2.0 model.
	ErrCorrupt = errors.New("the model could not be read")
	// ErrTooComplex means the model is over one of the Limits.
	ErrTooComplex = errors.New("the model is too complex")
	// ErrUnsupportedExtension means the model needs a glTF extension the pipeline does not accept.
	ErrUnsupportedExtension = errors.New("the model needs an unsupported glTF extension")
)

func corrupt(format string, args ...any) error    { return wrapf(ErrCorrupt, format, args...) }
func tooComplex(format string, args ...any) error { return wrapf(ErrTooComplex, format, args...) }
func unsupported(format string, args ...any) error {
	return wrapf(ErrUnsupportedExtension, format, args...)
}

// wrapf is base followed by the formatted detail, as "base: detail".
func wrapf(base error, format string, args ...any) error {
	return fmt.Errorf("%w: "+format, append([]any{base}, args...)...)
}

// Limits bound what the pipeline accepts. Everything is checked before
// gltfpack runs.
type Limits struct {
	// MaxBytes caps the upload.
	MaxBytes int
	// MaxJSONBytes caps the glTF JSON, not counting data: URIs in a .gltf.
	MaxJSONBytes int
	// MaxDepth caps how deeply the JSON nests.
	MaxDepth int
	// MaxJSONContainers caps the JSON's objects and arrays, which bounds the
	// memory decoding it takes (about 1 KB for each, at worst) before any
	// count of nodes or meshes can be checked.
	MaxJSONContainers int
	// MaxTriangles caps the triangles of all meshes together, each counted once.
	MaxTriangles int
	// MaxDrawnTriangles caps the triangles a scene draws: a mesh counts once
	// for every node that shows it.
	MaxDrawnTriangles int
	// MaxVertices caps the vertices of all meshes together.
	MaxVertices int
	// MaxTextures caps the textures, and the images.
	MaxTextures int
	// MaxNodes caps the nodes.
	MaxNodes int
	// Image bounds every texture image, as for uploaded images.
	Image imaging.Limits
	// MaxTexturePixels caps the pixels of all distinct texture images
	// together: each is decoded and encoded again, which takes CPU time in
	// proportion.
	MaxTexturePixels int
}

// DefaultLimits fit a detailed hero model for a web page.
var DefaultLimits = Limits{
	MaxBytes:          50 << 20,
	MaxJSONBytes:      4 << 20,
	MaxDepth:          64,
	MaxJSONContainers: 100_000,
	MaxTriangles:      2_000_000,
	MaxDrawnTriangles: 4_000_000,
	MaxVertices:       1_000_000,
	MaxTextures:       64,
	MaxNodes:          1000,
	Image:             TextureLimits,
	MaxTexturePixels:  128 << 20,
}

// TextureLimits bound each texture image: 4096 × 4096 pixels, or 8192 on a
// side. Textures are written at most 2048 on a side, so larger ones only cost
// decoding time and memory (12 bytes a pixel).
var TextureLimits = imaging.Limits{MaxPixels: 4096 * 4096, MaxSide: 8192}

// Validate reports limits that cannot work.
func (l Limits) Validate() error {
	for _, v := range []int{l.MaxBytes, l.MaxJSONBytes, l.MaxDepth, l.MaxJSONContainers, l.MaxTriangles, l.MaxDrawnTriangles, l.MaxVertices,
		l.MaxTextures, l.MaxNodes, l.Image.MaxPixels, l.Image.MaxSide, l.MaxTexturePixels} {
		if v <= 0 {
			return errors.New("model limits must be positive")
		}
	}
	return nil
}
