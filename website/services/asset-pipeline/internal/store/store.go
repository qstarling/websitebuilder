// Package store keeps processed assets on disk, content-addressed.
//
// Layout under the root folder:
//
//	files/<variant file>   the encoded images, named by their content hash, never rewritten
//	assets/<id>.json       what each asset is made of (pipeline.Asset)
//
// Variant files are immutable: a name always means the same bytes, so they can
// be served with a year-long cache lifetime and copied into a published site.
package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

// ErrNotFound means there is no asset or file by that name.
var ErrNotFound = errors.New("not found")

// Store is a folder of processed assets. It is safe for concurrent use.
type Store struct {
	root  string
	mu    sync.Mutex
	locks map[string]*keyLock
}

type keyLock struct {
	sync.Mutex
	users int
}

// Open opens (creating it if needed) the store at root.
func Open(root string) (*Store, error) {
	for _, dir := range []string{"files", "assets"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			return nil, fmt.Errorf("opening asset store: %w", err)
		}
	}
	return &Store{root: root, locks: map[string]*keyLock{}}, nil
}

// Root is the store's folder.
func (s *Store) Root() string { return s.root }

// Lock serialises work on one asset id, so two uploads of the same image do
// not process it twice. Call the returned function to unlock.
func (s *Store) Lock(id string) func() {
	s.mu.Lock()
	l := s.locks[id]
	if l == nil {
		l = &keyLock{}
		s.locks[id] = l
	}
	l.users++
	s.mu.Unlock()
	l.Lock()
	return func() {
		l.Unlock()
		s.mu.Lock()
		l.users--
		if l.users == 0 {
			delete(s.locks, id)
		}
		s.mu.Unlock()
	}
}

// Get reads an asset's record.
func (s *Store) Get(id string) (pipeline.Asset, error) {
	if !pipeline.IDPattern.MatchString(id) {
		return pipeline.Asset{}, ErrNotFound
	}
	data, err := os.ReadFile(filepath.Join(s.root, "assets", id+".json"))
	if errors.Is(err, fs.ErrNotExist) {
		return pipeline.Asset{}, ErrNotFound
	}
	if err != nil {
		return pipeline.Asset{}, err
	}
	var asset pipeline.Asset
	if err := json.Unmarshal(data, &asset); err != nil {
		return pipeline.Asset{}, fmt.Errorf("asset record %s is corrupt: %w", id, err)
	}
	s.fillHashes(&asset)
	return asset, nil
}

// fillHashes gives each variant of a record written before variants carried
// their full SHA-256 the hash of its file. The record is not rewritten; it is
// cheap to hash again, and Get stays a read. A file that is missing, or whose
// bytes no longer match its name, is left without a hash, so nothing vouches
// for it (Complete then reports the asset incomplete if the file is missing).
func (s *Store) fillHashes(asset *pipeline.Asset) {
	for i := range asset.Variants {
		v := &asset.Variants[i]
		if v.SHA256 != "" {
			continue
		}
		p, err := s.FilePath(v.File)
		if err != nil {
			continue
		}
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if sum := pipeline.FileHash(data); strings.HasPrefix(sum, pipeline.NameHash(v.File)) {
			v.SHA256 = sum
		}
	}
}

// Complete reports whether every file the asset names is in the store.
func (s *Store) Complete(asset pipeline.Asset) bool {
	for _, v := range asset.Variants {
		if _, err := s.FilePath(v.File); err != nil {
			return false
		}
	}
	return len(asset.Variants) > 0
}

// Put writes an asset's files, then its record. Files are written to a
// temporary name and renamed, so a reader never sees half a file, and a file
// that already exists is left alone: same name, same bytes.
func (s *Store) Put(asset pipeline.Asset, files []pipeline.File) error {
	if !pipeline.IDPattern.MatchString(asset.ID) {
		return fmt.Errorf("invalid asset id %q", asset.ID)
	}
	for _, f := range files {
		if !pipeline.FilePattern.MatchString(f.Name) {
			return fmt.Errorf("invalid file name %q", f.Name)
		}
		target := filepath.Join(s.root, "files", f.Name)
		if _, err := os.Stat(target); err == nil {
			continue
		}
		if err := writeAtomic(target, f.Data); err != nil {
			return err
		}
	}
	record, err := json.MarshalIndent(asset, "", "  ")
	if err != nil {
		return err
	}
	return writeAtomic(filepath.Join(s.root, "assets", asset.ID+".json"), append(record, '\n'))
}

// FilePath is where a variant file is on disk. Names that are not variant file
// names (anything with a slash, `..`, or another shape) are never looked up.
func (s *Store) FilePath(name string) (string, error) {
	if !pipeline.FilePattern.MatchString(name) {
		return "", ErrNotFound
	}
	p := filepath.Join(s.root, "files", name)
	info, err := os.Lstat(p)
	if err != nil || !info.Mode().IsRegular() {
		return "", ErrNotFound
	}
	return p, nil
}

func writeAtomic(target string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(target), ".tmp-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp.Name(), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), target)
}
