package gc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// Ledger is what the collector needs of the upload ledger (server.Ledger).
type Ledger interface {
	// Owners reports the upload hashes some user's quota holds, and those being uploaded now.
	Owners() (owned, pending map[string]bool)
	// Free gives back every user's quota for an upload hash, unless an upload
	// of it is under way or stored reports its asset is in the store: it
	// reports whether it did. No upload of the hash begins while stored runs.
	Free(hash string, stored func() bool) (bool, error)
	// Holders are the users (subs) whose quota holds an upload hash.
	Holders(hash string) []string
}

// Live is a mark's live set: asset ids, upload hashes (`sha256:<hex>`, as in
// AssetRef.hash) and file names. An asset is live when any of its id, its hash
// or its files is in it, or one of its files is in Scoped's for one of its
// holders.
type Live struct {
	IDs    []string `json:"ids"`
	Hashes []string `json:"hashes"`
	Files  []string `json:"files"`
	// Scoped are file names that keep only the assets one of Users holds:
	// pb-host's deploys of a site, for its members and the users who made
	// its kept deploys.
	Scoped []Scoped `json:"scoped,omitempty"`
}

// Scoped are file names that count for some users' assets alone.
type Scoped struct {
	Users []string `json:"users"`
	Files []string `json:"files"`
}

// empty is a live set that names nothing: scoped declarations count when
// they name files.
func (l Live) empty() bool {
	n := len(l.IDs) + len(l.Hashes) + len(l.Files)
	for _, s := range l.Scoped {
		n += len(s.Files)
	}
	return n == 0
}

// Mark is what pb-api sends: POST /v1/admin/gc.
type Mark struct {
	// Instance is the sending pb-api's id; the store keeps the first it sees.
	Instance    string    `json:"instance"`
	GeneratedAt time.Time `json:"generatedAt"`
	Live        Live      `json:"live"`
	// DryRun reports what the mark would do, and changes nothing.
	DryRun bool `json:"dryRun"`
	// Force lets the mark quarantine more than Options.MaxFraction of the owned assets.
	Force bool `json:"force,omitempty"`
}

// Report is what a mark did, or would do.
type Report struct {
	DryRun bool `json:"dryRun"`
	// Owned is the assets some user's quota holds: the only ones ever collected.
	Owned int `json:"owned"`
	// Live is how many of those the mark names.
	Live int `json:"live"`
	// Candidates are owned assets not live, waiting out the grace period.
	Candidates int `json:"candidates"`
	// Quarantined and Deleted are the assets this mark quarantined and deleted.
	Quarantined []string `json:"quarantined"`
	Deleted     []string `json:"deleted"`
	// Restored are quarantined assets the mark names, which it put back.
	Restored []string `json:"restored"`
}

// Why a mark is refused.
var (
	ErrEmpty    = errors.New("the live set is empty")
	ErrInstance = errors.New("the mark comes from another pb-api than the one this store took its first mark from " +
		"(after restoring pb-api's database, or with a new one, check it holds every project, then run pb-assets gc reset-instance)")
	ErrTooMany = errors.New("the mark would quarantine more assets than -gc-max-fraction allows")
	// ErrLate is a real mark at or past its deadline: pb-api's holds on new
	// references may have ended, so its live set may miss some.
	ErrLate = errors.New("the mark's deadline has passed (pb-api's holds on new references may have ended)")
)

// Collector runs marks against a store. One mark runs at a time, and holds
// the store's lock (LockStore) throughout; its state is read from disk at
// each mark, so `pb-assets gc restore` and `gc reset-instance` may run beside
// the server.
type Collector struct {
	store  *store.Store
	ledger Ledger
	opts   Options
	now    func() time.Time
	log    *slog.Logger

	mu sync.Mutex // held through a mark

	touchMu sync.Mutex
	// touched are the upload hashes uploads began on since the mark under way
	// began; nil between marks. An upload stored before then is known by its
	// record's time, which ingest sets even when the asset was there already.
	touched map[string]bool

	candidates, quarantinedTotal, deletedTotal atomic.Int64
}

// Open reads the collector's state from st's folder.
func Open(st *store.Store, ledger Ledger, opts Options, now func() time.Time, log *slog.Logger) (*Collector, error) {
	s, err := readState(st.Root())
	if err != nil {
		return nil, err
	}
	c := &Collector{store: st, ledger: ledger, opts: opts, now: now, log: log}
	c.candidates.Store(int64(len(s.Candidates)))
	return c, nil
}

// Touch notes an upload of the file with SHA-256 hash (hex) while a mark
// runs: the mark leaves its asset where it is, and its quota held.
func (c *Collector) Touch(hash string) {
	c.touchMu.Lock()
	if c.touched != nil {
		c.touched[hash] = true
	}
	c.touchMu.Unlock()
}

func (c *Collector) wasTouched(hash string) bool {
	c.touchMu.Lock()
	defer c.touchMu.Unlock()
	return c.touched[hash]
}

// Counts are the candidates now, and the assets quarantined and deleted since the process started, for the metrics.
func (c *Collector) Counts() (candidates, quarantined, deleted int64) {
	return c.candidates.Load(), c.quarantinedTotal.Load(), c.deletedTotal.Load()
}

// record is an asset record as a mark sees it.
type record struct {
	asset pipeline.Asset
	hash  string // the upload's SHA-256, hex
	mod   time.Time
}

// Mark takes pb-api's live set: it updates the candidates, quarantines those
// past the grace period and deletes those past the quarantine period.
//
// A real mark stops, with ErrLate, once notAfter has passed (zero: never; a
// dry run, which holds nothing, ignores it), and with ctx's error once it is done: it refuses to begin, and checks again
// before each quarantine, each day of the quarantine it deletes and each
// commit of its state. What it did before is in the report. Putting back the
// assets the live set names goes on: it only adds uses.
func (c *Collector) Mark(ctx context.Context, m Mark, notAfter time.Time) (Report, error) {
	report := Report{DryRun: m.DryRun, Quarantined: []string{}, Deleted: []string{}, Restored: []string{}}
	if m.Live.empty() {
		return report, ErrEmpty
	}
	stop := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !m.DryRun && !notAfter.IsZero() && !c.now().Before(notAfter) {
			return ErrLate
		}
		return nil
	}
	if err := stop(); err != nil {
		return report, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	root := c.store.Root()
	unlock, err := LockStore(root)
	if err != nil {
		return report, err
	}
	defer unlock()
	// The lock may have waited, behind a backup or another mark.
	if err := stop(); err != nil {
		return report, err
	}
	prev, err := readState(root)
	if err != nil {
		return report, err
	}
	if prev.Instance != "" && prev.Instance != m.Instance {
		return report, ErrInstance
	}
	c.setTouches(map[string]bool{})
	defer c.setTouches(nil)

	now := c.now()
	next := state{Instance: m.Instance, LastMarkAt: now, Candidates: map[string]time.Time{}, Unfreed: maps.Clone(prev.Unfreed)}
	gap := !prev.LastMarkAt.IsZero() && now.Sub(prev.LastMarkAt) > c.opts.MaxGap
	live := newLiveSet(m.Live, c.ledger.Holders)
	// Before the records are listed, so that an upload stored meanwhile is noted.
	defer c.store.TrackWrites()()
	// Before the records are listed too, so that the files of an asset put back
	// count as named, and a due asset sharing one leaves it.
	restored, err := c.restoreLive(live, now, m.DryRun)
	for _, a := range restored {
		report.Restored = append(report.Restored, a.ID)
	}
	if err != nil {
		return report, err
	}
	records, named, err := c.records()
	if err != nil {
		return report, err
	}
	if m.DryRun {
		// As a real mark counts them, put back.
		records = withRestored(records, restored, now)
	}
	owned, pending := c.ledger.Owners()
	var due []record
	for _, r := range records {
		if !owned[r.hash] {
			continue
		}
		report.Owned++
		if live.has(r.asset) {
			report.Live++
			continue
		}
		if pending[r.hash] || c.wasTouched(r.hash) || now.Sub(r.mod) < c.opts.Grace {
			continue
		}
		since, ok := prev.Candidates[r.asset.ID]
		if !ok || gap {
			since = now
		}
		next.Candidates[r.asset.ID] = since
		if now.Sub(since) >= c.opts.Grace {
			due = append(due, r)
		} else {
			report.Candidates++
		}
	}
	// Rounded down: the share is a most, so a store of fewer than 1/MaxFraction
	// owned assets quarantines only with Force.
	if limit := int(math.Floor(c.opts.MaxFraction * float64(report.Owned))); len(due) > limit && !m.Force {
		if !m.DryRun {
			// The sightings still count: the grace period goes on.
			if err = stop(); err == nil {
				err = c.commit(next)
			}
		}
		return report, errors.Join(fmt.Errorf("%w: %d of %d owned assets, at most %d", ErrTooMany, len(due), report.Owned, limit), err)
	}
	if m.DryRun {
		for _, r := range due {
			report.Quarantined = append(report.Quarantined, r.asset.ID)
		}
		report.Deleted, err = c.purge(now, live, true, nil, stop)
		return report, err
	}
	// Before the first change a real mark makes: a release before the
	// collector would read its quarantine and ledger releases wrongly.
	if days, _ := quarantineDays(root); len(due) > 0 || len(days) > 0 || len(next.Unfreed) > 0 {
		if err := store.RaiseFormat(root, store.FormatCollected); err != nil {
			return report, err
		}
	}
	day := filepath.Join(dir(root), "quarantine", now.UTC().Format(time.DateOnly))
	for _, r := range due {
		// Stopped, the state stays as it was: the sightings since are not lost
		// for long, the next mark makes them again.
		if err := stop(); err != nil {
			return report, err
		}
		moved, err := c.quarantine(r, day, named, stop)
		if stopped := stop(); err != nil && stopped != nil && errors.Is(err, stopped) {
			return report, err
		}
		if err != nil {
			return report, errors.Join(err, c.commit(next))
		}
		if moved {
			delete(next.Candidates, r.asset.ID)
			report.Quarantined = append(report.Quarantined, r.asset.ID)
		}
	}
	if next.Unfreed == nil {
		next.Unfreed = map[string]string{}
	}
	report.Deleted, err = c.purge(now, live, false, &next, stop)
	if stopped := stop(); stopped != nil {
		if !errors.Is(err, stopped) {
			err = errors.Join(err, stopped)
		}
		return report, err
	}
	return report, errors.Join(err, c.commit(next))
}

func (c *Collector) setTouches(touched map[string]bool) {
	c.touchMu.Lock()
	c.touched = touched
	c.touchMu.Unlock()
}

func (c *Collector) commit(next state) error {
	if err := next.write(c.store.Root()); err != nil {
		return err
	}
	c.candidates.Store(int64(len(next.Candidates)))
	return nil
}

// withRestored adds to records the assets a dry run would have put back,
// except those an upload stored again since, which records has already.
func withRestored(records []record, restored []pipeline.Asset, now time.Time) []record {
	listed := make(map[string]bool, len(records))
	for _, r := range records {
		listed[r.asset.ID] = true
	}
	for _, a := range restored {
		if !listed[a.ID] {
			records = append(records, newRecord(a, now))
		}
	}
	return records
}

func newRecord(asset pipeline.Asset, mod time.Time) record {
	hash, _ := strings.CutPrefix(asset.Hash, "sha256:")
	return record{asset: asset, hash: hash, mod: mod}
}

// records reads every asset record, with how many records name each file.
func (c *Collector) records() ([]record, map[string]int, error) {
	root := c.store.Root()
	entries, err := os.ReadDir(filepath.Join(root, "assets"))
	if err != nil {
		return nil, nil, err
	}
	var records []record
	named := map[string]int{}
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok {
			continue
		}
		asset, err := c.store.Get(id)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		info, statErr := entry.Info()
		if err != nil || statErr != nil {
			return nil, nil, errors.Join(err, statErr)
		}
		for _, name := range asset.Files() {
			named[name]++
		}
		records = append(records, newRecord(asset, info.ModTime()))
	}
	return records, named, nil
}

// liveSet is a Live, for lookups. Files are known by their content hash and
// extension (fileKey), so a name pb-api's text scan ran on from the text
// before it still counts. scoped are the users each scoped file counts for,
// and holders the users who hold an upload hash.
type liveSet struct {
	ids, hashes, files map[string]bool
	scoped             map[string]map[string]bool
	holders            func(hash string) []string
}

func newLiveSet(l Live, holders func(hash string) []string) liveSet {
	set := func(values []string, normal func(string) string) map[string]bool {
		m := make(map[string]bool, len(values))
		for _, v := range values {
			m[normal(v)] = true
		}
		return m
	}
	same := func(s string) string { return s }
	hex := func(s string) string { h, _ := strings.CutPrefix(strings.ToLower(s), "sha256:"); return h }
	scoped := map[string]map[string]bool{}
	for _, s := range l.Scoped {
		for _, name := range s.Files {
			key := fileKey(name)
			if scoped[key] == nil {
				scoped[key] = map[string]bool{}
			}
			for _, user := range s.Users {
				scoped[key][user] = true
			}
		}
	}
	return liveSet{set(l.IDs, same), set(l.Hashes, hex), set(l.Files, fileKey), scoped, holders}
}

// fileKey is a file name without its slug: `<12 hex>.<ext>` of
// `<slug>-<width>w.<12 hex>.<ext>` or `<slug>.<12 hex>.glb`.
func fileKey(name string) string {
	_, key, _ := strings.Cut(name, ".")
	return key
}

func (l liveSet) has(a pipeline.Asset) bool {
	hash, _ := strings.CutPrefix(a.Hash, "sha256:")
	if l.ids[a.ID] || l.hashes[hash] {
		return true
	}
	for _, name := range a.Files() {
		if l.files[fileKey(name)] {
			return true
		}
		if users := l.scoped[fileKey(name)]; users != nil && slices.ContainsFunc(l.holders(hash), func(u string) bool { return users[u] }) {
			return true
		}
	}
	return false
}
