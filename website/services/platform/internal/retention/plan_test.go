package retention

import (
	"maps"
	"slices"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

var now = time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

func rev(id, cfg, kind string, age time.Duration) store.RevisionMeta {
	return store.RevisionMeta{ID: id, ConfigurationID: cfg, Kind: kind, CreatedAt: now.Add(-age), BlobSHA256: []byte(id)}
}

func auto(id string, age time.Duration) store.RevisionMeta {
	return rev(id, "c1", store.KindAutosave, age)
}

func TestPlan(t *testing.T) {
	const us = time.Microsecond
	tests := []struct {
		name  string
		revs  []store.RevisionMeta
		heads []string
		p     Policy
		want  []string
	}{
		// at14 is not yet eligible; were it, it would be its day's newest, and past14 would go.
		{name: "KeepAll boundary", revs: []store.RevisionMeta{
			auto("at14", 14*Day), auto("past14", 14*Day+us), auto("earlier", 14*Day+time.Minute),
		}, want: []string{"earlier"}},
		{name: "older than KeepDaily are all pruned", revs: []store.RevisionMeta{
			auto("at180", 180*Day), auto("past180", 180*Day+us), auto("way-past", 400*Day),
		}, want: []string{"past180", "way-past"}},
		{name: "one per configuration and day", revs: []store.RevisionMeta{
			auto("a1", 20*Day+3*time.Hour), auto("a2", 20*Day+2*time.Hour), auto("a3", 20*Day+time.Hour),
			rev("b1", "c2", store.KindAutosave, 20*Day+3*time.Hour), rev("b2", "c2", store.KindAutosave, 20*Day+2*time.Hour),
		}, want: []string{"a1", "a2", "b1"}},
		{name: "UTC day boundary", revs: []store.RevisionMeta{
			// now is 12:00 UTC: 12h and 12h+1µs earlier than 20 days ago are on two days.
			auto("day-before-last", 20*Day+12*time.Hour+us), auto("day-before-first", 20*Day+12*time.Hour+time.Minute),
			auto("day-of", 20*Day+12*time.Hour),
		}, want: []string{"day-before-first"}},
		{name: "heads and other kinds are kept", revs: []store.RevisionMeta{
			auto("head", 400*Day), rev("cp", "c1", store.KindCheckpoint, 400*Day), rev("imp", "c1", store.KindImport, 400*Day),
			rev("res", "c1", store.KindRestore, 400*Day), auto("old", 400*Day),
		}, heads: []string{"head"}, want: []string{"old"}},
		{name: "off keeps everything", revs: []store.RevisionMeta{auto("old", 400*Day)}, p: Policy{Off: true}},
		{name: "KeepAll 0 keeps everything", revs: []store.RevisionMeta{auto("old", 400*Day)}, p: Policy{KeepDaily: Day}},
		{name: "KeepDaily 0 keeps a daily one forever", revs: []store.RevisionMeta{
			auto("old1", 400*Day), auto("old2", 400*Day+time.Minute),
		}, p: Policy{KeepAll: Day}, want: []string{"old2"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			p := tc.p
			if p == (Policy{}) {
				p = DefaultPolicy()
			}
			heads := map[string]bool{}
			for _, h := range tc.heads {
				heads[h] = true
			}
			got := slices.Sorted(maps.Keys(Plan(tc.revs, heads, now, p)))
			want := slices.Sorted(slices.Values(tc.want))
			if !slices.Equal(got, want) {
				t.Errorf("pruned %v, want %v", got, want)
			}
		})
	}
}

func TestBlobsToPrune(t *testing.T) {
	shared := []byte("shared")
	revs := []store.RevisionMeta{
		{ID: "old", BlobSHA256: shared, Size: 5},
		{ID: "kept", BlobSHA256: shared, Size: 5},
		{ID: "alone", BlobSHA256: []byte("alone"), Size: 7},
		{ID: "done", BlobSHA256: []byte("done"), Size: 9, Pruned: true},
	}
	got := blobsToPrune(revs, map[string]bool{"old": true, "alone": true, "done": true})
	if want := map[string]int64{"alone": 7}; !maps.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestPurgeAt(t *testing.T) {
	if at := DefaultPolicy().PurgeAt(now); at == nil || !at.Equal(now.Add(30*Day)) {
		t.Errorf("default purges at %v", at)
	}
	for _, p := range []Policy{{Off: true, PurgeDeletedAfter: 30 * Day}, {KeepAll: Day}} {
		if at := p.PurgeAt(now); at != nil {
			t.Errorf("%+v purges at %v", p, at)
		}
	}
}
