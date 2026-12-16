// Package retention prunes the documents of old autosaves and purges
// projects deleted long ago.
//
// History is never rewritten: every revision row stays, with its parent
// chain, and so does the append-only trigger. Pruning empties only a
// document_blobs row (its bytes, with pruned_at set) once no kept revision
// uses it, and gives its size back to the project.
package retention

import (
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Day is a day, for the flags' d suffix and the policy's defaults.
const Day = 24 * time.Hour

// Policy says what is kept. A zero duration keeps forever.
type Policy struct {
	// Off keeps everything: nothing is pruned or purged.
	Off bool
	// KeepAll keeps every autosave this young.
	KeepAll time.Duration
	// KeepDaily keeps, among older autosaves this young, the newest of each
	// configuration's UTC day; older ones are pruned.
	KeepDaily time.Duration
	// PurgeDeletedAfter purges projects deleted this long ago.
	PurgeDeletedAfter time.Duration
}

// DefaultPolicy keeps every autosave for 14 days, a daily one for 180, and
// deleted projects for 30.
func DefaultPolicy() Policy {
	return Policy{KeepAll: 14 * Day, KeepDaily: 180 * Day, PurgeDeletedAfter: 30 * Day}
}

// PurgeAt is when a project deleted at deletedAt is purged, or nil when it never is.
func (p Policy) PurgeAt(deletedAt time.Time) *time.Time {
	if p.Off || p.PurgeDeletedAfter == 0 {
		return nil
	}
	at := deletedAt.Add(p.PurgeDeletedAfter)
	return &at
}

// Plan is the revisions whose documents p lets go at now: autosaves older
// than KeepAll that no configuration has as its head, but for the newest of
// each configuration's UTC day among those younger than KeepDaily.
// Checkpoints, imports and restores are kept forever. heads is the set of
// configurations' head revision IDs.
func Plan(revs []store.RevisionMeta, heads map[string]bool, now time.Time, p Policy) map[string]bool {
	prune := map[string]bool{}
	if p.Off || p.KeepAll == 0 {
		return prune
	}
	// The newest eligible revision of each (configuration, day) in the daily window.
	newest := map[[2]string]store.RevisionMeta{}
	for _, r := range revs {
		age := now.Sub(r.CreatedAt)
		if r.Kind != store.KindAutosave || heads[r.ID] || age <= p.KeepAll {
			continue
		}
		prune[r.ID] = true
		if p.KeepDaily != 0 && age > p.KeepDaily {
			continue
		}
		key := [2]string{r.ConfigurationID, r.CreatedAt.UTC().Format(time.DateOnly)}
		if n, ok := newest[key]; !ok || later(r, n) {
			newest[key] = r
		}
	}
	for _, r := range newest {
		delete(prune, r.ID)
	}
	return prune
}

// later orders revisions as lists do: by time, then by ID.
func later(a, b store.RevisionMeta) bool {
	return a.CreatedAt.After(b.CreatedAt) || a.CreatedAt.Equal(b.CreatedAt) && a.ID > b.ID
}

// blobsToPrune is each unpruned document only pruned revisions use, with its size.
func blobsToPrune(revs []store.RevisionMeta, prune map[string]bool) map[string]int64 {
	out, kept := map[string]int64{}, map[string]bool{}
	for _, r := range revs {
		sha := string(r.BlobSHA256)
		switch {
		case !prune[r.ID]:
			kept[sha] = true
		case !r.Pruned:
			out[sha] = r.Size
		}
	}
	for sha := range kept {
		delete(out, sha)
	}
	return out
}
