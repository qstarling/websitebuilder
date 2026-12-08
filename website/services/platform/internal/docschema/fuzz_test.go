package docschema

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// FuzzScanJSON checks that ScanJSON never accepts JSON nested deeper than
// its limit, as encoding/json's decoder counts the nesting.
func FuzzScanJSON(f *testing.F) {
	f.Add([]byte(`{"a":[1,{"b":"]}["}]}`), uint8(2))
	f.Add([]byte(`["\"[[["]`), uint8(1))
	f.Add([]byte(`[[[]]]`), uint8(2))
	f.Fuzz(func(t *testing.T, data []byte, depth uint8) {
		if ScanJSON(data, int(depth)) != nil {
			return
		}
		if got, ok := nesting(data); ok && got > int(depth) {
			t.Fatalf("accepted %q at depth %d: it nests %d deep", data, depth, got)
		}
	})
}

// nesting is how deeply valid JSON's objects and arrays nest, by
// encoding/json's tokens; false for anything else.
func nesting(data []byte) (int, bool) {
	if !json.Valid(data) {
		return 0, false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	depth, deepest := 0, 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			return deepest, true
		}
		if err != nil {
			return 0, false
		}
		switch tok {
		case json.Delim('{'), json.Delim('['):
			depth++
			deepest = max(deepest, depth)
		case json.Delim('}'), json.Delim(']'):
			depth--
		}
	}
}

// maxFuzzDocument is the largest input FuzzCheckDocument checks: pb-api
// refuses larger bodies before checking them.
const maxFuzzDocument = 2 << 20

// FuzzCheckDocument checks documents, seeded with the shared corpus, as
// pb-api does: ScanJSON, then Check. A check that times out is a finding
// (one request could hold a turn for that long), and every issue's path must
// be a JSON pointer.
func FuzzCheckDocument(f *testing.F) {
	err := filepath.WalkDir(corpus, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(path) != ".json" {
			return err
		}
		data, err := os.ReadFile(path)
		if err == nil {
			f.Add(data)
		}
		return err
	})
	if err != nil {
		f.Fatal(err)
	}
	v, err := New(Options{Concurrency: 1, Timeout: 2 * time.Second})
	if err != nil {
		f.Fatal(err)
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > maxFuzzDocument || ScanJSON(data, MaxDepth) != nil {
			return
		}
		r, err := v.Check(context.Background(), data)
		if errors.Is(err, ErrTimeout) {
			t.Fatalf("the check of %d bytes took over 2 s", len(data))
		}
		if err != nil {
			t.Fatal(err)
		}
		for _, issue := range r.Issues {
			if !isPointer(issue.Path) {
				t.Fatalf("issue %q has path %q, not a JSON pointer", issue.Message, issue.Path)
			}
		}
	})
}

// isPointer reports whether p is a JSON pointer (RFC 6901): "" or
// "/"-separated segments, in which "~" is only ever "~0" or "~1".
func isPointer(p string) bool {
	if p != "" && !strings.HasPrefix(p, "/") {
		return false
	}
	for i := 0; i < len(p); i++ {
		if p[i] == '~' && (i+1 == len(p) || p[i+1] != '0' && p[i+1] != '1') {
			return false
		}
	}
	return true
}
