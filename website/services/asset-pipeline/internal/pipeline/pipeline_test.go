package pipeline

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"reflect"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
)

func photo(t *testing.T, w, h int, alpha bool) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			a := uint8(255)
			if alpha && x < w/2 {
				a = 100
			}
			img.SetNRGBA(x, y, color.NRGBA{uint8(x), uint8(y), uint8(x ^ y), a})
		}
	}
	var buf bytes.Buffer
	var err error
	if alpha {
		err = png.Encode(&buf, img)
	} else {
		err = jpeg.Encode(&buf, img, &jpeg.Options{Quality: 90})
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func smallOptions() Options {
	opts := DefaultOptions()
	opts.Widths = []int{100, 200, 400}
	return opts
}

func TestLadder(t *testing.T) {
	cases := []struct {
		source int
		want   []int
	}{
		{4000, []int{320, 640, 960, 1280, 1920, 2560}},
		{2560, []int{320, 640, 960, 1280, 1920, 2560}},
		{1300, []int{320, 640, 960, 1300}}, // 1280 is within 10% of 1300
		{1000, []int{320, 640, 1000}},
		{320, []int{320}},
		{50, []int{50}},
	}
	for _, tc := range cases {
		if got := Ladder(DefaultWidths, tc.source); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("Ladder(%d) = %v, want %v", tc.source, got, tc.want)
		}
	}
	if got := Ladder([]int{640, 320, 640}, 5000); !reflect.DeepEqual(got, []int{320, 640}) {
		t.Errorf("unsorted ladder: %v", got)
	}
}

func TestSlug(t *testing.T) {
	cases := map[string]string{
		"Holiday Photo.JPG":              "holiday-photo",
		`C:\Users\me\Pictures\café.png`:  "caf",
		"../../etc/passwd":               "passwd",
		"":                               "image",
		"...":                            "image",
		"日本.jpg":                         "image",
		strings.Repeat("a", 60) + ".png": strings.Repeat("a", 40),
	}
	for in, want := range cases {
		if got := Slug(in); got != want {
			t.Errorf("Slug(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestProcessOpaquePhoto(t *testing.T) {
	data := photo(t, 400, 300, false)
	asset, files, err := Process(data, "My Photo.jpg", smallOptions())
	if err != nil {
		t.Fatal(err)
	}
	if asset.ID != IDFor(data) || !IDPattern.MatchString(asset.ID) {
		t.Errorf("id %q", asset.ID)
	}
	if asset.Width != 400 || asset.Height != 300 || asset.MimeType != "image/jpeg" || asset.OriginalFormat != "jpeg" {
		t.Errorf("asset %+v", asset)
	}
	if !strings.HasPrefix(asset.Hash, "sha256:") || len(asset.Hash) != 7+64 {
		t.Errorf("hash %q", asset.Hash)
	}
	// 3 widths x (avif, webp, jpeg).
	if len(files) != 9 || len(asset.Variants) != 9 {
		t.Fatalf("%d files, %d variants", len(files), len(asset.Variants))
	}
	if !strings.HasPrefix(asset.File, "my-photo-400w.") || !strings.HasSuffix(asset.File, ".jpg") {
		t.Errorf("default file %q", asset.File)
	}
	seen := map[string]bool{}
	for i, v := range asset.Variants {
		f := files[i]
		if f.Name != v.File || !FilePattern.MatchString(v.File) || seen[v.File] {
			t.Errorf("variant file %q (file %q)", v.File, f.Name)
		}
		seen[v.File] = true
		if v.Bytes != len(f.Data) || v.MimeType != f.MimeType {
			t.Errorf("variant %q does not describe its file", v.File)
		}
		if sum := sha256.Sum256(f.Data); v.SHA256 != hex.EncodeToString(sum[:]) || NameHash(v.File) != v.SHA256[:12] {
			t.Errorf("variant %q has hash %q", v.File, v.SHA256)
		}
		format, err := imaging.Sniff(f.Data)
		if err != nil || format.MimeType() != v.MimeType {
			t.Errorf("%q holds %q", v.File, format)
		}
		decoded, err := imaging.Decode(f.Data, imaging.DefaultLimits)
		if err != nil {
			t.Fatalf("%q: %v", v.File, err)
		}
		if b := decoded.Image.Bounds(); b.Dx() != v.Width || b.Dy() != v.Height {
			t.Errorf("%q is %v, says %dx%d", v.File, b, v.Width, v.Height)
		}
	}
	widths := map[int]int{}
	for _, v := range asset.Variants {
		widths[v.Width] = v.Height
	}
	if !reflect.DeepEqual(widths, map[int]int{100: 75, 200: 150, 400: 300}) {
		t.Errorf("widths %v", widths)
	}
}

func TestProcessTransparentImageFallsBackToPNG(t *testing.T) {
	opts := smallOptions()
	opts.Modern = []imaging.Output{imaging.OutWebP}
	asset, _, err := Process(photo(t, 200, 100, true), "logo.png", opts)
	if err != nil {
		t.Fatal(err)
	}
	if asset.MimeType != "image/png" || !strings.HasSuffix(asset.File, ".png") {
		t.Errorf("fallback %q %q", asset.MimeType, asset.File)
	}
	types := map[string]int{}
	for _, v := range asset.Variants {
		types[v.MimeType]++
	}
	if !reflect.DeepEqual(types, map[string]int{"image/webp": 2, "image/png": 2}) {
		t.Errorf("types %v", types)
	}
}

func TestProcessIsDeterministic(t *testing.T) {
	data := photo(t, 200, 120, false)
	a, _, err := Process(data, "a.jpg", smallOptions())
	if err != nil {
		t.Fatal(err)
	}
	b, _, err := Process(data, "a.jpg", smallOptions())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("two runs differ:\n%+v\n%+v", a, b)
	}
}

func TestProcessRejectsBadInput(t *testing.T) {
	if _, _, err := Process([]byte("<svg/>"), "x.svg", smallOptions()); err == nil {
		t.Error("SVG accepted")
	}
	bad := smallOptions()
	bad.Widths = []int{5}
	if _, _, err := Process(photo(t, 20, 20, false), "x.jpg", bad); err == nil {
		t.Error("bad options accepted")
	}
}

func TestFingerprint(t *testing.T) {
	a := DefaultOptions()
	b := DefaultOptions()
	b.Widths = []int{2560, 1920, 1280, 960, 640, 320}
	b.Workers = 7
	b.Limits.MaxPixels = 10
	if a.Fingerprint() != b.Fingerprint() {
		t.Error("width order, workers or limits changed the fingerprint")
	}
	b.Quality.AVIF++
	if a.Fingerprint() == b.Fingerprint() {
		t.Error("quality did not change the fingerprint")
	}
	c := DefaultOptions()
	c.Modern = c.Modern[:1]
	if a.Fingerprint() == c.Fingerprint() {
		t.Error("formats did not change the fingerprint")
	}
	d := DefaultOptions()
	d.MaxVariantPixels = 0
	if a.Fingerprint() == d.Fingerprint() {
		t.Error("the variant size cap did not change the fingerprint")
	}
}

// M1: a tall image's largest variant is narrowed so it has at most
// MaxVariantPixels pixels; the AVIF encoder's memory grows with it.
func TestTopWidth(t *testing.T) {
	cases := []struct{ w, h, max, want int }{
		{4000, 3000, 2560 * 2560, 2956}, // above the ladder's 2560, so no change
		{2000, 8000, 2560 * 2560, 1280},
		{2560, 16384, 2560 * 2560, 1011},
		{100, 100, 0, 100},
		{100, 100, 2560 * 2560, 100},
	}
	for _, tc := range cases {
		got := TopWidth(tc.w, tc.h, tc.max)
		if got != tc.want {
			t.Errorf("TopWidth(%d, %d, %d) = %d, want %d", tc.w, tc.h, tc.max, got, tc.want)
		}
		if tc.max > 0 && got < tc.w && got*imaging.ScaledHeight(tc.w, tc.h, got) > tc.max {
			t.Errorf("TopWidth(%d, %d) = %d is over the cap", tc.w, tc.h, got)
		}
	}

	opts := smallOptions()
	opts.MaxVariantPixels = 100 * 400
	asset, _, err := Process(photo(t, 300, 1200, false), "tall.jpg", opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range asset.Variants {
		if v.Width*v.Height > opts.MaxVariantPixels {
			t.Errorf("variant %dx%d is over the cap", v.Width, v.Height)
		}
	}
	if top := asset.Variants[len(asset.Variants)-1]; top.Width != 100 || top.Height != 400 {
		t.Errorf("largest variant %dx%d, want 100x400", top.Width, top.Height)
	}
}

func TestMemoryEstimate(t *testing.T) {
	opts := DefaultOptions()
	small, large := opts.MemoryEstimate(640, 480), opts.MemoryEstimate(7000, 7000)
	if small >= 150<<20 || large < 1<<30 || large > 2<<30 {
		t.Errorf("estimates %d MB and %d MB", small>>20, large>>20)
	}
	// A tall image costs no more to encode than the capped variant.
	if tall := opts.MemoryEstimate(2560, 16384); tall > large {
		t.Errorf("tall image estimated at %d MB, more than a 7000x7000 one", tall>>20)
	}
	opts.Modern = []imaging.Output{imaging.OutWebP}
	if opts.MemoryEstimate(7000, 7000) >= large {
		t.Error("leaving out AVIF did not lower the estimate")
	}
}

func TestRef(t *testing.T) {
	asset, _, err := Process(photo(t, 200, 100, false), "pic.jpg", smallOptions())
	if err != nil {
		t.Fatal(err)
	}
	ref := asset.Ref("https://assets.example.com/files/")
	if ref.URL != "https://assets.example.com/files/"+asset.File || ref.Type != "image" {
		t.Errorf("ref %+v", ref)
	}
	raw, err := json.Marshal(ref)
	if err != nil {
		t.Fatal(err)
	}
	var generic map[string]any
	_ = json.Unmarshal(raw, &generic)
	variant := generic["variants"].([]any)[0].(map[string]any)
	for _, key := range []string{"url", "file", "mimeType", "width", "height", "bytes", "sha256"} {
		if _, ok := variant[key]; !ok {
			t.Errorf("variant JSON has no %q: %v", key, variant)
		}
	}
	if generic["metadata"].(map[string]any)["originalName"] != "pic.jpg" {
		t.Errorf("metadata %v", generic["metadata"])
	}
}

func TestNameHash(t *testing.T) {
	for name, want := range map[string]string{
		"hero-640w.3f9a1c2b7d4e.avif":    "3f9a1c2b7d4e",
		"a-b-c-1w.0123456789ab.png":      "0123456789ab",
		"hero-640w.3f9a1c2b7d4.avif":     "",
		"../hero-640w.3f9a1c2b7d4e.avif": "",
	} {
		if got := NameHash(name); got != want {
			t.Errorf("NameHash(%q) = %q, want %q", name, got, want)
		}
	}
}
