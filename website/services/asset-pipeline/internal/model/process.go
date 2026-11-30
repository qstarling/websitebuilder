package model

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/gltfpack"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

// Version changes whenever Process would write a different GLB for the same
// model and options. It is part of every fingerprint.
const Version = 1

// MimeType is the media type of the GLB files the pipeline writes.
const MimeType = "model/gltf-binary"

// Options control what Process produces.
type Options struct {
	// Limits on the uploaded model.
	Limits Limits
	// WebP writes textures as WebP, through EXT_texture_webp, instead of JPEG
	// or PNG. Smaller, but a viewer without the extension shows no textures.
	WebP bool
	// Quality of the JPEG and WebP texture encoders.
	Quality imaging.Quality
	// Simplify is the share of triangles to keep, above 0 and at most 1. Below
	// 1, gltfpack simplifies every mesh towards it, as far as it can without
	// visibly changing its shape.
	Simplify float64
	// Pack bounds each gltfpack run.
	Pack gltfpack.Limits
}

// DefaultOptions keep every triangle and write JPEG or PNG textures.
func DefaultOptions() Options {
	return Options{Limits: DefaultLimits, Quality: imaging.DefaultQuality, Simplify: 1, Pack: gltfpack.DefaultLimits}
}

// Validate reports options that cannot work.
func (o Options) Validate() error {
	if !(o.Simplify > 0 && o.Simplify <= 1) {
		return fmt.Errorf("simplify must be above 0 and at most 1, not %g", o.Simplify)
	}
	return o.Limits.Validate()
}

// Fingerprint identifies everything that affects the GLB besides the model
// itself, so the store can tell whether a stored one is still current.
func (o Options) Fingerprint() string {
	payload, _ := json.Marshal(struct {
		Version, Gltfpack string
		WebP              bool
		JPEG, WebPQuality int
		Simplify          float64
	}{strconv.Itoa(Version), gltfpack.Version, o.WebP, o.Quality.JPEG, o.Quality.WebP, o.Simplify})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:8])
}

// MemoryEstimate is roughly the most memory, in bytes, that processing a
// checked model of size bytes takes, for weighing it against a memory budget:
// copies of the file as it is parsed, normalised and packed; its largest
// texture decoded (12 bytes a pixel) and encoded (40 bytes a pixel of at most
// 2048²; textures go one at a time); and gltfpack's module, up to 8 bytes per
// byte of input, at most its memory cap. Measured: a 27 MB GLB of 1M
// triangles runs in a 128 MB module, and the test process holding it (with
// earlier runs) reached 470 MB of Go heap; this puts the model at 440 MB.
func (o Options) MemoryEstimate(p *Parsed, size int) int64 {
	const base = 64 << 20
	pixels := int64(p.TexturePixels)
	textures := 12*pixels + 40*min(pixels, MaxTextureSide*MaxTextureSide)
	return base + 6*int64(size) + textures + min(8*int64(size), o.Pack.MemoryBytes())
}

// Processor optimises models. It is safe for concurrent use.
type Processor struct {
	opts   Options
	packer *gltfpack.Packer
}

// NewProcessor checks opts and prepares gltfpack.
func NewProcessor(ctx context.Context, opts Options) (*Processor, error) {
	if err := opts.Validate(); err != nil {
		return nil, err
	}
	packer, err := gltfpack.New(ctx, opts.Pack)
	if err != nil {
		return nil, err
	}
	return &Processor{opts: opts, packer: packer}, nil
}

// Options are the processor's options.
func (pr *Processor) Options() Options { return pr.opts }

// Close releases gltfpack.
func (pr *Processor) Close(ctx context.Context) error { return pr.packer.Close(ctx) }

// Process optimises a model that Check accepted (p, from data, which it
// changes) into one GLB, and checks the GLB as strictly as the upload. It does
// not touch the store.
func (pr *Processor) Process(ctx context.Context, p *Parsed, data []byte, name string) (pipeline.Asset, []pipeline.File, error) {
	textures, err := pr.reencodeTextures(ctx, p)
	if err != nil {
		return pipeline.Asset{}, nil, err
	}
	glb, err := normalise(p, textures)
	if err != nil {
		return pipeline.Asset{}, nil, err
	}
	packed, err := pr.packer.Pack(ctx, glb, pr.packOptions()...)
	if err != nil {
		return pipeline.Asset{}, nil, packError(err)
	}
	out, err := Check(packed, pr.opts.Limits)
	if err != nil {
		return pipeline.Asset{}, nil, fmt.Errorf("the optimised model failed its own checks: %w", err)
	}
	bounds, err := sceneBounds(out.Doc)
	if err != nil {
		return pipeline.Asset{}, nil, err
	}
	sum := pipeline.FileHash(packed)
	file := fmt.Sprintf("%s.%s.glb", pipeline.SlugOr(name, "model"), sum[:12])
	format, _ := Sniff(data)
	asset := pipeline.Asset{
		ID:       pipeline.ModelIDFor(data),
		Type:     pipeline.TypeModel,
		Hash:     "sha256:" + pipeline.SourceHash(data),
		File:     file,
		MimeType: MimeType,
		Model: &pipeline.Model{
			File: file, Bytes: len(packed), SHA256: sum,
			Triangles: out.Triangles, Vertices: out.Vertices, Textures: len(out.Images),
			Bounds:     bounds,
			Extensions: sortedExtensions(out.Doc.ExtensionsUsed),
		},
		OriginalName:   pipeline.BaseName(name),
		OriginalFormat: string(format),
		OriginalBytes:  len(data),
		Fingerprint:    pr.opts.Fingerprint(),
	}
	return asset, []pipeline.File{{Name: file, MimeType: MimeType, Data: packed}}, nil
}

// reencodeTextures re-encodes each distinct image once, as data when any of
// its copies is used for data, and stops when ctx is done.
func (pr *Processor) reencodeTextures(ctx context.Context, p *Parsed) ([]texture, error) {
	isData, err := dataImages(p.Doc)
	if err != nil {
		return nil, err
	}
	for i, src := range p.SameAs {
		isData[src] = isData[src] || isData[i]
	}
	textures := make([]texture, len(p.Images))
	for i, img := range p.Images {
		if src := p.SameAs[i]; src != i {
			textures[i] = textures[src]
			continue
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if textures[i], err = reencodeTexture(img, isData[i], pr.opts); err != nil {
			return nil, corrupt("texture image %d could not be decoded", i)
		}
	}
	return textures, nil
}

// sortedExtensions is a sorted copy of used, never nil, so it is written as [].
func sortedExtensions(used []string) []string {
	exts := append([]string{}, used...)
	slices.Sort(exts)
	return slices.Compact(exts)
}

// packOptions are gltfpack's options: quantise (its default) and compress
// with EXT_meshopt_compression, keep named nodes so a scene can address them,
// and simplify when asked.
func (pr *Processor) packOptions() []string {
	args := []string{"-cc", "-kn"}
	if pr.opts.Simplify < 1 {
		args = append(args, "-si", strconv.FormatFloat(pr.opts.Simplify, 'f', -1, 64))
	}
	return args
}

// packError explains a failed gltfpack run in the model's terms: a model too
// large for its time or memory is too complex; anything else could not be read.
func packError(err error) error {
	switch {
	case errors.Is(err, gltfpack.ErrTimeout), errors.Is(err, gltfpack.ErrMemory):
		return fmt.Errorf("%w: %v", ErrTooComplex, err)
	case errors.Is(err, gltfpack.ErrFailed):
		return fmt.Errorf("%w: %v", ErrCorrupt, err)
	}
	return err
}
