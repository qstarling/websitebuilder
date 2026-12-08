package docschema

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// corpus is website/testdata/documents, shared with packages/document's parity.test.ts.
const corpus = "../../../../testdata/documents"

func newValidator(t *testing.T) *Validator {
	t.Helper()
	v, err := New(Options{})
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func corpusFiles(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(corpus, dir, "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no corpus in %s: %v", dir, err)
	}
	return files
}

func check(t *testing.T, v *Validator, file string) Result {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := ScanJSON(data, MaxDepth); err != nil {
		t.Fatal(err)
	}
	r, err := v.Check(context.Background(), data)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestCorpusValid(t *testing.T) {
	v := newValidator(t)
	for _, file := range corpusFiles(t, "valid") {
		t.Run(filepath.Base(file), func(t *testing.T) {
			if r := check(t, v, file); !r.OK() {
				t.Errorf("refused: %+v", r.Issues)
			}
		})
	}
}

type expectation struct {
	Code  string   `json:"code"`
	Paths []string `json:"paths"`
}

func TestCorpusInvalid(t *testing.T) {
	v := newValidator(t)
	data, err := os.ReadFile(filepath.Join(corpus, "expected.json"))
	if err != nil {
		t.Fatal(err)
	}
	var expected map[string]expectation
	if err := json.Unmarshal(data, &expected); err != nil {
		t.Fatal(err)
	}
	files := corpusFiles(t, "invalid")
	if len(files) != len(expected) {
		t.Errorf("%d refused documents, %d expectations", len(files), len(expected))
	}
	for _, file := range files {
		name := filepath.Base(file)
		t.Run(name, func(t *testing.T) {
			want, ok := expected[name]
			if !ok {
				t.Fatal("expected.json has no entry")
			}
			r := check(t, v, file)
			code := "invalid-document"
			if r.UnsupportedVersion {
				code = "unsupported-schema-version"
			}
			if r.OK() || code != want.Code {
				t.Fatalf("got %s %+v, want %s", code, r.Issues, want.Code)
			}
			if len(want.Paths) > 0 {
				var got []string
				for _, issue := range r.Issues {
					got = append(got, issue.Path)
				}
				slices.Sort(got)
				slices.Sort(want.Paths)
				if !slices.Equal(got, want.Paths) {
					t.Errorf("paths %v, want %v", got, want.Paths)
				}
			}
		})
	}
}

func TestColorVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(corpus, "colors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct{ Valid, Invalid []string }
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, c := range vectors.Valid {
		if !IsCSSColor(c) {
			t.Errorf("%q refused", c)
		}
	}
	for _, c := range vectors.Invalid {
		if IsCSSColor(c) {
			t.Errorf("%q accepted", c)
		}
	}
}

func TestFormats(t *testing.T) {
	for _, tc := range []struct {
		valid func(string) bool
		in    string
		want  bool
	}{
		{isDateTime, "2026-01-02T03:04:05Z", true},
		{isDateTime, "2026-01-02t03:04:05.123+0530", true},
		{isDateTime, "2026-01-02 03:04:05-01", true},
		{isDateTime, "2026-01-02T03:04:05", false},
		{isDateTime, "2026-01-02T03:04:05+24:00", false},
		{isDateTime, "2026-13-02T03:04:05Z", false},
		{isDateTime, "2026-01-02T03:04:05ZT", false},
		{isURI, "mailto:a@example.com", true},
		{isURI, "https://example.com/a b", false},
		{isURI, "https://Kelvin.example/", false},
		{isURIReference, "../a?b#c", true},
		{isURIReference, "a\\b", false},
	} {
		if got := tc.valid(tc.in); got != tc.want {
			t.Errorf("%q: got %v", tc.in, got)
		}
	}
}

func TestTranslateJSPattern(t *testing.T) {
	for in, want := range map[string]string{
		`^a\sb$`:     `^a[` + jsWhitespaceClass + `]b$`,
		`[\s,]`:      `[` + jsWhitespaceClass + `,]`,
		`\S+`:        `[^` + jsWhitespaceClass + `]+`,
		`a.b`:        `a[^\n\r\x{2028}\x{2029}]b`,
		`[.]\.\d\\s`: `[.]\.\d\\s`,
	} {
		if got := translateJSPattern(in); got != want {
			t.Errorf("%s: got %s, want %s", in, got, want)
		}
	}
}

func TestScanJSON(t *testing.T) {
	deep := func(n int) []byte { return []byte(strings.Repeat("[", n) + strings.Repeat("]", n)) }
	if err := ScanJSON(deep(MaxDepth), MaxDepth); err != nil {
		t.Errorf("depth %d: %v", MaxDepth, err)
	}
	if err := ScanJSON(deep(MaxDepth+1), MaxDepth); !errors.Is(err, ErrTooDeep) {
		t.Errorf("depth %d: %v", MaxDepth+1, err)
	}
	// Brackets in strings, escaped quotes included, do not count.
	if err := ScanJSON([]byte(`{"a":"[[[[\"[[[[","b":{}}`), 2); err != nil {
		t.Errorf("brackets in strings: %v", err)
	}
	if err := ScanJSON([]byte("{\"a\":\"\xff\"}"), MaxDepth); !errors.Is(err, ErrNotUTF8) {
		t.Errorf("invalid UTF-8: %v", err)
	}
}

func TestBusyAndTimeout(t *testing.T) {
	v, err := New(Options{Concurrency: 1, Timeout: 20 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	v.sem <- struct{}{} // every turn taken
	if _, err := v.Check(context.Background(), []byte(`{}`)); !errors.Is(err, ErrBusy) {
		t.Errorf("got %v, want ErrBusy", err)
	}
	<-v.sem
	if r, err := v.Check(context.Background(), []byte(`{}`)); err != nil || r.OK() || !r.UnsupportedVersion {
		t.Errorf("got %+v, %v", r, err)
	}
}

func TestIssues(t *testing.T) {
	v := newValidator(t)
	if v.SchemaVersion() != 11 {
		t.Errorf("schema version %d", v.SchemaVersion())
	}
	r, err := v.Check(context.Background(), []byte(`{"schemaVersion":11,"pages":{},"nodes":{},"animations":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	// Only the editor's own message for the missing tokens, not the schema's as well.
	if len(r.Issues) != 1 || r.Issues[0] != (Issue{Path: "/tokens", Message: "is required"}) {
		t.Errorf("issues %+v", r.Issues)
	}
	r, _ = v.Check(context.Background(), []byte(`not json`))
	if r.OK() {
		t.Error("not JSON was accepted")
	}
}
