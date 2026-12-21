package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

// StaleTemp is how old a temporary file must be before Check reports it: a
// younger one may be a write in progress.
const StaleTemp = time.Hour

// Report is what Check found. Problems make the store unsound; warnings and
// notes do not.
type Report struct {
	Assets, Files int
	Problems      []string
	Warnings      []string
	Notes         []string
	// Hashes are the assets' upload hashes (hex), to compare with the ledger's.
	Hashes map[string]bool
}

func (r *Report) problem(format string, args ...any) {
	r.Problems = append(r.Problems, fmt.Sprintf(format, args...))
}

// Check reads the store at root, changing nothing: every record parses and is
// named by its id, and every file it names is there with the size it records
// (with verify, also the SHA-256 its name and record carry). So is every record
// in the garbage collector's quarantine (gc/quarantine/<day>/assets), whose
// files are in the store's files or any day's: what restoring it needs.
// Temporary files older than StaleTemp are warnings; files no record names are a note.
func Check(root string, verify bool, now time.Time) (*Report, error) {
	r := &Report{Hashes: map[string]bool{}}
	if err := CheckFormat(root); err != nil {
		r.problem("%v", err)
	}
	records, err := os.ReadDir(filepath.Join(root, "assets"))
	if err != nil {
		return nil, err
	}
	named := map[string]bool{}
	for _, entry := range records {
		name := entry.Name()
		id, isJSON := strings.CutSuffix(name, ".json")
		switch {
		case strings.HasPrefix(name, ".tmp-"):
			staleTemp(r, filepath.Join("assets", name), entry, now)
		case !isJSON || !pipeline.IDPattern.MatchString(id):
			r.Notes = append(r.Notes, "assets/"+name+" is not an asset record")
		default:
			r.Assets++
			checkRecord(r, filepath.Join(root, "assets"), "asset "+id, id, []string{filepath.Join(root, "files")}, verify, named)
		}
	}
	if err := checkQuarantine(r, root, verify, named); err != nil {
		return nil, err
	}
	files, err := os.ReadDir(filepath.Join(root, "files"))
	if err != nil {
		return nil, err
	}
	unnamed := 0
	for _, entry := range files {
		name := entry.Name()
		switch {
		case strings.HasPrefix(name, ".tmp-"):
			staleTemp(r, filepath.Join("files", name), entry, now)
		case !named[name]:
			unnamed++
		default:
			r.Files++
		}
	}
	if unnamed > 0 {
		r.Notes = append(r.Notes, fmt.Sprintf("%d files in files/ are named by no asset record", unnamed))
	}
	return r, nil
}

func staleTemp(r *Report, name string, entry fs.DirEntry, now time.Time) {
	if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > StaleTemp {
		r.Warnings = append(r.Warnings, name+" is a temporary file left by a write that did not finish; it can be deleted")
	}
}

// checkQuarantine checks the quarantined records, as checkRecord: their files
// are in the store's files, or any day's of the quarantine.
func checkQuarantine(r *Report, root string, verify bool, named map[string]bool) error {
	quarantine := filepath.Join(root, "gc", "quarantine")
	days, err := os.ReadDir(quarantine)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	dirs := []string{filepath.Join(root, "files")}
	for _, day := range days {
		if day.IsDir() {
			dirs = append(dirs, filepath.Join(quarantine, day.Name(), "files"))
		}
	}
	count := 0
	for _, day := range days {
		records, err := os.ReadDir(filepath.Join(quarantine, day.Name(), "assets"))
		if errors.Is(err, fs.ErrNotExist) || !day.IsDir() {
			continue
		}
		if err != nil {
			return err
		}
		for _, entry := range records {
			if id, ok := strings.CutSuffix(entry.Name(), ".json"); ok && pipeline.IDPattern.MatchString(id) {
				count++
				checkRecord(r, filepath.Join(quarantine, day.Name(), "assets"), "quarantined asset "+id+" ("+day.Name()+")", id, dirs, verify, named)
			}
		}
	}
	if count > 0 {
		r.Notes = append(r.Notes, fmt.Sprintf("%d quarantined assets checked, with the files restoring them needs", count))
	}
	return nil
}

// checkRecord checks one asset record, id in records, and the files it names,
// each in the first of dirs that has it, adding them to named. Problems name it as label.
func checkRecord(r *Report, records, label, id string, dirs []string, verify bool, named map[string]bool) {
	data, err := os.ReadFile(filepath.Join(records, id+".json"))
	var asset pipeline.Asset
	if err == nil {
		err = json.Unmarshal(data, &asset)
	}
	if err != nil {
		r.problem("%s: %v", label, err)
		return
	}
	if asset.ID != id {
		r.problem("%s: the record is of %q", label, asset.ID)
	}
	if hash, ok := strings.CutPrefix(asset.Hash, "sha256:"); ok {
		r.Hashes[hash] = true
	}
	files := recordedFiles(asset)
	if len(files) == 0 {
		r.problem("%s names no files", label)
	}
	defaultNamed := asset.Type == pipeline.TypeModel
	for _, f := range files {
		named[f.name] = true
		defaultNamed = defaultNamed || f.name == asset.File
		if err := checkFile(dirs, f, verify); err != nil {
			r.problem("%s: %s: %v", label, f.name, err)
		}
	}
	// An image's default URL (Asset.Ref) is its file, which must be one of its variants.
	if len(files) > 0 && !defaultNamed {
		r.problem("%s: its default file %q is not one of its variants", label, asset.File)
	}
}

// recordedFile is a file as an asset record describes it.
type recordedFile struct {
	name   string
	bytes  int
	sha256 string
}

func recordedFiles(asset pipeline.Asset) []recordedFile {
	if asset.Type == pipeline.TypeModel {
		if asset.Model == nil {
			return nil
		}
		return []recordedFile{{asset.File, asset.Model.Bytes, asset.Model.SHA256}}
	}
	files := make([]recordedFile, len(asset.Variants))
	for i, v := range asset.Variants {
		files[i] = recordedFile{v.File, v.Bytes, v.SHA256}
	}
	return files
}

func checkFile(dirs []string, f recordedFile, verify bool) error {
	if !pipeline.IsFileName(f.name) {
		return errors.New("not a file name the pipeline makes")
	}
	var p string
	var info fs.FileInfo
	var err error
	for _, dir := range dirs {
		p = filepath.Join(dir, f.name)
		if info, err = os.Lstat(p); !errors.Is(err, fs.ErrNotExist) {
			break
		}
	}
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return errors.New("missing")
	case err != nil:
		return err
	case !info.Mode().IsRegular():
		return errors.New("not a regular file")
	case info.Size() != int64(f.bytes):
		return fmt.Errorf("%d bytes, but the record says %d", info.Size(), f.bytes)
	case !verify:
		return nil
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return err
	}
	sum := pipeline.FileHash(data)
	if !strings.HasPrefix(sum, pipeline.NameHash(f.name)) || (f.sha256 != "" && sum != f.sha256) {
		return errors.New("its bytes do not match its SHA-256")
	}
	return nil
}
