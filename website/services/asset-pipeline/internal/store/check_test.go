package store

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

// asset makes an image asset of one file holding data, named by its hash as Process names it.
func asset(id string, data string) (pipeline.Asset, []pipeline.File) {
	sum := pipeline.FileHash([]byte(data))
	file := pipeline.File{Name: "pic-100w." + sum[:12] + ".jpg", MimeType: "image/jpeg", Data: []byte(data)}
	return pipeline.Asset{
		ID: id, Hash: "sha256:" + strings.Repeat("ab", 32), File: file.Name, MimeType: "image/jpeg",
		Variants: []pipeline.Variant{{File: file.Name, MimeType: "image/jpeg", Width: 100, Height: 50, Bytes: len(data), SHA256: sum}},
	}, []pipeline.File{file}
}

func TestCheck(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	check := func(verify bool) *Report {
		t.Helper()
		r, err := Check(s.Root(), verify, now)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	good, files := asset("img-0000000000000001", "good bytes")
	if err := s.Put(good, files); err != nil {
		t.Fatal(err)
	}
	if r := check(true); len(r.Problems)+len(r.Warnings)+len(r.Notes) != 0 || r.Assets != 1 || r.Files != 1 || !r.Hashes[strings.Repeat("ab", 32)] {
		t.Fatalf("a sound store: %+v", r)
	}

	// A file whose bytes changed but not its size: only -verify reads it.
	changed, files := asset("img-0000000000000002", "changed")
	_ = s.Put(changed, files)
	_ = os.WriteFile(filepath.Join(s.Root(), "files", changed.File), []byte("CHANGED"), 0o644)
	if r := check(false); len(r.Problems) != 0 {
		t.Errorf("without -verify: %v", r.Problems)
	}
	if r := check(true); len(r.Problems) != 1 || !strings.Contains(r.Problems[0], "do not match its SHA-256") {
		t.Errorf("with -verify: %v", r.Problems)
	}
	_ = os.Remove(filepath.Join(s.Root(), "assets", changed.ID+".json"))

	write := func(name, data string) { _ = os.WriteFile(filepath.Join(s.Root(), name), []byte(data), 0o644) }
	missing, _ := asset("img-0000000000000003", "missing")
	_ = s.Put(missing, nil)
	short, files := asset("img-0000000000000004", "short")
	_ = s.Put(short, files)
	write("files/"+short.File, "shor")
	write("assets/img-0000000000000005.json", "{")
	write("assets/img-0000000000000006.json", `{"id":"img-0000000000000001"}`)
	write("assets/mdl-0000000000000007.json", `{"id":"mdl-0000000000000007","type":"model","file":"m.0123456789ab.glb"}`)
	noDefault, files := asset("img-0000000000000008", "no default")
	noDefault.File = "pic-200w.0123456789ab.jpg"
	_ = s.Put(noDefault, files)
	write("assets/notes.txt", "")
	write("files/pic-1w.0123456789ab.jpg", "nobody's")
	write("files/.tmp-old", "")
	write("assets/.tmp-new", "")
	_ = os.Chtimes(filepath.Join(s.Root(), "files/.tmp-old"), now.Add(-2*time.Hour), now.Add(-2*time.Hour))

	r := check(false)
	for _, want := range []string{
		"img-0000000000000003: pic-100w." + pipeline.FileHash([]byte("missing"))[:12] + ".jpg: missing",
		"img-0000000000000004: pic-100w." + pipeline.FileHash([]byte("short"))[:12] + ".jpg: 4 bytes, but the record says 5",
		"img-0000000000000005: unexpected end of JSON input",
		`img-0000000000000006: the record is of "img-0000000000000001"`,
		"mdl-0000000000000007 names no files",
		`img-0000000000000008: its default file "pic-200w.0123456789ab.jpg" is not one of its variants`,
	} {
		if !strings.Contains(strings.Join(r.Problems, "\n"), "asset "+want) {
			t.Errorf("no problem %q in %v", want, r.Problems)
		}
	}
	if len(r.Problems) != 7 || len(r.Warnings) != 1 || !strings.Contains(r.Warnings[0], "files/.tmp-old") ||
		strings.Join(r.Notes, "\n") != "assets/notes.txt is not an asset record\n2 files in files/ are named by no asset record" {
		t.Errorf("problems %v, warnings %v, notes %v", r.Problems, r.Warnings, r.Notes)
	}
	if _, err := Check(filepath.Join(s.Root(), "nothing"), false, now); err == nil {
		t.Error("a store that is not there")
	}
}

// A quarantined record is checked as a stored one, with its files in the
// store's files or any day's of the quarantine: what restoring it needs.
func TestCheckQuarantine(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	quarantine := func(day, id, data string, fileIn string) pipeline.Asset {
		a, files := asset(id, data)
		if err := s.Put(a, files); err != nil {
			t.Fatal(err)
		}
		for _, sub := range []string{"assets", "files"} {
			_ = os.MkdirAll(filepath.Join(s.Root(), "gc", "quarantine", day, sub), 0o755)
		}
		_ = os.Rename(filepath.Join(s.Root(), "assets", id+".json"), filepath.Join(s.Root(), "gc", "quarantine", day, "assets", id+".json"))
		if fileIn != "store" {
			_ = os.Rename(filepath.Join(s.Root(), "files", a.File), filepath.Join(s.Root(), "gc", "quarantine", fileIn, "files", a.File))
		}
		return a
	}
	quarantine("2026-03-01", "img-0000000000000001", "in its day", "2026-03-01")
	quarantine("2026-03-02", "img-0000000000000002", "in the store", "store")
	quarantine("2026-03-02", "img-0000000000000003", "in another day", "2026-03-01")
	gone := quarantine("2026-03-02", "img-0000000000000004", "gone", "2026-03-02")
	changed := quarantine("2026-03-02", "img-0000000000000005", "changed", "2026-03-02")
	r, err := Check(s.Root(), false, time.Now())
	if err != nil || len(r.Problems) != 0 || r.Assets != 0 || !slices.Contains(r.Notes, "5 quarantined assets checked, with the files restoring them needs") {
		t.Fatalf("a sound quarantine: %+v %v", r, err)
	}
	day := filepath.Join(s.Root(), "gc", "quarantine", "2026-03-02", "files")
	_ = os.Remove(filepath.Join(day, gone.File))
	_ = os.WriteFile(filepath.Join(day, changed.File), []byte("CHANGED"), 0o644)
	if r, _ := Check(s.Root(), false, time.Now()); len(r.Problems) != 1 || !strings.Contains(r.Problems[0], "quarantined asset "+gone.ID+" (2026-03-02): "+gone.File+": missing") {
		t.Errorf("a file gone: %v", r.Problems)
	}
	if r, _ := Check(s.Root(), true, time.Now()); len(r.Problems) != 2 || !strings.Contains(r.Problems[1], changed.ID) || !strings.Contains(r.Problems[1], "SHA-256") {
		t.Errorf("with -verify: %v", r.Problems)
	}
}
