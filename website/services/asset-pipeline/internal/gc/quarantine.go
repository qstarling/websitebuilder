package gc

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// quarantine moves an asset's record, and the files no other record names,
// into day: it is no longer served. It holds the asset's lock,
// so an upload of it waits, and leaves an asset uploaded again since the mark
// began, or changed, where it is.
func (c *Collector) quarantine(r record, day string, named map[string]int) (bool, error) {
	unlock := c.store.Lock(r.asset.ID)
	defer unlock()
	current, err := c.store.Get(r.asset.ID)
	if err != nil || current.Fingerprint != r.asset.Fingerprint || c.wasTouched(r.hash) {
		return false, nil
	}
	root := c.store.Root()
	for _, sub := range []string{"assets", "files"} {
		if err := os.MkdirAll(filepath.Join(day, sub), 0o755); err != nil {
			return false, err
		}
	}
	record := r.asset.ID + ".json"
	if err := os.Rename(filepath.Join(root, "assets", record), filepath.Join(day, "assets", record)); err != nil {
		return false, err
	}
	var moved []string
	for _, name := range r.asset.Files() {
		if named[name]--; named[name] > 0 {
			continue
		}
		err := os.Rename(filepath.Join(root, "files", name), filepath.Join(day, "files", name))
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return true, err
		}
		moved = append(moved, name)
	}
	c.quarantinedTotal.Add(1)
	c.log.Info("asset quarantined", "id", r.asset.ID, "files", len(moved))
	return true, logEvent(root, Event{At: c.now(), Event: "quarantine", ID: r.asset.ID, Files: moved})
}

// purge deletes the quarantined assets whose day is over by the quarantine
// period, and gives their quota back, or with dryRun only lists them. An asset
// uploaded again meanwhile keeps its quota: only the quarantined copy goes.
func (c *Collector) purge(now time.Time, dryRun bool) ([]string, error) {
	root := c.store.Root()
	days, err := quarantineDays(root)
	deleted := []string{}
	for _, day := range days {
		start, parseErr := time.Parse(time.DateOnly, day)
		if parseErr != nil || now.Before(start.Add(Day+c.opts.Quarantine)) {
			continue
		}
		ids, err := quarantinedIDs(root, day)
		if err != nil {
			return deleted, err
		}
		folder := filepath.Join(dir(root), "quarantine", day)
		for _, id := range ids {
			deleted = append(deleted, id)
			if dryRun {
				continue
			}
			asset, err := readRecord(filepath.Join(folder, "assets", id+".json"))
			if err != nil {
				return deleted, err
			}
			hash, _ := strings.CutPrefix(asset.Hash, "sha256:")
			if _, err := c.store.Get(id); errors.Is(err, store.ErrNotFound) && !c.wasTouched(hash) {
				if err := c.ledger.Free(hash); err != nil {
					return deleted, err
				}
			}
			c.deletedTotal.Add(1)
			c.log.Info("asset deleted", "id", id)
			if err := logEvent(root, Event{At: now, Event: "delete", ID: id}); err != nil {
				return deleted, err
			}
		}
		if !dryRun {
			if err := os.RemoveAll(folder); err != nil {
				return deleted, err
			}
		}
	}
	return deleted, err
}

// quarantineDays lists the quarantine's days, oldest first.
func quarantineDays(root string) ([]string, error) {
	entries, err := os.ReadDir(filepath.Join(dir(root), "quarantine"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	var days []string
	for _, entry := range entries {
		if _, err := time.Parse(time.DateOnly, entry.Name()); err == nil && entry.IsDir() {
			days = append(days, entry.Name())
		}
	}
	return days, err
}

// quarantinedIDs lists the assets quarantined on day.
func quarantinedIDs(root, day string) ([]string, error) {
	entries, err := os.ReadDir(filepath.Join(dir(root), "quarantine", day, "assets"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	var ids []string
	for _, entry := range entries {
		if id, ok := strings.CutSuffix(entry.Name(), ".json"); ok && pipeline.IDPattern.MatchString(id) {
			ids = append(ids, id)
		}
	}
	return ids, err
}

func readRecord(path string) (pipeline.Asset, error) {
	var asset pipeline.Asset
	data, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(data, &asset)
	}
	return asset, err
}

// Restore puts a quarantined asset back in the store at root: its record, and
// each file it names that is not there, from whichever day of the quarantine
// holds it. It counts as uploaded now, so a whole grace period passes before
// it can be quarantined again.
func Restore(root, id string, now time.Time) error {
	if !pipeline.IDPattern.MatchString(id) {
		return fmt.Errorf("%q is not an asset id", id)
	}
	target := filepath.Join(root, "assets", id+".json")
	if _, err := os.Stat(target); err == nil {
		return fmt.Errorf("asset %s is in the store, not in quarantine", id)
	}
	days, err := quarantineDays(root)
	if err != nil {
		return err
	}
	var from string
	for _, day := range slices.Backward(days) {
		if p := filepath.Join(dir(root), "quarantine", day, "assets", id+".json"); fileExists(p) {
			from = p
			break
		}
	}
	if from == "" {
		return fmt.Errorf("asset %s is not in quarantine (it may have been deleted already)", id)
	}
	asset, err := readRecord(from)
	if err != nil {
		return err
	}
	// Find every file before moving any, so a restore that cannot finish changes nothing.
	moves := map[string]string{}
	for _, name := range asset.Files() {
		if !pipeline.IsFileName(name) {
			return fmt.Errorf("asset %s names %q, not a file", id, name)
		}
		if fileExists(filepath.Join(root, "files", name)) {
			continue
		}
		for _, day := range days {
			if p := filepath.Join(dir(root), "quarantine", day, "files", name); fileExists(p) {
				moves[name] = p
			}
		}
		if moves[name] == "" {
			return fmt.Errorf("asset %s: its file %s is gone", id, name)
		}
	}
	for name, p := range moves {
		if err := os.Rename(p, filepath.Join(root, "files", name)); err != nil {
			return err
		}
	}
	if err := os.Rename(from, target); err != nil {
		return err
	}
	if err := os.Chtimes(target, now, now); err != nil {
		return err
	}
	return logEvent(root, Event{At: now, Event: "restore", ID: id, Files: slices.Sorted(maps.Keys(moves))})
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
