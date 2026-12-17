package pipeline

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
)

// L1: the renderer checks variant file names with its own copy of FilePattern
// (ASSET_FILE_PATTERN in packages/renderer/src/assets.ts). They must stay the
// same pattern, except that Go also caps the name's length and the width's
// digits: whatever Process names a file, the renderer has to accept.
func TestRendererFilePatternMatchesGo(t *testing.T) {
	const path = "../../../../packages/renderer/src/assets.ts"
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^export const ASSET_FILE_PATTERN = /(.+)/;$`).FindSubmatch(source)
	if m == nil {
		t.Fatalf("no ASSET_FILE_PATTERN regex literal in %s", path)
	}
	ts := string(m[1])

	caps := strings.NewReplacer(`(?:[a-z0-9-]{0,47})`, `[a-z0-9-]*`, `[0-9]{1,5}`, `[0-9]+`)
	if loose := caps.Replace(FilePattern.String()); loose == FilePattern.String() {
		t.Fatalf("FilePattern %s no longer has the length caps this test strips", FilePattern)
	} else if loose != ts {
		t.Fatalf("the patterns differ:\n  Go, without its caps: %s\n  renderer:             %s", loose, ts)
	}

	renderer, err := regexp.Compile(ts)
	if err != nil {
		t.Fatalf("ASSET_FILE_PATTERN is not a pattern Go can check: %v", err)
	}
	// Names Process really makes, at the edges of what it makes.
	var names []string
	for _, name := range []string{"photo.jpg", strings.Repeat("ab", 40) + ".png", "über café!.gif", "x"} {
		opts := smallOptions()
		opts.Modern = nil
		asset, _, err := Process(photo(t, 17, 9, false), name, opts)
		if err != nil {
			t.Fatal(err)
		}
		for _, v := range asset.Variants {
			names = append(names, v.File)
		}
	}
	for _, ext := range []string{"avif", "webp", "jpg", "png"} {
		names = append(names, fmt.Sprintf("%s-8192w.0123456789ab.%s", strings.Repeat("z", 40), ext))
	}
	for _, name := range names {
		if !FilePattern.MatchString(name) {
			t.Errorf("Go rejects a name it makes: %q", name)
		}
		if !renderer.MatchString(name) {
			t.Errorf("the renderer rejects %q, which the pipeline makes", name)
		}
	}
	for _, name := range []string{
		"Photo-320w.0123456789ab.jpg", "photo-320w.0123456789AB.jpg", "photo-320w.0123456789a.jpg",
		"photo-320.0123456789ab.jpg", "photo-320w.0123456789ab.gif", "../photo-320w.0123456789ab.jpg",
		"-photo-320w.0123456789ab.jpg", "photo-320w.0123456789ab.jpg/x",
	} {
		if FilePattern.MatchString(name) || renderer.MatchString(name) {
			t.Errorf("%q accepted (Go %v, renderer %v)", name, FilePattern.MatchString(name), renderer.MatchString(name))
		}
	}
}

// pb-host finds the files a deployed site links with LINKED_FILE
// (apps/host/src/store.ts), and pb-api those a document names with linkedFile
// (platform/internal/assetgc/live.go), for the garbage collector's live set:
// each must find every name the pipeline makes, whole, wherever it is written.
func TestLinkedFilePatternsFindGoNames(t *testing.T) {
	for path, literal := range map[string]string{
		"../../../../apps/host/src/store.ts":         `(?m)^export const LINKED_FILE = /(.+)/g;$`,
		"../../../platform/internal/assetgc/live.go": "(?m)^\\tlinkedFile = regexp.MustCompile\\(`(.+)`\\)$",
	} {
		source, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		m := regexp.MustCompile(literal).FindSubmatch(source)
		if m == nil {
			t.Fatalf("no file name pattern in %s", path)
		}
		checkLinkedFilePattern(t, path, regexp.MustCompile(string(m[1])))
	}
}

func checkLinkedFilePattern(t *testing.T, path string, found *regexp.Regexp) {
	names := []string{strings.Repeat("z", 48) + ".0123456789ab.glb", "a.0123456789ab.glb"}
	for _, ext := range []string{"avif", "webp", "jpg", "png"} {
		names = append(names, strings.Repeat("y", 48)+"-8192w.0123456789ab."+ext, "a-1w.0123456789ab."+ext)
	}
	for _, name := range names {
		if !IsFileName(name) {
			t.Fatalf("%q is not a pipeline name", name)
		}
		for _, text := range []string{name, `src="https://assets.example/files/` + name + `"`, name + " 640w, " + name} {
			if got := found.FindString(text); got != name {
				t.Errorf("in %q %s finds %q, not %q", text, path, got, name)
			}
		}
	}
}
