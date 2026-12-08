package retention

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/ops"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

var ctx = context.Background()

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func doc(s string) []byte { return []byte(`{"schemaVersion":9,"n":"` + s + `"}`) }

// history is a project whose main configuration has, oldest first: an old
// autosave alone with its document, an old autosave sharing its document
// with a checkpoint, and a fresh autosave as the head.
type history struct {
	project            store.Project
	alone, shared, cpt store.Revision
	head               store.Revision
}

func makeHistory(t *testing.T, st store.Store, owner store.User) history {
	t.Helper()
	p, first, cfg := storetest.Project(t, st, owner, "", now.Add(-400*Day))
	must(t, st.AddProjectBytes(ctx, p.ID, first.Size))
	h := history{project: p}
	push := func(d, kind string, age time.Duration) store.Revision {
		r, err := storetest.Push(st, &cfg, owner.ID, doc(d), kind, now.Add(-age))
		must(t, err)
		return r
	}
	h.alone = push("alone", store.KindAutosave, 300*Day)
	h.shared = push("shared", store.KindAutosave, 300*Day-time.Hour)
	h.cpt = push("shared", store.KindCheckpoint, 300*Day-2*time.Hour)
	h.head = push("head", store.KindAutosave, time.Hour)
	return h
}

func bytesUsed(t *testing.T, st store.Store, id string) int64 {
	t.Helper()
	sums, err := st.(store.Migrator).SumBlobSizesByProject(ctx)
	must(t, err)
	for _, s := range sums {
		if s.ProjectID == id {
			if s.BytesUsed != s.BlobBytes {
				t.Errorf("project %s records %d bytes, its kept documents take %d", id, s.BytesUsed, s.BlobBytes)
			}
			return s.BytesUsed
		}
	}
	t.Fatalf("no project %s", id)
	return 0
}

func TestSweepPrunes(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		alice := storetest.User(t, st, "alice")
		h := makeHistory(t, st, alice)
		before := bytesUsed(t, st, h.project.ID)

		dry := &Sweeper{Store: st, Policy: DefaultPolicy(), DryRun: true}
		res, err := dry.All(ctx, now)
		must(t, err)
		if len(res.Pruned) != 1 || res.Pruned[0].Revisions != 1 || bytesUsed(t, st, h.project.ID) != before {
			t.Fatalf("dry run %+v", res)
		}

		s := &Sweeper{Store: st, Policy: DefaultPolicy()}
		res, err = s.All(ctx, now)
		must(t, err)
		size := int64(len(doc("alone")))
		if len(res.Pruned) != 1 || res.Pruned[0] != (ProjectResult{h.project.ID, 1, size}) {
			t.Fatalf("result %+v", res)
		}
		if got := bytesUsed(t, st, h.project.ID); got != before-size {
			t.Errorf("bytes used %d, want %d", got, before-size)
		}
		blob, err := st.GetBlob(ctx, h.project.ID, h.alone.BlobSHA256)
		must(t, err)
		if len(blob.Bytes) != 0 || blob.PrunedAt == nil || !blob.PrunedAt.Equal(now) || blob.Size != size {
			t.Errorf("pruned blob %+v", blob)
		}
		// The autosave sharing the checkpoint's document keeps it.
		for _, r := range []store.Revision{h.shared, h.cpt, h.head} {
			got, err := st.GetRevision(ctx, h.project.ID, r.ID)
			must(t, err)
			if b, _ := st.GetBlob(ctx, h.project.ID, r.BlobSHA256); got.Pruned || len(b.Bytes) == 0 {
				t.Errorf("revision %s (%s) lost its document", r.ID, r.Kind)
			}
		}
		got, err := st.GetRevision(ctx, h.project.ID, h.alone.ID)
		must(t, err)
		if !got.Pruned || got.Kind != h.alone.Kind || got.ParentID != h.alone.ParentID || got.Size != size {
			t.Errorf("pruned revision %+v", got)
		}

		digest := digestOf(t, st)
		res, err = s.All(ctx, now)
		must(t, err)
		if len(res.Pruned) != 0 || !maps.Equal(digest, digestOf(t, st)) {
			t.Errorf("a second run changed something: %+v", res)
		}
		if _, err := st.DB().ExecContext(ctx, "UPDATE revisions SET message = 'x' WHERE id = '"+h.alone.ID+"'"); err == nil {
			t.Error("the append-only trigger let a revision change")
		}
		if r, err := ops.Check(ctx, st); err != nil || !r.OK() {
			t.Errorf("check: %+v %v", r, err)
		}
	})
}

func digestOf(t *testing.T, st storetest.TestStore) map[string]string {
	t.Helper()
	d, err := ops.Digest(ctx, st.DB())
	must(t, err)
	return d
}

func TestSweepWalksInBatches(t *testing.T) {
	st := storetest.OpenSQLite(t)
	alice := storetest.User(t, st, "alice")
	var projects []history
	for range Batch + 3 {
		projects = append(projects, makeHistory(t, st, alice))
	}
	s := &Sweeper{Store: st, Policy: DefaultPolicy()}
	first, err := s.Step(ctx, now)
	must(t, err)
	second, err := s.Step(ctx, now)
	must(t, err)
	if len(first.Pruned) != Batch || len(second.Pruned) != 3 || s.after != "" {
		t.Fatalf("steps pruned %d and %d projects", len(first.Pruned), len(second.Pruned))
	}
	third, err := s.Step(ctx, now)
	must(t, err)
	if len(third.Pruned) != 0 {
		t.Errorf("the wrapped step pruned again: %+v", third)
	}
}

func TestPurge(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		alice := storetest.User(t, st, "alice")
		old, recent, kept := makeHistory(t, st, alice), makeHistory(t, st, alice), makeHistory(t, st, alice)
		must(t, st.DeleteProject(ctx, old.project.ID, now.Add(-31*Day)))
		must(t, st.DeleteProject(ctx, recent.project.ID, now.Add(-29*Day)))
		s := &Sweeper{Store: st, Policy: DefaultPolicy()}
		before := digestOf(t, st)
		res, err := s.All(ctx, now)
		must(t, err)
		if len(res.Purged) != 1 || res.Purged[0] != old.project.ID {
			t.Fatalf("purged %v", res.Purged)
		}
		for table, where := range map[string]string{
			"projects": "id", "configurations": "project_id", "revisions": "project_id", "document_blobs": "project_id",
		} {
			for _, h := range []history{old, recent, kept} {
				var n int
				q := fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE %s = '%s'", table, where, h.project.ID)
				must(t, st.DB().QueryRowContext(ctx, q).Scan(&n))
				if (n == 0) != (h.project.ID == old.project.ID) {
					t.Errorf("%s has %d rows of project %s", table, n, h.project.ID)
				}
			}
		}
		if before["audit_events"] == digestOf(t, st)["audit_events"] {
			t.Error("no audit event")
		}
		if err := st.Tx(ctx, func(q store.Queries) error { return q.PurgeProject(ctx, recent.project.ID, now.Add(-30*Day)) }); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("purged a project deleted too recently: %v", err)
		}
		if r, err := ops.Check(ctx, st); err != nil || !r.OK() {
			t.Errorf("check: %+v %v", r, err)
		}
	})
}
