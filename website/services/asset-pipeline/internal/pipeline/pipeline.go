// Package pipeline turns one uploaded image into the set of responsive,
// content-hashed variants the published site serves.
package pipeline

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
	"math"
	"path"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

// Version changes whenever the pipeline would produce different output for the
// same image and options. It is part of every fingerprint.
const Version = 1

// DefaultWidths is the width ladder, in pixels. It covers phones at 1x through
// wide screens at 2x; images are never enlarged beyond their own width.
var DefaultWidths = []int{320, 640, 960, 1280, 1920, 2560}

// DefaultMaxVariantPixels is the largest variant, in pixels: the top of the
// default ladder, squared. Wider images are already capped by the ladder; this
// caps tall ones, whose largest variant would otherwise be 2560 wide and up to
// 16,384 high. The AVIF encoder needs about 170 bytes per pixel of the image it
// encodes, so a 2000x8000 variant took 2.9 GB, and a larger one fails outright.
const DefaultMaxVariantPixels = 2560 * 2560

// Options control what Process produces.
type Options struct {
	// Widths is the ladder of target widths, in pixels.
	Widths []int
	// Modern lists the formats written next to the fallback (JPEG, or PNG for an
	// image with transparency), best first. Browsers pick the first they support.
	Modern []imaging.Output
	// Quality of each encoder.
	Quality imaging.Quality
	// Limits on the source image.
	Limits imaging.Limits
	// MaxVariantPixels caps the largest variant's width times height; a taller
	// image's ladder tops out at a narrower width. 0 means no cap.
	MaxVariantPixels int
	// Workers is how many encodes run at once within one image. 0 means one per CPU.
	Workers int
}

// DefaultOptions writes AVIF and WebP next to the fallback at every width.
func DefaultOptions() Options {
	return Options{
		Widths:  slices.Clone(DefaultWidths),
		Modern:  []imaging.Output{imaging.OutAVIF, imaging.OutWebP},
		Quality: imaging.DefaultQuality,
		Limits:  imaging.DefaultLimits,

		MaxVariantPixels: DefaultMaxVariantPixels,
	}
}

// Validate reports options that cannot produce a sensible result.
func (o Options) Validate() error {
	if len(o.Widths) == 0 {
		return fmt.Errorf("at least one width is needed")
	}
	for _, w := range o.Widths {
		if w < 16 || w > 8192 {
			return fmt.Errorf("width %d is outside 16 to 8192", w)
		}
	}
	for _, f := range o.Modern {
		if f != imaging.OutAVIF && f != imaging.OutWebP {
			return fmt.Errorf("format %q is not a modern format (use avif or webp)", f)
		}
	}
	if o.Limits.MaxPixels <= 0 || o.Limits.MaxSide <= 0 {
		return fmt.Errorf("limits must be positive")
	}
	if o.MaxVariantPixels < 0 || (o.MaxVariantPixels > 0 && o.MaxVariantPixels < 16*16) {
		return fmt.Errorf("the largest variant must be at least 256 pixels (or 0 for no cap)")
	}
	return nil
}

// Fingerprint identifies everything that affects the output besides the image
// itself, so the store can tell whether stored variants are still current.
func (o Options) Fingerprint() string {
	widths := slices.Clone(o.Widths)
	slices.Sort(widths)
	payload, _ := json.Marshal(struct {
		Version          int
		Widths           []int
		Modern           []imaging.Output
		Quality          imaging.Quality
		MaxVariantPixels int
	}{Version, slices.Compact(widths), o.Modern, o.Quality, o.MaxVariantPixels})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:8])
}

// Variant is one encoded file: one format at one width.
type Variant struct {
	File     string `json:"file"`
	MimeType string `json:"mimeType"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Bytes    int    `json:"bytes"`
	// SHA256 is the file's full SHA-256, as 64 lowercase hex digits. The name
	// carries only its first 12, which is enough to bust caches but not to prove
	// a copy is the file. Records written before this field existed lack it; the
	// store fills it in from the file when it reads them (see store.Get).
	SHA256 string `json:"sha256,omitempty"`
}

// FileHash is the hex SHA-256 of a variant file.
func FileHash(data []byte) string { return SourceHash(data) }

// NameHash is the 12 hex digits a file name carries, or "" when name is not
// a file name the pipeline makes.
func NameHash(name string) string {
	if !IsFileName(name) {
		return ""
	}
	parts := strings.Split(name, ".")
	return parts[len(parts)-2]
}

// Asset is a processed image or model as the store keeps it. URLs are not
// stored: they depend on where the store is served from, so they are added by
// Ref.
type Asset struct {
	ID string `json:"id"`
	// Type is TypeModel for a model; images, including records written before
	// models existed, leave it empty.
	Type string `json:"type,omitempty"`
	// Hash is the SHA-256 of the uploaded bytes, as `sha256:<hex>`.
	Hash string `json:"hash"`
	// Width and Height are an image's upright size in pixels.
	Width  int `json:"width,omitempty"`
	Height int `json:"height,omitempty"`
	// File is an image's default variant (the fallback format at the largest
	// width), or a model's GLB.
	File     string    `json:"file"`
	MimeType string    `json:"mimeType"`
	Variants []Variant `json:"variants,omitempty"`
	// Model describes a model's GLB.
	Model *Model `json:"model,omitempty"`

	OriginalName   string `json:"originalName,omitempty"`
	OriginalFormat string `json:"originalFormat"`
	OriginalBytes  int    `json:"originalBytes"`
	Fingerprint    string `json:"fingerprint"`
}

// TypeModel is the Asset.Type, and the AssetRef type, of a 3D model.
const TypeModel = "model"

// Model is a processed model's GLB: the AssetRef's `model` object.
type Model struct {
	File      string `json:"file"`
	Bytes     int    `json:"bytes"`
	SHA256    string `json:"sha256"`
	Triangles int    `json:"triangles"`
	Vertices  int    `json:"vertices"`
	Textures  int    `json:"textures"`
	// Bounds is the default scene's axis-aligned box, after node transforms.
	Bounds Bounds `json:"bounds"`
	// Extensions are the glTF extensions the GLB uses.
	Extensions []string `json:"extensions"`
}

// Bounds is an axis-aligned box.
type Bounds struct {
	Min [3]float64 `json:"min"`
	Max [3]float64 `json:"max"`
}

// Files are the names of every file the asset is made of.
func (a Asset) Files() []string {
	if a.Type == TypeModel {
		return []string{a.File}
	}
	files := make([]string, len(a.Variants))
	for i, v := range a.Variants {
		files[i] = v.File
	}
	return files
}

// File is an encoded variant's bytes, ready to store.
type File struct {
	Name     string
	MimeType string
	Data     []byte
}

// SourceHash is the hex SHA-256 of an upload.
func SourceHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// IDFor is the asset id for an upload: stable, so the same image uploaded twice
// is the same asset.
func IDFor(data []byte) string { return "img-" + SourceHash(data)[:16] }

// ModelIDFor is the asset id for an uploaded model.
func ModelIDFor(data []byte) string { return "mdl-" + SourceHash(data)[:16] }

// IDPattern matches asset ids made by IDFor and ModelIDFor.
var IDPattern = regexp.MustCompile(`^(?:img|mdl)-[0-9a-f]{16}$`)

// FilePattern matches variant file names made by Process. The renderer's
// ASSET_FILE_PATTERN (packages/renderer/src/assets.ts) is the same pattern
// without the length caps; a test reads it and checks.
var FilePattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,47})-[0-9]{1,5}w\.[0-9a-f]{12}\.(?:avif|webp|jpg|png)$`)

// ModelFilePattern matches model file names: `<slug>.<first 12 hex of SHA-256>.glb`.
var ModelFilePattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,47})\.[0-9a-f]{12}\.glb$`)

// IsFileName reports whether name is an image variant or model file name.
func IsFileName(name string) bool {
	return FilePattern.MatchString(name) || ModelFilePattern.MatchString(name)
}

// Ladder is the widths to produce for an image `source` pixels wide: every
// ladder width clearly smaller than the image (under 90% of it, so there are no
// near-duplicates), plus the largest width, capped at the image's own width.
func Ladder(widths []int, source int) []int {
	sorted := slices.Clone(widths)
	slices.Sort(sorted)
	sorted = slices.Compact(sorted)
	top := min(sorted[len(sorted)-1], source)
	var out []int
	for _, w := range sorted {
		if w*10 < top*9 {
			out = append(out, w)
		}
	}
	return append(out, top)
}

// TopWidth is the widest variant for a w x h image: the image's own width,
// narrowed until the variant has at most maxPixels pixels (0: no cap).
func TopWidth(w, h, maxPixels int) int {
	if maxPixels <= 0 || w*h <= maxPixels {
		return w
	}
	top := int(math.Sqrt(float64(maxPixels) * float64(w) / float64(h)))
	for top > 1 && top*imaging.ScaledHeight(w, h, top) > maxPixels {
		top--
	}
	return max(top, 1)
}

// MemoryEstimate is roughly the most memory, in bytes, that processing a w x h
// image takes, for weighing uploads against a memory budget. It was measured on
// solid-colour PNGs (which compress to almost nothing, so they are the cheapest
// way to ask for a lot of work): decoding and the premultiplied copy take up to
// 12 bytes a pixel (16-bit PNGs), and encoding the largest variant about 170
// bytes a pixel for AVIF and 25 for WebP, JPEG or PNG.
func (o Options) MemoryEstimate(w, h int) int64 {
	source := int64(w) * int64(h)
	top := int64(TopWidth(w, h, o.MaxVariantPixels))
	top *= int64(imaging.ScaledHeight(w, h, int(top)))
	perPixel := int64(25)
	if slices.Contains(o.Modern, imaging.OutAVIF) {
		perPixel = 170
	}
	const base = 64 << 20
	return base + 12*source + perPixel*top
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

// Slug turns an upload's file name into the readable part of its variants' names.
func Slug(name string) string { return SlugOr(name, "image") }

// SlugOr is Slug, with fallback for a name with nothing readable in it.
func SlugOr(name, fallback string) string {
	base := strings.TrimSuffix(path.Base(strings.ReplaceAll(name, "\\", "/")), path.Ext(name))
	slug := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(base), "-"), "-")
	if len(slug) > 40 {
		slug = strings.TrimRight(slug[:40], "-")
	}
	if slug == "" || slug == "." {
		return fallback
	}
	return slug
}

// BaseName is an upload's file name without its folders (from either kind of
// slash), or "" when it has none.
func BaseName(name string) string {
	base := path.Base(strings.ReplaceAll(name, "\\", "/"))
	if base == "." || base == "/" {
		return ""
	}
	return base
}

// Process decodes data and encodes every variant. It does not touch the store.
func Process(data []byte, name string, opts Options) (Asset, []File, error) {
	if err := opts.Validate(); err != nil {
		return Asset{}, nil, err
	}
	decoded, err := imaging.Decode(data, opts.Limits)
	if err != nil {
		return Asset{}, nil, err
	}
	format := decoded.Format
	src := imaging.ToRGBA(decoded.Image)
	// The decoder's copy (up to 8 bytes a pixel, for 16-bit PNGs) can go now.
	decoded = imaging.Decoded{}
	fallback := imaging.OutJPEG
	if !imaging.Opaque(src) {
		fallback = imaging.OutPNG
	}
	outputs := append(slices.Clone(opts.Modern), fallback)
	width, height := src.Bounds().Dx(), src.Bounds().Dy()
	widths := Ladder(opts.Widths, TopWidth(width, height, opts.MaxVariantPixels))

	// Resize once per width, then encode every format of it. The full-size
	// source is dropped before encoding, which is the slow part, unless it is
	// itself the largest variant.
	sized := make([]*image.RGBA, len(widths))
	for i, w := range widths {
		sized[i] = imaging.Resize(src, w)
	}
	src = nil

	type job struct{ width, format int }
	jobs := make([]job, 0, len(widths)*len(outputs))
	for f := range outputs {
		for w := range widths {
			jobs = append(jobs, job{w, f})
		}
	}
	results := make([][]byte, len(jobs))
	errs := make([]error, len(jobs))
	workers := opts.Workers
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	var wg sync.WaitGroup
	next := make(chan int)
	for range min(workers, len(jobs)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range next {
				j := jobs[i]
				results[i], errs[i] = imaging.Encode(sized[j.width], outputs[j.format], opts.Quality)
			}
		}()
	}
	for i := range jobs {
		next <- i
	}
	close(next)
	wg.Wait()

	slug := Slug(name)
	asset := Asset{
		ID:             IDFor(data),
		Hash:           "sha256:" + SourceHash(data),
		Width:          width,
		Height:         height,
		MimeType:       fallback.MimeType(),
		OriginalName:   BaseName(name),
		OriginalFormat: string(format),
		OriginalBytes:  len(data),
		Fingerprint:    opts.Fingerprint(),
	}
	files := make([]File, 0, len(jobs))
	for i, j := range jobs {
		if errs[i] != nil {
			return Asset{}, nil, errs[i]
		}
		out := outputs[j.format]
		b := sized[j.width].Bounds()
		sum := FileHash(results[i])
		fileName := fmt.Sprintf("%s-%dw.%s.%s", slug, b.Dx(), sum[:12], out.Ext())
		files = append(files, File{Name: fileName, MimeType: out.MimeType(), Data: results[i]})
		asset.Variants = append(asset.Variants, Variant{
			File: fileName, MimeType: out.MimeType(), Width: b.Dx(), Height: b.Dy(), Bytes: len(results[i]), SHA256: sum,
		})
		if out == fallback && j.width == len(widths)-1 {
			asset.File = fileName
		}
	}
	return asset, files, nil
}

// Ref is an asset as the site document stores it (an `AssetRef` in
// website/schema/site-document.schema.json), with every file's URL under base.
type Ref struct {
	ID       string         `json:"id"`
	Type     string         `json:"type"`
	URL      string         `json:"url"`
	Hash     string         `json:"hash"`
	MimeType string         `json:"mimeType"`
	Width    int            `json:"width,omitempty"`
	Height   int            `json:"height,omitempty"`
	Variants []VariantRef   `json:"variants,omitempty"`
	Model    *Model         `json:"model,omitempty"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

// VariantRef is a Variant with its URL.
type VariantRef struct {
	URL string `json:"url"`
	Variant
}

// Ref builds the document's reference to the asset, with files served under
// base (for example `https://assets.example.com/files`).
func (a Asset) Ref(base string) Ref {
	base = strings.TrimRight(base, "/")
	if a.Type == TypeModel {
		return a.modelRef(base)
	}
	ref := Ref{
		ID:       a.ID,
		Type:     "image",
		URL:      base + "/" + a.File,
		Hash:     a.Hash,
		MimeType: a.MimeType,
		Width:    a.Width,
		Height:   a.Height,
		Variants: make([]VariantRef, len(a.Variants)),
		Metadata: a.metadata(),
	}
	for i, v := range a.Variants {
		ref.Variants[i] = VariantRef{URL: base + "/" + v.File, Variant: v}
	}
	return ref
}

func (a Asset) modelRef(base string) Ref {
	return Ref{
		ID:       a.ID,
		Type:     TypeModel,
		URL:      base + "/" + a.File,
		Hash:     a.Hash,
		MimeType: a.MimeType,
		Model:    a.Model,
		Metadata: a.metadata(),
	}
}

func (a Asset) metadata() map[string]any {
	m := map[string]any{"originalFormat": a.OriginalFormat, "originalBytes": a.OriginalBytes}
	if a.OriginalName != "" {
		m["originalName"] = a.OriginalName
	}
	return m
}
