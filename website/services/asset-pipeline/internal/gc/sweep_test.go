package gc

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

var t0 = time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

// fakeLedger owns the hashes in owned.
type fakeLedger struct {
	owned, pending map[string]bool
	freed          []string
	// during runs once, when a mark asks for the owners: after it listed the records.
	during func()
	// failFree, when set, is what Free fails with.
	failFree error
	// onFree, when set, runs as Free gives a hash's quota back.
	onFree func(hash string)
	// holders are the users holding a hash; an owned one without is held by usr_test.
	holders map[string][]string
}

func (l *fakeLedger) Holders(hash string) []string {
	if users, ok := l.holders[hash]; ok {
		return users
	}
	if l.owned[hash] {
		return []string{"usr_test"}
	}
	return nil
}

func (l *fakeLedger) Owners() (owned, pending map[string]bool) {
	if l.during != nil {
		l.during()
		l.during = nil
	}
	o, p := map[string]bool{}, map[string]bool{}
	for h := range l.owned {
		o[h] = true
	}
	for h := range l.pending {
		p[h] = true
	}
	return o, p
}

func (l *fakeLedger) Free(hash string, stored func() bool) (bool, error) {
	if l.failFree != nil {
		return false, l.failFree
	}
	if l.pending[hash] || stored() {
		return false, nil
	}
	if l.onFree != nil {
		l.onFree(hash)
	}
	l.freed = append(l.freed, hash)
	delete(l.owned, hash)
	return true, nil
}

type env struct {
	t      *testing.T
	st     *store.Store
	ledger *fakeLedger
	now    time.Time
	c      *Collector
	// notAfter is the marks' deadline; onLog, when set, sees each message the collector logs.
	notAfter time.Time
	onLog    func(msg string)
}

// hookHandler passes each message to fn.
type hookHandler struct{ fn func(string) }

func (h hookHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h hookHandler) Handle(_ context.Context, r slog.Record) error {
	h.fn(r.Message)
	return nil
}
func (h hookHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h hookHandler) WithGroup(string) slog.Handler      { return h }

func newEnv(t *testing.T, opts Options) *env {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, st: st, ledger: &fakeLedger{owned: map[string]bool{}, pending: map[string]bool{}}, now: t0}
	e.c = e.open(opts)
	return e
}

func (e *env) open(opts Options) *Collector {
	e.t.Helper()
	log := slog.New(hookHandler{func(msg string) {
		if e.onLog != nil {
			e.onLog(msg)
		}
	}})
	c, err := Open(e.st, e.ledger, opts, func() time.Time { return e.now }, log)
	if err != nil {
		e.t.Fatal(err)
	}
	return c
}

// lenient is DefaultOptions without the share breaker, which stops any mark of
// fewer than 10 owned assets: the tests of the rest use a few.
func lenient() Options {
	opts := DefaultOptions()
	opts.MaxFraction = 1
	return opts
}

func hashOf(name string) string {
	sum := sha256.Sum256([]byte(name))
	return hex.EncodeToString(sum[:])
}

// put stores an image uploaded a year ago, with the files given, and makes
// it owned unless owned is false.
func (e *env) put(name string, owned bool, files ...string) pipeline.Asset {
	e.t.Helper()
	hash := hashOf(name)
	asset := pipeline.Asset{ID: "img-" + hash[:16], Hash: "sha256:" + hash, Fingerprint: "f1"}
	var data []pipeline.File
	for _, f := range files {
		asset.Variants = append(asset.Variants, pipeline.Variant{File: f})
		data = append(data, pipeline.File{Name: f, Data: []byte(f)})
	}
	if err := e.st.Put(asset, data); err != nil {
		e.t.Fatal(err)
	}
	old := t0.AddDate(-1, 0, 0)
	if err := os.Chtimes(filepath.Join(e.st.Root(), "assets", asset.ID+".json"), old, old); err != nil {
		e.t.Fatal(err)
	}
	if owned {
		e.ledger.owned[hash] = true
	}
	return asset
}

func (e *env) mark(m Mark) (Report, error) {
	if m.Instance == "" {
		m.Instance = "inst_a"
	}
	return e.c.Mark(context.Background(), m, e.notAfter)
}

// daily marks once a day from the current time to day days after t0, with the live ids, returning the last report.
func (e *env) daily(day int, live ...string) Report {
	e.t.Helper()
	var r Report
	for ; !e.now.After(t0.AddDate(0, 0, day)); e.now = e.now.Add(Day) {
		var err error
		if r, err = e.mark(Mark{Live: Live{IDs: append(live, "img-keepsetnonempty")}}); err != nil {
			e.t.Fatal(err)
		}
	}
	e.now = e.now.Add(-Day)
	return r
}

func (e *env) exists(parts ...string) bool {
	_, err := os.Stat(filepath.Join(append([]string{e.st.Root()}, parts...)...))
	return err == nil
}

func TestGraceQuarantineAndDelete(t *testing.T) {
	e := newEnv(t, lenient())
	gone := e.put("gone", true, "gone-640w.aaaaaaaaaaaa.webp", "shared-640w.bbbbbbbbbbbb.webp")
	kept := e.put("kept", true, "shared-640w.bbbbbbbbbbbb.webp")
	byHash := e.put("byhash", true, "byhash-640w.cccccccccccc.webp")
	byFile := e.put("byfile", true, "byfile-640w.dddddddddddd.webp")
	unowned := e.put("unowned", false, "unowned-640w.eeeeeeeeeeee.webp")
	// A file no record names, such as one an earlier ingest left that a site still links.
	if err := os.WriteFile(filepath.Join(e.st.Root(), "files", "old-640w.ffffffffffff.webp"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	mark := func() (Report, error) {
		// The file as a scan of `%2fbyfile-…` finds it.
		return e.mark(Mark{Live: Live{IDs: []string{kept.ID}, Hashes: []string{byHash.Hash}, Files: []string{"2f" + byFile.Variants[0].File}}})
	}
	for ; e.now.Before(t0.Add(30 * Day)); e.now = e.now.Add(Day) {
		r, err := mark()
		if err != nil || len(r.Quarantined) != 0 || r.Owned != 4 || r.Live != 3 || r.Candidates != 1 {
			t.Fatalf("%v: %+v %v", e.now, r, err)
		}
	}
	r, err := mark()
	if err != nil || !slices.Equal(r.Quarantined, []string{gone.ID}) {
		t.Fatalf("after 30 days: %+v %v", r, err)
	}
	// A release before the collector would misread the store now.
	if n, err := store.ReadFormat(e.st.Root()); n != store.FormatCollected || err != nil {
		t.Fatalf("the store's format: %d %v", n, err)
	}
	day := filepath.Join("gc", "quarantine", e.now.Format(time.DateOnly))
	if _, err := e.st.Get(gone.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("the quarantined asset is still served")
	}
	if !e.exists(day, "assets", gone.ID+".json") || !e.exists(day, "files", "gone-640w.aaaaaaaaaaaa.webp") {
		t.Fatal("the quarantine lacks the asset")
	}
	if !e.exists("files", "shared-640w.bbbbbbbbbbbb.webp") || !e.exists("files", "old-640w.ffffffffffff.webp") {
		t.Fatal("a file another record names, or no record names, was moved")
	}
	for _, a := range []pipeline.Asset{kept, byHash, byFile, unowned} {
		if _, err := e.st.Get(a.ID); err != nil {
			t.Fatalf("%s: %v", a.ID, err)
		}
	}
	if c, q, _ := e.c.Counts(); c != 0 || q != 1 {
		t.Fatalf("counts %d %d", c, q)
	}

	// Deleted after the quarantine: a full 7 days after the day it began.
	for i := 0; i < 7; i++ {
		e.now = e.now.Add(Day)
		if r, err := mark(); err != nil || len(r.Deleted) != 0 {
			t.Fatalf("day %d of the quarantine: %+v %v", i+1, r, err)
		}
	}
	e.now = e.now.Add(Day)
	r, err = mark()
	if err != nil || !slices.Equal(r.Deleted, []string{gone.ID}) {
		t.Fatalf("after the quarantine: %+v %v", r, err)
	}
	if e.exists(day) || !slices.Equal(e.ledger.freed, []string{hashOf("gone")}) {
		t.Fatalf("the quarantine was not emptied, or the quota not freed: %v", e.ledger.freed)
	}
	events, err := os.ReadFile(filepath.Join(e.st.Root(), "gc", "events.jsonl"))
	if err != nil || len(events) == 0 {
		t.Fatalf("no events: %v", err)
	}
}

func TestMaxGapStartsTheGraceAgain(t *testing.T) {
	e := newEnv(t, lenient())
	e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(0)
	e.now = t0.Add(4 * Day) // more than 72 hours later
	if r := e.daily(33); len(r.Quarantined) != 0 {
		t.Fatalf("quarantined %d days after the gap: %+v", 29, r)
	}
	e.now = t0.Add(34 * Day)
	if r := e.daily(34); len(r.Quarantined) != 1 {
		t.Fatalf("not quarantined 30 days after the gap: %+v", r)
	}
}

func TestUploadedAgainIsNoCandidate(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(29)
	// An upload of an asset the store has renews its record, which outlasts a restart.
	if err := e.st.Renew(a.ID); err != nil {
		t.Fatal(err)
	}
	e.c = e.open(lenient())
	e.now = e.now.Add(Day)
	if r := e.daily(30); len(r.Quarantined) != 0 || r.Candidates != 0 {
		t.Fatalf("a touched asset was collected: %+v", r)
	}
	// As for a new upload, it is a candidate 30 days after it (on day 30 of the test clock), and due 30 days later.
	renewed := t0.AddDate(0, 0, 30)
	if err := os.Chtimes(filepath.Join(e.st.Root(), "assets", a.ID+".json"), renewed, renewed); err != nil {
		t.Fatal(err)
	}
	e.now = e.now.Add(Day)
	if r := e.daily(89); len(r.Quarantined) != 0 {
		t.Fatalf("%+v", r)
	}
	e.now = e.now.Add(Day)
	if r := e.daily(90); !slices.Equal(r.Quarantined, []string{a.ID}) {
		t.Fatalf("%+v", r)
	}

	// Uploading now, or uploaded recently, keeps an asset too.
	e.put("b", true, "b-640w.bbbbbbbbbbbb.webp")
	e.ledger.pending[hashOf("b")] = true
	e.now = e.now.Add(Day)
	if r := e.daily(91); r.Candidates != 0 {
		t.Fatalf("a pending upload is a candidate: %+v", r)
	}
	delete(e.ledger.pending, hashOf("b"))
	recent := e.now.Add(-Day)
	os.Chtimes(filepath.Join(e.st.Root(), "assets", "img-"+hashOf("b")[:16]+".json"), recent, recent)
	e.now = e.now.Add(Day)
	if r := e.daily(92); r.Candidates != 0 {
		t.Fatalf("a recent upload is a candidate: %+v", r)
	}
}

func TestBreakers(t *testing.T) {
	e := newEnv(t, DefaultOptions())
	for _, name := range []string{"a", "b", "c"} {
		e.put(name, true, name+"-640w.aaaaaaaaaaaa.webp")
	}
	if _, err := e.mark(Mark{}); !errors.Is(err, ErrEmpty) {
		t.Fatalf("an empty live set: %v", err)
	}
	if _, err := e.mark(Mark{DryRun: true, Live: Live{Scoped: []Scoped{{Users: []string{"usr_alice"}}}}}); !errors.Is(err, ErrEmpty) {
		t.Fatalf("scoped declarations with no files: %v", err)
	}
	// A site's linked files alone are a live set.
	if _, err := e.mark(Mark{DryRun: true, Live: Live{Scoped: []Scoped{{Users: []string{"usr_alice"}, Files: []string{"a-640w.aaaaaaaaaaaa.webp"}}}}}); err != nil {
		t.Fatalf("scoped files alone: %v", err)
	}
	e.daily(0)
	if _, err := e.mark(Mark{Instance: "inst_b", Live: Live{IDs: []string{"x"}}}); !errors.Is(err, ErrInstance) {
		t.Fatalf("another pb-api: %v", err)
	}
	e.now = e.now.Add(Day)
	e.daily(29)
	e.now = e.now.Add(Day)
	// All 3 are due; at most 10% of 3, rounded down, may go: none.
	if _, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); !errors.Is(err, ErrTooMany) || !strings.Contains(err.Error(), "at most 0") {
		t.Fatalf("too many: %v", err)
	}
	if e.exists("gc", "quarantine") {
		t.Fatal("a refused mark quarantined")
	}
	if r, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}, Force: true}); err != nil || len(r.Quarantined) != 3 {
		t.Fatalf("forced: %+v %v", r, err)
	}
	// The pinned instance survives a restart.
	if _, err := e.open(DefaultOptions()).Mark(context.Background(), Mark{Instance: "inst_b", Live: Live{IDs: []string{"x"}}}, time.Time{}); !errors.Is(err, ErrInstance) {
		t.Fatalf("after a restart: %v", err)
	}
}

func TestDryRunChangesNothing(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	if _, err := e.mark(Mark{DryRun: true, Live: Live{IDs: []string{"x"}}}); err != nil || e.exists("gc") {
		t.Fatalf("a dry run wrote state: %v", err)
	}
	e.daily(29)
	e.now = e.now.Add(Day)
	before, _ := os.ReadFile(filepath.Join(e.st.Root(), "gc", "state.json"))
	r, err := e.mark(Mark{DryRun: true, Live: Live{IDs: []string{"x"}}})
	if err != nil || !r.DryRun || !slices.Equal(r.Quarantined, []string{a.ID}) {
		t.Fatalf("%+v %v", r, err)
	}
	after, _ := os.ReadFile(filepath.Join(e.st.Root(), "gc", "state.json"))
	if string(before) != string(after) || e.exists("gc", "quarantine") || e.exists(store.FormatFile) {
		t.Fatal("a dry run changed the state or the store")
	}
}

func TestTouchesLastOneMark(t *testing.T) {
	e := newEnv(t, lenient())
	// Between marks, nothing is kept: an upload stored then renews its record instead.
	e.c.Touch(hashOf("a"))
	if e.c.wasTouched(hashOf("a")) {
		t.Fatal("a touch between marks was kept")
	}
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(29)
	e.now = e.now.Add(Day)
	// An upload that begins during the mark keeps the asset, in a dry run as in a real mark.
	for _, dry := range []bool{true, false} {
		e.ledger.during = func() { e.c.Touch(hashOf("a")) }
		if r, err := e.mark(Mark{DryRun: dry, Live: Live{IDs: []string{"x"}}}); err != nil || len(r.Quarantined) != 0 {
			t.Fatalf("dry run %v: %+v %v", dry, r, err)
		}
		if e.c.wasTouched(hashOf("a")) {
			t.Fatal("a touch outlasted its mark")
		}
	}
	if _, err := e.st.Get(a.ID); err != nil {
		t.Fatal(err)
	}
}

func TestRenewedDuringTheMarkStays(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(29)
	e.now = e.now.Add(Day)
	// Uploaded again after the mark listed the records, by an upload that began before the mark.
	e.ledger.during = func() {
		if err := e.st.Renew(a.ID); err != nil {
			t.Fatal(err)
		}
	}
	if r, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); err != nil || len(r.Quarantined) != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	if _, err := e.st.Get(a.ID); err != nil {
		t.Fatal(err)
	}
}

func TestMaxFractionRoundsDown(t *testing.T) {
	e := newEnv(t, DefaultOptions())
	var names []string
	for i := range 11 {
		names = append(names, string(rune('a'+i)))
		e.put(names[i], true, names[i]+"-640w.aaaaaaaaaaaa.webp")
	}
	// Two of 11 are unused: 18%, past the 10%, though ceil(1.1) would be 2.
	live := func() []string {
		var ids []string
		for _, n := range names[2:] {
			ids = append(ids, "img-"+hashOf(n)[:16])
		}
		return ids
	}()
	for ; !e.now.After(t0.AddDate(0, 0, 29)); e.now = e.now.Add(Day) {
		if _, err := e.mark(Mark{Live: Live{IDs: live}}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.mark(Mark{Live: Live{IDs: live}}); !errors.Is(err, ErrTooMany) || !strings.Contains(err.Error(), "2 of 11 owned assets, at most 1") {
		t.Fatalf("%v", err)
	}
	// One of 11 is within it.
	if r, err := e.mark(Mark{Live: Live{IDs: append(live, "img-"+hashOf("a")[:16])}}); err != nil || len(r.Quarantined) != 1 {
		t.Fatalf("%+v %v", r, err)
	}
}

func TestRestoredAssetKeepsItsSharedFiles(t *testing.T) {
	opts := lenient()
	opts.Quarantine = 90 * Day
	e := newEnv(t, opts)
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp", "shared-640w.bbbbbbbbbbbb.webp")
	e.daily(30)
	if _, err := e.st.Get(a.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("not quarantined")
	}
	// b, uploaded with a's file, becomes due on the day a mark names a again.
	e.put("b", true, "shared-640w.bbbbbbbbbbbb.webp")
	e.now = e.now.Add(Day)
	e.daily(60)
	e.now = e.now.Add(Day)
	e.daily(61, a.ID)
	if got, err := e.st.Get(a.ID); err != nil || !e.st.Complete(got) {
		t.Fatalf("a was put back without its shared file: %v", err)
	}
	if _, err := e.st.Get("img-" + hashOf("b")[:16]); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("b was not quarantined")
	}
}

func TestQuotaOfAnUploadUnderWayIsFreedLater(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(30)
	// An upload of it is under way when its quarantine ends: its quota stays.
	e.ledger.pending[hashOf("a")] = true
	e.now = e.now.Add(8 * Day)
	if r := e.daily(38); !slices.Equal(r.Deleted, []string{a.ID}) || len(e.ledger.freed) != 0 {
		t.Fatalf("%+v %v", r, e.ledger.freed)
	}
	if st, _ := readState(e.st.Root()); st.Unfreed[a.ID] != hashOf("a") {
		t.Fatalf("not noted: %+v", st)
	}
	// The upload failed: a later mark, after a restart, gives the quota back.
	delete(e.ledger.pending, hashOf("a"))
	e.c = e.open(lenient())
	e.now = e.now.Add(Day)
	e.daily(39)
	if !slices.Equal(e.ledger.freed, []string{hashOf("a")}) {
		t.Fatalf("freed %v", e.ledger.freed)
	}
	if st, _ := readState(e.st.Root()); len(st.Unfreed) != 0 {
		t.Fatalf("still noted: %+v", st)
	}

	// One that stored the asset keeps its quota, and is forgotten.
	b := e.put("b", true, "b-640w.bbbbbbbbbbbb.webp")
	e.now = e.now.Add(Day)
	if r := e.daily(70); !slices.Equal(r.Quarantined, []string{b.ID}) {
		t.Fatalf("%+v", r)
	}
	e.ledger.pending[hashOf("b")] = true
	e.now = e.now.Add(8 * Day)
	if r := e.daily(78); !slices.Equal(r.Deleted, []string{b.ID}) {
		t.Fatalf("%+v", r)
	}
	if st, _ := readState(e.st.Root()); st.Unfreed[b.ID] != hashOf("b") {
		t.Fatalf("not noted: %+v", st)
	}
	delete(e.ledger.pending, hashOf("b"))
	e.put("b", true, "b-640w.bbbbbbbbbbbb.webp")
	e.now = e.now.Add(Day)
	e.daily(79)
	if st, _ := readState(e.st.Root()); len(st.Unfreed) != 0 || slices.Contains(e.ledger.freed, hashOf("b")) {
		t.Fatalf("%+v %v", st, e.ledger.freed)
	}
}

func TestUnfreedIsKeptUntilFreed(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(30)
	day := filepath.Join("gc", "quarantine", e.now.Format(time.DateOnly))
	e.ledger.pending[hashOf("a")] = true
	e.now = e.now.Add(8 * Day)
	// The note cannot be written: the quarantined record stays.
	state := filepath.Join(e.st.Root(), "gc", "state.json")
	e.ledger.during = func() {
		if err := errors.Join(os.Remove(state), os.Mkdir(state, 0o755)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); err == nil || !e.exists(day, "assets", a.ID+".json") {
		t.Fatalf("the record went without its note: %v", err)
	}
	if err := os.Remove(state); err != nil {
		t.Fatal(err)
	}
	if r, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); err != nil || !slices.Equal(r.Deleted, []string{a.ID}) || e.exists(day) {
		t.Fatalf("%+v %v", r, err)
	}
	// Resetting the instance keeps the note, and so does a release that fails.
	if err := ResetInstance(e.st.Root(), e.now); err != nil {
		t.Fatal(err)
	}
	delete(e.ledger.pending, hashOf("a"))
	e.ledger.failFree = errors.New("the ledger is full")
	e.now = e.now.Add(Day)
	if _, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); !errors.Is(err, e.ledger.failFree) {
		t.Fatalf("the release did not fail: %v", err)
	}
	if st, _ := readState(e.st.Root()); st.Unfreed[a.ID] != hashOf("a") {
		t.Fatalf("not noted: %+v", st)
	}
	e.ledger.failFree = nil
	e.now = e.now.Add(Day)
	if _, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); err != nil || !slices.Equal(e.ledger.freed, []string{hashOf("a")}) {
		t.Fatalf("freed %v: %v", e.ledger.freed, err)
	}
	if st, _ := readState(e.st.Root()); len(st.Unfreed) != 0 {
		t.Fatalf("still noted: %+v", st)
	}
}

// The quarantined copy goes, durably, before its quota is given back, and the
// quota is owed meanwhile: a purge stopped between the two leaves no copy to
// restore without its charge, and the next mark gives the quota back.
func TestPurgeRemovesTheCopyBeforeFreeing(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(30)
	day := filepath.Join("gc", "quarantine", e.now.Format(time.DateOnly))
	e.ledger.onFree = func(string) {
		if e.exists(day) {
			t.Error("quota given back while the quarantined copy is there")
		}
		if st, _ := readState(e.st.Root()); st.Unfreed[a.ID] != hashOf("a") {
			t.Errorf("quota given back that was not noted as owed: %+v", st)
		}
	}
	// Stopped as it gives the quota back: the copy is gone, the quota owed.
	e.ledger.failFree = errors.New("stopped")
	e.now = e.now.Add(8 * Day)
	if _, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); !errors.Is(err, e.ledger.failFree) || e.exists(day) {
		t.Fatalf("%v, the copy is there: %v", err, e.exists(day))
	}
	if err := Restore(e.st.Root(), a.ID, e.now); err == nil {
		t.Fatal("restored an asset whose quota is being given back")
	}
	e.ledger.failFree = nil
	e.now = e.now.Add(Day)
	if _, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); err != nil || !slices.Equal(e.ledger.freed, []string{hashOf("a")}) {
		t.Fatalf("freed %v: %v", e.ledger.freed, err)
	}
	if st, _ := readState(e.st.Root()); len(st.Unfreed) != 0 {
		t.Fatalf("still owed: %+v", st)
	}
}

// A site's linked files keep only its members' assets: text another site
// publishes neither keeps an asset nor brings it back from the quarantine.
func TestScopedFilesKeepTheirUsersAssetsAlone(t *testing.T) {
	e := newEnv(t, lenient())
	mine := e.put("mine", true, "mine-640w.aaaaaaaaaaaa.webp")
	theirs := e.put("theirs", true, "theirs-640w.bbbbbbbbbbbb.webp")
	e.ledger.holders = map[string][]string{hashOf("mine"): {"usr_bob", "usr_alice"}, hashOf("theirs"): {"usr_carol"}}
	live := Live{IDs: []string{"img-keepsetnonempty"}, Scoped: []Scoped{{Users: []string{"usr_alice"},
		Files: []string{"x2f" + mine.Variants[0].File, theirs.Variants[0].File}}}}
	for ; !e.now.After(t0.Add(30 * Day)); e.now = e.now.Add(Day) {
		if _, err := e.mark(Mark{Live: live}); err != nil {
			t.Fatal(err)
		}
	}
	e.now = e.now.Add(-Day)
	if _, err := e.st.Get(mine.ID); err != nil {
		t.Fatalf("a member's asset: %v", err)
	}
	if _, err := e.st.Get(theirs.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("another user's asset was kept: %v", err)
	}
	e.now = e.now.Add(Day)
	if r, err := e.mark(Mark{Live: live}); err != nil || len(r.Restored) != 0 {
		t.Fatalf("restored by another site's text: %+v %v", r, err)
	}
	// Its holder's site names it: it comes back.
	live.Scoped = append(live.Scoped, Scoped{Users: []string{"usr_carol"}, Files: []string{theirs.Variants[0].File}})
	if r, err := e.mark(Mark{Live: live}); err != nil || !slices.Equal(r.Restored, []string{theirs.ID}) {
		t.Fatalf("%+v %v", r, err)
	}
}

// A file several sites link keeps an asset when any of their users holds
// it: a site's members, or the user who made one of its kept deploys and has
// left it since.
func TestScopedFilesKeepAnyOfTheirSitesUsersAssets(t *testing.T) {
	e := newEnv(t, lenient())
	old := e.put("old", true, "old-640w.aaaaaaaaaaaa.webp")
	e.ledger.holders = map[string][]string{hashOf("old"): {"usr_dave"}}
	file := old.Variants[0].File
	live := Live{IDs: []string{"img-keepsetnonempty"}, Scoped: []Scoped{{Users: []string{"usr_alice"}, Files: []string{file}},
		{Users: []string{"usr_alice", "usr_dave"}, Files: []string{file}}}}
	for ; !e.now.After(t0.Add(40 * Day)); e.now = e.now.Add(Day) {
		if r, err := e.mark(Mark{Live: live}); err != nil || len(r.Quarantined) != 0 {
			t.Fatalf("%+v %v", r, err)
		}
	}
	if _, err := e.st.Get(old.ID); err != nil {
		t.Fatalf("a deployer's asset: %v", err)
	}
}

// The deadline may pass while quarantine waits for the asset's lock, or for
// the uploads under way: it moves nothing then.
func TestQuarantineStopsAfterEachWait(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	records, named, err := e.c.records()
	if err != nil || len(records) != 1 {
		t.Fatalf("%+v %v", records, err)
	}
	day := filepath.Join(e.st.Root(), "gc", "quarantine", "2026-03-01")
	for _, after := range []int{0, 1} {
		calls := 0
		stop := func() error {
			if calls++; calls > after {
				return ErrLate
			}
			return nil
		}
		if moved, err := e.c.quarantine(records[0], day, maps.Clone(named), stop); moved || !errors.Is(err, ErrLate) {
			t.Fatalf("stopped after %d checks: %v %v", after, moved, err)
		}
		if _, err := e.st.Get(a.ID); err != nil {
			t.Fatalf("moved past the deadline: %v", err)
		}
	}
}

// The deadline may pass while a day of the quarantine is read, or its state
// committed: its copies stay then.
func TestPurgeStopsBeforeEachDayGoes(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	records, named, err := e.c.records()
	if err != nil || len(records) != 1 {
		t.Fatalf("%+v %v", records, err)
	}
	day := filepath.Join("gc", "quarantine", t0.Format(time.DateOnly))
	if moved, err := e.c.quarantine(records[0], filepath.Join(e.st.Root(), day), named, func() error { return nil }); !moved || err != nil {
		t.Fatalf("%v %v", moved, err)
	}
	for _, after := range []int{1, 2} {
		calls := 0
		stop := func() error {
			if calls++; calls > after {
				return ErrLate
			}
			return nil
		}
		next := state{Unfreed: map[string]string{}}
		deleted, err := e.c.purge(t0.Add(100*Day), newLiveSet(Live{}, e.ledger.Holders), false, &next, stop)
		if len(deleted) != 0 || !errors.Is(err, ErrLate) || !e.exists(day, "assets", a.ID+".json") {
			t.Fatalf("stopped after %d checks: %v %v", after, deleted, err)
		}
	}
}

func TestDryRunCountsWhatItWouldPutBack(t *testing.T) {
	e := newEnv(t, Options{Grace: Day, MaxGap: 72 * time.Hour, Quarantine: 100 * Day, MaxFraction: 0.1})
	q := e.put("q", true, "q-640w.aaaaaaaaaaaa.webp")
	e.daily(0)
	e.now = e.now.Add(Day)
	if r, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}, Force: true}); err != nil || !slices.Equal(r.Quarantined, []string{q.ID}) {
		t.Fatalf("%+v %v", r, err)
	}
	// 9 owned assets in the store, 1 of them due, and 1 in the quarantine that the mark puts back: 10 owned, at most 1 may go.
	live := []string{q.ID}
	for i := range 8 {
		live = append(live, e.put(fmt.Sprint("live", i), true).ID)
	}
	d := e.put("d", true, "d-640w.bbbbbbbbbbbb.webp")
	e.now = e.now.Add(Day)
	e.mark(Mark{Live: Live{IDs: live[1:]}})
	e.now = e.now.Add(Day)
	for _, dry := range []bool{true, false} {
		r, err := e.mark(Mark{DryRun: dry, Live: Live{IDs: live}})
		if err != nil || r.Owned != 10 || r.Live != 9 || !slices.Equal(r.Quarantined, []string{d.ID}) || !slices.Equal(r.Restored, []string{q.ID}) {
			t.Fatalf("dry run %v: %+v %v", dry, r, err)
		}
	}
}

// An asset a dry run would put back, but that an upload stored again before
// the records were listed, counts once.
func TestDryRunCountsAnUploadedRestorationOnce(t *testing.T) {
	a := pipeline.Asset{ID: "img-a", Hash: "sha256:" + hashOf("a")}
	b := pipeline.Asset{ID: "img-b", Hash: "sha256:" + hashOf("b")}
	got := withRestored([]record{newRecord(a, t0)}, []pipeline.Asset{a, b}, t0)
	if len(got) != 2 || got[0].asset.ID != a.ID || got[1].asset.ID != b.ID {
		t.Fatalf("%+v", got)
	}
}

func TestRestoreNeedsEveryFile(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp", "a-320w.aaaaaaaaaaab.webp")
	e.daily(30)
	st, err := ReadStatus(e.st.Root())
	if err != nil || st.Instance != "inst_a" || !slices.Equal(st.Quarantined[e.now.Format(time.DateOnly)], []string{a.ID}) {
		t.Fatalf("status %+v %v", st, err)
	}
	day := filepath.Join("gc", "quarantine", e.now.Format(time.DateOnly))
	file := "a-640w.aaaaaaaaaaaa.webp"
	if err := os.Rename(filepath.Join(e.st.Root(), day, "files", file), filepath.Join(e.st.Root(), file)); err != nil {
		t.Fatal(err)
	}
	if err := Restore(e.st.Root(), a.ID, e.now); err == nil {
		t.Fatal("restored with a file missing")
	}
	if !e.exists(day, "assets", a.ID+".json") || !e.exists(day, "files", "a-320w.aaaaaaaaaaab.webp") {
		t.Fatal("a failed restore moved something")
	}
	// A file that is back in the store is fine.
	if err := os.Rename(filepath.Join(e.st.Root(), file), filepath.Join(e.st.Root(), "files", file)); err != nil {
		t.Fatal(err)
	}
	if err := Restore(e.st.Root(), a.ID, e.now); err != nil {
		t.Fatal(err)
	}
}

func TestRestoreBringsBack(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(30)
	if err := Restore(e.st.Root(), a.ID, e.now); err != nil {
		t.Fatal(err)
	}
	if got, err := e.st.Get(a.ID); err != nil || !e.st.Complete(got) {
		t.Fatalf("not restored: %v", err)
	}
	if err := Restore(e.st.Root(), a.ID, e.now); err == nil {
		t.Fatal("restored twice")
	}
	// It counts as uploaded now: no candidate for the grace period, and never deleted from the old quarantine day.
	e.now = e.now.Add(Day)
	if r := e.daily(59); r.Candidates != 0 || len(r.Quarantined) != 0 || len(r.Deleted) != 0 || len(e.ledger.freed) != 0 {
		t.Fatalf("%+v %v", r, e.ledger.freed)
	}
	if _, err := e.st.Get(a.ID); err != nil {
		t.Fatal(err)
	}
}

func TestUploadDuringTheMarkKeepsItsFiles(t *testing.T) {
	e := newEnv(t, lenient())
	gone := e.put("gone", true, "gone-640w.aaaaaaaaaaaa.webp", "same-640w.bbbbbbbbbbbb.webp")
	e.daily(29)
	e.now = e.now.Add(Day)
	// Stored after the mark listed the records: Put finds the shared file there and leaves it.
	e.ledger.during = func() { e.put("new", false, "same-640w.bbbbbbbbbbbb.webp") }
	if r, err := e.mark(Mark{Live: Live{IDs: []string{"x"}}}); err != nil || !slices.Equal(r.Quarantined, []string{gone.ID}) {
		t.Fatalf("%+v %v", r, err)
	}
	if !e.exists("files", "same-640w.bbbbbbbbbbbb.webp") || e.exists("files", "gone-640w.aaaaaaaaaaaa.webp") {
		t.Fatal("the file the new record names was quarantined, or the other was not")
	}
}

func TestALiveQuarantinedAssetComesBack(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(30)
	if _, err := e.st.Get(a.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatal("not quarantined")
	}
	// A version naming it is pushed again: a dry run says so, and the mark puts it back.
	e.now = e.now.Add(Day)
	if r, err := e.mark(Mark{Live: Live{Hashes: []string{a.Hash}}, DryRun: true}); err != nil || !slices.Equal(r.Restored, []string{a.ID}) || e.exists("assets", a.ID+".json") {
		t.Fatalf("dry run: %+v %v", r, err)
	}
	e.now = e.now.Add(7 * Day)
	if r, err := e.mark(Mark{Live: Live{Hashes: []string{a.Hash}}}); err != nil || !slices.Equal(r.Restored, []string{a.ID}) || len(r.Deleted) != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	if got, err := e.st.Get(a.ID); err != nil || !e.st.Complete(got) || len(e.ledger.freed) != 0 {
		t.Fatalf("not back: %v %v", err, e.ledger.freed)
	}
}

func TestResetInstanceAndTheLock(t *testing.T) {
	e := newEnv(t, lenient())
	e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	e.daily(5)
	if _, err := e.mark(Mark{Instance: "inst_b", Live: Live{IDs: []string{"x"}}}); !errors.Is(err, ErrInstance) || !strings.Contains(err.Error(), "pb-assets gc reset-instance") {
		t.Fatalf("another pb-api: %v", err)
	}
	unlock, err := LockStore(e.st.Root())
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error)
	go func() { done <- ResetInstance(e.st.Root(), e.now) }()
	select {
	case <-done:
		t.Fatal("reset while the store was locked")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	// The new pb-api is taken, and the grace period starts again.
	if r, err := e.mark(Mark{Instance: "inst_b", Live: Live{IDs: []string{"x"}}}); err != nil || r.Candidates != 1 {
		t.Fatalf("after the reset: %+v %v", r, err)
	}
	if st, _ := ReadStatus(e.st.Root()); st.Instance != "inst_b" {
		t.Fatalf("pinned %q", st.Instance)
	}
}

// A real mark refuses to begin at its deadline, and stops before the next
// quarantine, or day of the quarantine to delete, once it has passed, keeping
// its state; a dry run, or a cancelled request, too.
func TestDeadlineStopsTheMark(t *testing.T) {
	e := newEnv(t, lenient())
	a := e.put("a", true, "a-640w.aaaaaaaaaaaa.webp")
	b := e.put("b", true, "b-640w.bbbbbbbbbbbb.webp")
	c := e.put("c", true, "c-640w.cccccccccccc.webp")
	// b is seen first a day later than a and c, so it is due a day later.
	live := func(ids ...string) Mark { return Mark{Live: Live{IDs: append(ids, "img-keepsetnonempty")}} }
	if _, err := e.mark(live(b.ID)); err != nil {
		t.Fatal(err)
	}
	for e.now = e.now.Add(Day); e.now.Before(t0.Add(30 * Day)); e.now = e.now.Add(Day) {
		if _, err := e.mark(live()); err != nil {
			t.Fatal(err)
		}
	}
	state := func() []byte {
		data, _ := os.ReadFile(filepath.Join(e.st.Root(), "gc", "state.json"))
		return data
	}
	before := state()

	// At the deadline, nothing is done; a dry run ignores it; a cancelled request does nothing either.
	e.notAfter = e.now
	if r, err := e.mark(live()); !errors.Is(err, ErrLate) || len(r.Quarantined) != 0 || e.exists("gc", "quarantine") || string(state()) != string(before) {
		t.Fatalf("at the deadline: %+v %v", r, err)
	}
	if r, err := e.mark(Mark{Live: live().Live, DryRun: true}); err != nil || len(r.Quarantined) != 2 {
		t.Fatalf("a dry run at the deadline: %+v %v", r, err)
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := e.c.Mark(cancelled, Mark{Instance: "inst_a", Live: live().Live}, time.Time{}); !errors.Is(err, context.Canceled) || e.exists("gc", "quarantine") {
		t.Fatalf("cancelled: %v", err)
	}

	// The deadline passes as the first asset is quarantined: the second stays, and the state is not committed.
	e.notAfter = e.now.Add(time.Hour)
	at := e.now
	e.onLog = func(msg string) {
		if msg == "asset quarantined" {
			e.now = e.notAfter
		}
	}
	r, err := e.mark(live())
	if !errors.Is(err, ErrLate) || len(r.Quarantined) != 1 || string(state()) != string(before) {
		t.Fatalf("the deadline passed during the mark: %+v %v", r, err)
	}
	stayed := a
	if r.Quarantined[0] == a.ID {
		stayed = c
	}
	if _, err := e.st.Get(stayed.ID); err != nil {
		t.Fatalf("quarantined past the deadline: %v", err)
	}
	e.onLog, e.notAfter = nil, time.Time{}
	for e.now = at; e.now.Before(t0.Add(32 * Day)); e.now = e.now.Add(Day) {
		if _, err := e.mark(live()); err != nil {
			t.Fatal(err)
		}
	}
	if !e.exists("gc", "quarantine", t0.Add(30*Day).Format(time.DateOnly)) || !e.exists("gc", "quarantine", t0.Add(31*Day).Format(time.DateOnly)) {
		t.Fatal("not quarantined on two days")
	}

	// Both days are over: the deadline passes as the first is deleted, and the second stays.
	e.now = t0.Add(39 * Day)
	e.notAfter = e.now.Add(time.Hour)
	e.onLog = func(msg string) {
		if msg == "asset deleted" {
			e.now = e.notAfter
		}
	}
	r, err = e.mark(live())
	if !errors.Is(err, ErrLate) || len(r.Deleted) != 2 || e.exists("gc", "quarantine", t0.Add(30*Day).Format(time.DateOnly)) ||
		!e.exists("gc", "quarantine", t0.Add(31*Day).Format(time.DateOnly)) {
		t.Fatalf("the deadline passed during the purge: %+v %v", r, err)
	}
}
