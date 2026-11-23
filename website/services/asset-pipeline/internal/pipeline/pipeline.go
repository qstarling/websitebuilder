// Package pipeline turns one uploaded image into the set of responsive,
// content-hashed variants the published site serves.
package pipeline

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image"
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
	return nil
}

// Fingerprint identifies everything that affects the output besides the image
// itself, so the store can tell whether stored variants are still current.
func (o Options) Fingerprint() string {
	widths := slices.Clone(o.Widths)
	slices.Sort(widths)
	payload, _ := json.Marshal(struct {
		Version int
		Widths  []int
		Modern  []imaging.Output
		Quality imaging.Quality
	}{Version, slices.Compact(widths), o.Modern, o.Quality})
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
}

// Asset is a processed image as the store keeps it. URLs are not stored: they
// depend on where the store is served from, so they are added by Ref.
type Asset struct {
	ID string `json:"id"`
	// Hash is the SHA-256 of the uploaded bytes, as `sha256:<hex>`.
	Hash string `json:"hash"`
	// Width and Height are the upright source's size in pixels.
	Width  int `json:"width"`
	Height int `json:"height"`
	// File is the default variant: the fallback format at the largest width.
	File     string    `json:"file"`
	MimeType string    `json:"mimeType"`
	Variants []Variant `json:"variants"`

	OriginalName   string `json:"originalName,omitempty"`
	OriginalFormat string `json:"originalFormat"`
	OriginalBytes  int    `json:"originalBytes"`
	Fingerprint    string `json:"fingerprint"`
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

// IDPattern matches asset ids made by IDFor.
var IDPattern = regexp.MustCompile(`^img-[0-9a-f]{16}$`)

// FilePattern matches variant file names made by Process.
var FilePattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,47})-[0-9]{1,5}w\.[0-9a-f]{12}\.(?:avif|webp|jpg|png)$`)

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

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

// Slug turns an upload's file name into the readable part of its variants' names.
func Slug(name string) string {
	base := strings.TrimSuffix(path.Base(strings.ReplaceAll(name, "\\", "/")), path.Ext(name))
	slug := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(base), "-"), "-")
	if len(slug) > 40 {
		slug = strings.TrimRight(slug[:40], "-")
	}
	if slug == "" || slug == "." {
		return "image"
	}
	return slug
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
	src := imaging.ToRGBA(decoded.Image)
	fallback := imaging.OutJPEG
	if !imaging.Opaque(src) {
		fallback = imaging.OutPNG
	}
	outputs := append(slices.Clone(opts.Modern), fallback)
	widths := Ladder(opts.Widths, src.Bounds().Dx())

	// Resize once per width, then encode every format of it.
	sized := make([]*image.RGBA, len(widths))
	for i, w := range widths {
		sized[i] = imaging.Resize(src, w)
	}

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
		Width:          src.Bounds().Dx(),
		Height:         src.Bounds().Dy(),
		MimeType:       fallback.MimeType(),
		OriginalName:   path.Base(strings.ReplaceAll(name, "\\", "/")),
		OriginalFormat: string(decoded.Format),
		OriginalBytes:  len(data),
		Fingerprint:    opts.Fingerprint(),
	}
	if asset.OriginalName == "." || asset.OriginalName == "/" {
		asset.OriginalName = ""
	}
	files := make([]File, 0, len(jobs))
	for i, j := range jobs {
		if errs[i] != nil {
			return Asset{}, nil, errs[i]
		}
		out := outputs[j.format]
		b := sized[j.width].Bounds()
		sum := sha256.Sum256(results[i])
		fileName := fmt.Sprintf("%s-%dw.%s.%s", slug, b.Dx(), hex.EncodeToString(sum[:])[:12], out.Ext())
		files = append(files, File{Name: fileName, MimeType: out.MimeType(), Data: results[i]})
		asset.Variants = append(asset.Variants, Variant{
			File: fileName, MimeType: out.MimeType(), Width: b.Dx(), Height: b.Dy(), Bytes: len(results[i]),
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
	Width    int            `json:"width"`
	Height   int            `json:"height"`
	Variants []VariantRef   `json:"variants"`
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
	ref := Ref{
		ID:       a.ID,
		Type:     "image",
		URL:      base + "/" + a.File,
		Hash:     a.Hash,
		MimeType: a.MimeType,
		Width:    a.Width,
		Height:   a.Height,
		Variants: make([]VariantRef, len(a.Variants)),
		Metadata: map[string]any{"originalFormat": a.OriginalFormat, "originalBytes": a.OriginalBytes},
	}
	if a.OriginalName != "" {
		ref.Metadata["originalName"] = a.OriginalName
	}
	for i, v := range a.Variants {
		ref.Variants[i] = VariantRef{URL: base + "/" + v.File, Variant: v}
	}
	return ref
}
