package store

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

func sample() (pipeline.Asset, []pipeline.File) {
	file := pipeline.File{Name: "pic-100w.0123456789ab.jpg", MimeType: "image/jpeg", Data: []byte("jpeg bytes")}
	asset := pipeline.Asset{
		ID: "img-0123456789abcdef", Hash: "sha256:00", Width: 100, Height: 50, File: file.Name, MimeType: "image/jpeg",
		Variants: []pipeline.Variant{{File: file.Name, MimeType: "image/jpeg", Width: 100, Height: 50, Bytes: len(file.Data)}},
	}
	return asset, []pipeline.File{file}
}

func TestPutGet(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	asset, files := sample()
	if _, err := s.Get(asset.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get before Put: %v", err)
	}
	if s.Complete(asset) {
		t.Fatal("Complete before Put")
	}
	if err := s.Put(asset, files); err != nil {
		t.Fatal(err)
	}
	got, err := s.Get(asset.ID)
	if err != nil || got.File != asset.File || len(got.Variants) != 1 {
		t.Fatalf("Get = %+v, %v", got, err)
	}
	if !s.Complete(got) {
		t.Fatal("not Complete after Put")
	}
	p, err := s.FilePath(asset.File)
	if err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(p); string(data) != "jpeg bytes" {
		t.Fatalf("file holds %q", data)
	}
	// No temporary files are left behind.
	entries, _ := os.ReadDir(filepath.Join(s.Root(), "files"))
	if len(entries) != 1 {
		t.Fatalf("files folder has %d entries", len(entries))
	}
}

func TestPutGetModel(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := pipeline.File{Name: "chair.0123456789ab.glb", MimeType: "model/gltf-binary", Data: []byte("glTF")}
	asset := pipeline.Asset{
		ID: "mdl-0123456789abcdef", Type: pipeline.TypeModel, Hash: "sha256:00", File: file.Name,
		MimeType: file.MimeType, Model: &pipeline.Model{File: file.Name, Bytes: 4, Extensions: []string{}},
	}
	if s.Complete(asset) {
		t.Fatal("Complete before Put")
	}
	if err := s.Put(asset, []pipeline.File{file}); err != nil {
		t.Fatal(err)
	}
	got, err := s.Get(asset.ID)
	if err != nil || got.Type != pipeline.TypeModel || got.Model == nil || got.Model.File != file.Name || !s.Complete(got) {
		t.Fatalf("Get = %+v, %v", got, err)
	}
	if _, err := s.FilePath(file.Name); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"Chair.0123456789ab.glb", "chair.0123456789ab.gltf", "chair.0123456789ab.glb/x", "../chair.0123456789ab.glb"} {
		if _, err := s.FilePath(name); !errors.Is(err, ErrNotFound) {
			t.Errorf("%q: %v", name, err)
		}
	}
}

func TestPutKeepsExistingFiles(t *testing.T) {
	s, _ := Open(t.TempDir())
	asset, files := sample()
	_ = s.Put(asset, files)
	files[0].Data = []byte("different")
	if err := s.Put(asset, files); err != nil {
		t.Fatal(err)
	}
	p, _ := s.FilePath(asset.File)
	if data, _ := os.ReadFile(p); string(data) != "jpeg bytes" {
		t.Fatalf("immutable file was rewritten: %q", data)
	}
}

func TestRejectsUnsafeNames(t *testing.T) {
	s, _ := Open(t.TempDir())
	if err := os.WriteFile(filepath.Join(s.Root(), "secret.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../secret.txt", "..", "", "a/b-1w.0123456789ab.jpg", "pic-100w.0123456789ab.exe", "pic.jpg"} {
		if _, err := s.FilePath(name); !errors.Is(err, ErrNotFound) {
			t.Errorf("FilePath(%q) = %v", name, err)
		}
	}
	for _, id := range []string{"../assets/x", "img-XYZ", ""} {
		if _, err := s.Get(id); !errors.Is(err, ErrNotFound) {
			t.Errorf("Get(%q) = %v", id, err)
		}
	}
	asset, files := sample()
	files[0].Name = "../escape-1w.0123456789ab.jpg"
	if err := s.Put(asset, files); err == nil {
		t.Error("Put accepted a path")
	}
	asset.ID = "../x"
	if err := s.Put(asset, nil); err == nil {
		t.Error("Put accepted a bad id")
	}
}

func TestFilePathIgnoresSymlinks(t *testing.T) {
	s, _ := Open(t.TempDir())
	outside := filepath.Join(t.TempDir(), "outside")
	_ = os.WriteFile(outside, []byte("x"), 0o644)
	link := filepath.Join(s.Root(), "files", "pic-100w.0123456789ab.jpg")
	if err := os.Symlink(outside, link); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if _, err := s.FilePath("pic-100w.0123456789ab.jpg"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("symlink served: %v", err)
	}
}

func TestLockSerialisesOneID(t *testing.T) {
	s, _ := Open(t.TempDir())
	var inside, peak atomic.Int32
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			unlock := s.Lock("img-0000000000000000")
			n := inside.Add(1)
			if n > peak.Load() {
				peak.Store(n)
			}
			time.Sleep(2 * time.Millisecond)
			inside.Add(-1)
			unlock()
		}()
	}
	wg.Wait()
	if peak.Load() != 1 {
		t.Fatalf("%d holders at once", peak.Load())
	}
	if len(s.locks) != 0 {
		t.Fatalf("%d locks left", len(s.locks))
	}
}

// A record written before variants carried their full SHA-256 gets it from the
// file when read. A file whose bytes do not match its name gets none.
func TestGetFillsMissingHashes(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	good := []byte("webp bytes")
	sum := pipeline.FileHash(good)
	goodFile := pipeline.File{Name: "pic-100w." + sum[:12] + ".webp", MimeType: "image/webp", Data: good}
	asset, files := sample() // its file's name does not match its bytes
	asset.Variants = append(asset.Variants, pipeline.Variant{
		File: goodFile.Name, MimeType: "image/webp", Width: 100, Height: 50, Bytes: len(good),
	})
	if err := s.Put(asset, append(files, goodFile)); err != nil {
		t.Fatal(err)
	}
	got, err := s.Get(asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Variants[0].SHA256 != "" {
		t.Errorf("a file that does not match its name got hash %q", got.Variants[0].SHA256)
	}
	if got.Variants[1].SHA256 != sum {
		t.Errorf("hash %q, want %q", got.Variants[1].SHA256, sum)
	}

	// A hash already in the record is kept as it is.
	asset.Variants[1].SHA256 = strings.Repeat("a", 64)
	if err := s.Put(asset, nil); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Get(asset.ID); got.Variants[1].SHA256 != asset.Variants[1].SHA256 {
		t.Errorf("stored hash replaced with %q", got.Variants[1].SHA256)
	}
}

// WriteAtomic syncs the folder once the new content is in place, so a later
// step (the collector removing a quarantine folder) cannot outlast it.
func TestWriteAtomicSyncsTheFolderAfterTheRename(t *testing.T) {
	target := filepath.Join(t.TempDir(), "state.json")
	var synced []string
	defer func(old func(string) error) { syncDir = old }(syncDir)
	syncDir = func(dir string) error {
		if data, err := os.ReadFile(target); err != nil || string(data) != "new" {
			t.Errorf("synced before the rename: %q %v", data, err)
		}
		synced = append(synced, dir)
		return errors.New("sync failed")
	}
	if err := WriteAtomic(target, []byte("new")); err == nil || len(synced) != 1 || synced[0] != filepath.Dir(target) {
		t.Fatalf("err %v, synced %v", err, synced)
	}
}

// A record whose folder sync fails is in place all the same: Put notes its
// files first, so the collector does not move one away from it.
func TestPutNotesFilesWhenTheRecordSyncFails(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	asset, files := sample()
	defer s.TrackWrites()()
	defer func(old func(string) error) { syncDir = old }(syncDir)
	syncDir = func(dir string) error {
		if filepath.Base(dir) == "assets" {
			return errors.New("sync failed")
		}
		return nil
	}
	if err := s.Put(asset, files); err == nil {
		t.Fatal("the sync error was lost")
	}
	if _, err := s.Get(asset.ID); err != nil {
		t.Fatalf("the record: %v", err)
	}
	s.Exclusive(func(written func(string) bool) error {
		if !written(asset.File) {
			t.Error("the record's file was not noted")
		}
		return nil
	})
}

// A Put whose record is being written when the collector starts tracking is
// noted all the same: the collector's list of records may not have it.
func TestPutNotesFilesWhenTrackingStartsDuringIt(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	asset, files := sample()
	var stop func()
	defer func(old func(string) error) { syncDir = old }(syncDir)
	syncDir = func(dir string) error {
		if filepath.Base(dir) == "assets" && stop == nil {
			stop = s.TrackWrites()
		}
		return nil
	}
	if err := s.Put(asset, files); err != nil {
		t.Fatal(err)
	}
	defer stop()
	s.Exclusive(func(written func(string) bool) error {
		if !written(asset.File) {
			t.Error("the record's file was not noted")
		}
		return nil
	})
}
