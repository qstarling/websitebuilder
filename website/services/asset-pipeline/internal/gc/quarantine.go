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
// into day: it is no longer served. It holds the asset's lock, so an upload of
// it waits, and leaves an asset uploaded again since the mark began (touched,
// or its record's time moved), or changed, where it is. It moves files while no upload is storing any
// (store.Exclusive), and keeps those a record stored since the mark began
// names: the counts in named are from before. Either wait may outlast the
// mark: it returns stop's error, moving nothing, after each.
func (c *Collector) quarantine(r record, day string, named map[string]int, stop func() error) (bool, error) {
	unlock := c.store.Lock(r.asset.ID)
	defer unlock()
	if err := stop(); err != nil {
		return false, err
	}
	root := c.store.Root()
	current, err := c.store.Get(r.asset.ID)
	info, statErr := os.Stat(filepath.Join(root, "assets", r.asset.ID+".json"))
	if err != nil || statErr != nil || current.Fingerprint != r.asset.Fingerprint || !info.ModTime().Equal(r.mod) || c.wasTouched(r.hash) {
		return false, nil
	}
	for _, sub := range []string{"assets", "files"} {
		if err := os.MkdirAll(filepath.Join(day, sub), 0o755); err != nil {
			return false, err
		}
	}
	var moved []string
	gone := false
	err = c.store.Exclusive(func(written func(string) bool) error {
		if err := stop(); err != nil {
			return err
		}
		record := r.asset.ID + ".json"
		if err := os.Rename(filepath.Join(root, "assets", record), filepath.Join(day, "assets", record)); err != nil {
			return err
		}
		gone = true
		for _, name := range r.asset.Files() {
			if named[name]--; named[name] > 0 || written(name) {
				continue
			}
			err := os.Rename(filepath.Join(root, "files", name), filepath.Join(day, "files", name))
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			moved = append(moved, name)
		}
		return nil
	})
	if !gone {
		return false, err
	}
	c.quarantinedTotal.Add(1)
	c.log.Info("asset quarantined", "id", r.asset.ID, "files", len(moved))
	return true, errors.Join(err, logEvent(root, Event{At: c.now(), Event: "quarantine", ID: r.asset.ID, Files: moved}))
}

// restoreLive puts back every quarantined asset the live set names, or with
// dryRun only lists them: a site uses it again, say a version pushed again
// from an editor's history.
func (c *Collector) restoreLive(live liveSet, now time.Time, dryRun bool) ([]pipeline.Asset, error) {
	root := c.store.Root()
	var restored []pipeline.Asset
	for _, asset := range quarantined(root) {
		if !live.has(asset) || slices.ContainsFunc(restored, func(a pipeline.Asset) bool { return a.ID == asset.ID }) {
			continue
		}
		unlock := c.store.Lock(asset.ID)
		_, err := c.store.Get(asset.ID)
		switch {
		case err == nil: // uploaded again: the quarantined copy goes in time
		case dryRun:
			restored = append(restored, asset)
		default:
			if err = restore(root, asset.ID, now); err == nil {
				restored = append(restored, asset)
				c.log.Info("asset restored: a site uses it again", "id", asset.ID)
			}
		}
		unlock()
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return restored, err
		}
	}
	return restored, nil
}

// purge deletes the quarantined assets whose day is over by the quarantine
// period, and gives their quota back, or with dryRun only lists them. An asset
// uploaded again meanwhile keeps its quota: only the quarantined copy goes. A
// dry run leaves out the assets live names, which a real mark has put back.
//
// next.Unfreed holds, by asset id, the upload hashes whose quota is still to
// give back: purge gives each back once no upload of it is under way and its
// quarantined copy is gone. A day's assets are added to it, and next
// committed, before the day's folder is removed, and their quota is given
// back only after: an interrupted purge leaves no restorable copy whose quota
// was given back, and the next mark gives back what it did not. A dry run's
// next is nil.
//
// A real purge returns stop's error, if any, before each day it deletes, and
// again before its copies go.
func (c *Collector) purge(now time.Time, live liveSet, dryRun bool, next *state, stop func() error) ([]string, error) {
	root := c.store.Root()
	if !dryRun {
		if err := stop(); err != nil {
			return []string{}, err
		}
		inQuarantine := quarantinedSet(root)
		for id, hash := range maps.Clone(next.Unfreed) {
			// Its copy goes first, with its day, below.
			if inQuarantine[id] {
				continue
			}
			if err := c.free(id, hash, next.Unfreed); err != nil {
				return []string{}, err
			}
		}
	}
	days, err := quarantineDays(root)
	deleted := []string{}
	for _, day := range days {
		start, parseErr := time.Parse(time.DateOnly, day)
		if parseErr != nil || now.Before(start.Add(Day+c.opts.Quarantine)) {
			continue
		}
		if !dryRun {
			if err := stop(); err != nil {
				return deleted, err
			}
		}
		ids, err := quarantinedIDs(root, day)
		if err != nil {
			return deleted, err
		}
		folder := filepath.Join(dir(root), "quarantine", day)
		hashes := map[string]string{}
		for _, id := range ids {
			asset, err := readRecord(filepath.Join(folder, "assets", id+".json"))
			if err != nil {
				return deleted, err
			}
			if dryRun {
				if !live.has(asset) {
					deleted = append(deleted, id)
				}
				continue
			}
			hashes[id], _ = strings.CutPrefix(asset.Hash, "sha256:")
			next.Unfreed[id] = hashes[id]
		}
		if dryRun {
			continue
		}
		// The quota is owed before the copies go, and given back after.
		if err := c.commit(*next); err != nil {
			return deleted, err
		}
		// The commit may have waited on the disk: the copies go only before the deadline.
		if err := stop(); err != nil {
			return deleted, err
		}
		if err := os.RemoveAll(folder); err != nil {
			return deleted, err
		}
		if err := store.SyncDir(filepath.Dir(folder)); err != nil {
			return deleted, err
		}
		inQuarantine := quarantinedSet(root)
		for _, id := range ids {
			deleted = append(deleted, id)
			c.deletedTotal.Add(1)
			c.log.Info("asset deleted", "id", id)
			if err := logEvent(root, Event{At: now, Event: "delete", ID: id}); err != nil {
				return deleted, err
			}
			// Quarantined again since, on a later day: given back once that copy goes.
			if inQuarantine[id] {
				continue
			}
			if err := c.free(id, hashes[id], next.Unfreed); err != nil {
				return deleted, err
			}
		}
		if err := c.commit(*next); err != nil {
			return deleted, err
		}
	}
	return deleted, err
}

// free gives back the quota of the deleted asset id, with upload hash, unless
// the asset is in the store again; while an upload of it is under way, it
// notes it in unfreed for a later mark, and keeps a note there until it is
// done.
func (c *Collector) free(id, hash string, unfreed map[string]string) error {
	stored := func() bool {
		_, err := c.store.Get(id)
		return !errors.Is(err, store.ErrNotFound)
	}
	freed := hash == ""
	if !freed && !c.wasTouched(hash) {
		var err error
		if freed, err = c.ledger.Free(hash, stored); err != nil {
			return err
		}
	}
	if freed || stored() {
		delete(unfreed, id)
	} else {
		unfreed[id] = hash
	}
	return nil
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

// quarantinedSet is the ids of the quarantined records quarantined reads.
func quarantinedSet(root string) map[string]bool {
	ids := map[string]bool{}
	for _, a := range quarantined(root) {
		ids[a.ID] = true
	}
	return ids
}

// quarantined reads every quarantined record, skipping those it cannot.
func quarantined(root string) []pipeline.Asset {
	var all []pipeline.Asset
	days, _ := quarantineDays(root)
	for _, day := range days {
		ids, _ := quarantinedIDs(root, day)
		for _, id := range ids {
			if asset, err := readRecord(filepath.Join(dir(root), "quarantine", day, "assets", id+".json")); err == nil {
				all = append(all, asset)
			}
		}
	}
	return all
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
// it can be quarantined again. It waits for a mark the server is running.
func Restore(root, id string, now time.Time) error {
	unlock, err := LockStore(root)
	if err != nil {
		return err
	}
	defer unlock()
	return restore(root, id, now)
}

// ResetInstance forgets the pb-api instance the store took its first mark
// from, and every candidate: the next mark's pb-api is the store's, and every
// grace period starts again. The quota still to give back stays noted. It is
// for a pb-api whose database was restored.
func ResetInstance(root string, now time.Time) error {
	unlock, err := LockStore(root)
	if err != nil {
		return err
	}
	defer unlock()
	st, err := readState(root)
	if err != nil {
		return err
	}
	if err := (state{Candidates: map[string]time.Time{}, Unfreed: st.Unfreed}).write(root); err != nil {
		return err
	}
	return logEvent(root, Event{At: now, Event: "reset-instance"})
}

func restore(root, id string, now time.Time) error {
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
