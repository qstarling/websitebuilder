package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

// backup copies a store to a new folder with the same layout, while the
// server may be running: records first, then the files they name, then the
// garbage collector's state and quarantine, then the ledger up to its last
// whole line. Files never change once written, and a record is copied only
// with every file it names. Copying the ledger last means an upload stored
// meanwhile can only be counted without its record, which overcharges its user's quota and never undercharges it. An asset
// quarantined meanwhile may be copied twice, in the store and in the
// quarantine; the collector then keeps the store's copy.
func backup(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	fs.SetOutput(stderr)
	root := storeFlag(fs)
	out := fs.String("out", "", "the folder to write the backup to (it must not exist)")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 || *out == "" {
		fmt.Fprint(stderr, "Usage: pb-assets backup [-store dir] -out <dir>\n")
		return 2
	}
	n, err := copyStore(*root, *out, stderr)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "backed up %d assets and %d files to %s\n", n.assets, n.files, *out)
	return 0
}

type copied struct{ assets, files int }

func copyStore(root, out string, warn io.Writer) (copied, error) {
	var n copied
	if _, err := os.Stat(filepath.Join(root, "assets")); err != nil {
		return n, fmt.Errorf("no asset store at %s: %w", root, err)
	}
	if err := os.Mkdir(out, 0o755); err != nil {
		return n, err
	}
	for _, dir := range []string{"assets", "files"} {
		if err := os.Mkdir(filepath.Join(out, dir), 0o755); err != nil {
			return n, err
		}
	}
	records, err := readRecords(root)
	if err != nil {
		return n, err
	}
	have := map[string]bool{}
	for _, rec := range records {
		ok := true
		for _, name := range rec.asset.Files() {
			if !pipeline.IsFileName(name) {
				return n, fmt.Errorf("asset record %s names %q, not a file (pb-assets check says more)", rec.asset.ID, name)
			}
			if have[name] {
				continue
			}
			err := copyFile(filepath.Join(root, "files", name), filepath.Join(out, "files", name))
			if errors.Is(err, fs.ErrNotExist) {
				fmt.Fprintf(warn, "skipped asset %s: its file %s is gone\n", rec.asset.ID, name)
				ok = false
				break
			}
			if err != nil {
				return n, err
			}
			have[name] = true
			n.files++
		}
		if ok {
			if err := os.WriteFile(filepath.Join(out, "assets", rec.asset.ID+".json"), rec.data, 0o644); err != nil {
				return n, err
			}
			n.assets++
		}
	}
	if err := copyGC(filepath.Join(root, "gc"), filepath.Join(out, "gc")); err != nil {
		return n, err
	}
	return n, copyLines(filepath.Join(root, "ledger.jsonl"), filepath.Join(out, "ledger.jsonl"), 0o600)
}

// copyGC copies the garbage collector's folder, skipping files it removes meanwhile.
func copyGC(from, to string) error {
	err := filepath.WalkDir(from, func(path string, entry fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil || strings.HasPrefix(entry.Name(), ".tmp-") {
			return err
		}
		rel, _ := filepath.Rel(from, path)
		target := filepath.Join(to, rel)
		switch {
		case entry.IsDir():
			return os.MkdirAll(target, 0o755)
		case rel == "events.jsonl":
			return copyLines(path, target, 0o644)
		}
		if err := copyFile(path, target); !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return nil
	})
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

// copyLines copies an append-only JSON lines file up to its last whole line:
// a line being appended right now is left for the next backup.
func copyLines(from, to string, perm os.FileMode) error {
	data, err := os.ReadFile(from)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return os.WriteFile(to, data[:bytes.LastIndexByte(data, '\n')+1], perm)
}

type record struct {
	asset pipeline.Asset
	data  []byte
}

// readRecords reads every asset record, skipping one deleted meanwhile.
func readRecords(root string) ([]record, error) {
	entries, err := os.ReadDir(filepath.Join(root, "assets"))
	if err != nil {
		return nil, err
	}
	var records []record
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !pipeline.IDPattern.MatchString(id) {
			continue
		}
		data, err := os.ReadFile(filepath.Join(root, "assets", entry.Name()))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		var asset pipeline.Asset
		if err := json.Unmarshal(data, &asset); err != nil || asset.ID != id {
			return nil, fmt.Errorf("asset record %s is corrupt (pb-assets check says more): %v", id, err)
		}
		records = append(records, record{asset, data})
	}
	return records, nil
}

// copyFile copies from to a new file, synced to disk.
func copyFile(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return err
	}
	_, err = io.Copy(dst, src)
	if err == nil {
		err = dst.Sync()
	}
	if closeErr := dst.Close(); err == nil {
		err = closeErr
	}
	return err
}
