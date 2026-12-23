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

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/gc"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/server"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// backup copies a store to a new folder with the same layout, while the
// server may be running: records first, then the files they name, then, with
// the garbage collector's lock held (gc.LockStore), the records stored or put
// back meanwhile, the collector's state and quarantine with the store's files
// its records name, and the ledger up to
// its last whole line (or M3's ledger.json, converted). Files never change
// once written, and a record is copied only with every file it names; while
// the lock is held no mark moves an asset between the store and the
// quarantine, so every asset is in one or the other. Copying the ledger last
// means an upload stored meanwhile is mostly counted without its record,
// which overcharges its user's quota. The server appends an upload's ledger
// line just after storing its record, though, so a backup that ends in that
// moment can hold the record without the charge: the restored store then
// undercounts that user by that one upload. An asset quarantined meanwhile may
// be copied twice, in the store and in the quarantine; the collector then
// keeps the store's copy.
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

// copyStore makes dest at once, so it must not exist yet, and copies the store
// into dest.partial beside it, which takes dest's place only once complete: a
// backup that did not finish leaves an empty dest, which pb-assets check refuses.
func copyStore(root, dest string, warn io.Writer) (copied, error) {
	var n copied
	if _, err := os.Stat(filepath.Join(root, "assets")); err != nil {
		return n, fmt.Errorf("no asset store at %s: %w", root, err)
	}
	if err := store.CheckFormat(root); err != nil {
		return n, err
	}
	if err := os.Mkdir(dest, 0o755); err != nil {
		return n, err
	}
	out := filepath.Clean(dest) + ".partial"
	if err := os.Mkdir(out, 0o755); err != nil {
		return n, err
	}
	if err := copyInto(root, out, warn, &n); err != nil {
		return n, err
	}
	if err := os.Remove(dest); err != nil {
		return n, err
	}
	return n, os.Rename(out, dest)
}

func copyInto(root, out string, warn io.Writer, n *copied) error {
	for _, dir := range []string{"assets", "files"} {
		if err := os.Mkdir(filepath.Join(out, dir), 0o755); err != nil {
			return err
		}
	}
	// Most of the copying is done without the lock, so a mark waits only for
	// what changed meanwhile and the quarantine.
	done, have := map[string]bool{}, map[string]bool{}
	if err := copyRecords(root, out, warn, n, done, have, false); err != nil {
		return err
	}
	unlock, err := gc.LockStore(root)
	if err != nil {
		if _, statErr := os.Stat(filepath.Join(root, "gc")); !errors.Is(statErr, fs.ErrNotExist) {
			return fmt.Errorf("the garbage collector's lock: %w", err)
		}
		// No collector has run on this store, so there is nothing for one to move.
		unlock = func() {}
	}
	defer unlock()
	if err := copyRecords(root, out, warn, n, done, have, true); err != nil {
		return err
	}
	if err := copyGC(filepath.Join(root, "gc"), filepath.Join(out, "gc")); err != nil {
		return err
	}
	if err := copyQuarantineFiles(root, out, n, have); err != nil {
		return err
	}
	// Under the lock too: a mark raises the format before it changes anything.
	if err := copyFile(filepath.Join(root, store.FormatFile), filepath.Join(out, store.FormatFile)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	ledger, err := readLedger(root)
	if err != nil || ledger == nil {
		return err
	}
	return os.WriteFile(filepath.Join(out, "ledger.jsonl"), wholeLines(ledger), 0o600)
}

// copyRecords copies the records not in done, with the files they name, and
// adds them to done; have are the files copied already. A record with a file
// gone is skipped: without the lock, the collector may have just moved it into
// the quarantine; with it (locked), it is gone, and a warning says so.
func copyRecords(root, out string, warn io.Writer, n *copied, done, have map[string]bool, locked bool) error {
	records, err := readRecords(root)
	if err != nil {
		return err
	}
	for _, rec := range records {
		if done[rec.asset.ID] {
			continue
		}
		ok := true
		for _, name := range rec.asset.Files() {
			if !pipeline.IsFileName(name) {
				return fmt.Errorf("asset record %s names %q, not a file (pb-assets check says more)", rec.asset.ID, name)
			}
			if have[name] {
				continue
			}
			err := copyFile(filepath.Join(root, "files", name), filepath.Join(out, "files", name))
			if errors.Is(err, fs.ErrNotExist) {
				if locked {
					fmt.Fprintf(warn, "skipped asset %s: its file %s is gone\n", rec.asset.ID, name)
				}
				ok = false
				break
			}
			if err != nil {
				return err
			}
			have[name] = true
			n.files++
		}
		if ok {
			if err := os.WriteFile(filepath.Join(out, "assets", rec.asset.ID+".json"), rec.data, 0o644); err != nil {
				return err
			}
			done[rec.asset.ID] = true
			n.assets++
		}
	}
	return nil
}

// readLedger reads the store's ledger.jsonl or, in a store the server has not
// started on since M3, converts its ledger.json, which the server would
// convert when it starts. It is nil when the store has neither.
func readLedger(root string) ([]byte, error) {
	// Twice: the server converts ledger.json into ledger.jsonl when it starts,
	// and may do so between the two reads.
	for range 2 {
		ledger, err := os.ReadFile(filepath.Join(root, "ledger.jsonl"))
		if !errors.Is(err, fs.ErrNotExist) {
			return ledger, err
		}
		legacy, err := os.ReadFile(filepath.Join(root, "ledger.json"))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		lines, err := server.LegacyLedgerLines(legacy)
		if err != nil {
			return nil, fmt.Errorf("ledger.json is not valid JSON (pb-assets check says more): %w", err)
		}
		return lines, nil
	}
	return nil, nil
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

// copyQuarantineFiles copies the files the quarantined records in out name
// that are in the store's files, not the quarantine: another record named
// them when the asset was quarantined, and may have stopped since.
func copyQuarantineFiles(root, out string, n *copied, have map[string]bool) error {
	// out is the operator's literal path, so only the part under it is a pattern.
	quarantine := filepath.Join(out, "gc", "quarantine")
	paths, err := fs.Glob(os.DirFS(quarantine), "*/assets/*.json")
	if err != nil {
		return err
	}
	for _, path := range paths {
		var asset pipeline.Asset
		data, err := os.ReadFile(filepath.Join(quarantine, filepath.FromSlash(path)))
		if err != nil || json.Unmarshal(data, &asset) != nil {
			// As the collector, which skips a record it cannot read.
			continue
		}
		for _, name := range asset.Files() {
			if have[name] || !pipeline.IsFileName(name) {
				continue
			}
			err := copyFile(filepath.Join(root, "files", name), filepath.Join(out, "files", name))
			if errors.Is(err, fs.ErrNotExist) {
				continue // in the quarantine
			}
			if err != nil {
				return err
			}
			have[name] = true
			n.files++
		}
	}
	return nil
}

// wholeLines is an append-only JSON lines file up to its last whole line: a
// line being appended right now is left for the next backup.
func wholeLines(data []byte) []byte { return data[:bytes.LastIndexByte(data, '\n')+1] }

// copyLines copies an append-only JSON lines file's whole lines.
func copyLines(from, to string, perm os.FileMode) error {
	data, err := os.ReadFile(from)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return os.WriteFile(to, wholeLines(data), perm)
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
