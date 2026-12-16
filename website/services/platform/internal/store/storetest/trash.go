package storetest

import (
	"slices"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

func testTrash(t *testing.T, s TestStore) {
	alice, bob := User(t, s, "alice"), User(t, s, "bob")
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: "team", CreatedBy: alice.ID, CreatedAt: base}
	must(t, s.CreateSite(ctx, site))

	live, _, _ := Project(t, s, alice, "", base)
	_, err := s.GetDeletedProject(ctx, live.ID)
	wantErr(t, err, store.ErrNotFound)
	wantErr(t, s.RestoreProject(ctx, live.ID, "", at(1)), store.ErrNotFound)

	// Three of alice's, two deleted at the same instant so the ID breaks the tie, and one of bob's.
	var trashed []store.Project
	for _, minute := range []int{10, 11, 11} {
		p, _, _ := Project(t, s, alice, site.ID, base)
		must(t, s.DeleteProject(ctx, p.ID, at(minute)))
		trashed = append(trashed, p)
	}
	bobs, _, _ := Project(t, s, bob, "", base)
	must(t, s.DeleteProject(ctx, bobs.ID, at(12)))

	// Latest deleted first, (deleted_at, id) descending, in pages of two.
	tied := []string{trashed[1].ID, trashed[2].ID}
	slices.Sort(tied)
	want := []string{tied[1], tied[0], trashed[0].ID}
	var got []string
	page := store.Page{Limit: 2}
	for {
		items, err := s.ListDeletedProjects(ctx, alice.ID, page)
		must(t, err)
		for _, p := range items {
			got = append(got, p.ID)
			if p.DeletedAt == nil || p.OwnerID != alice.ID {
				t.Errorf("listed %+v", p)
			}
		}
		if len(items) < page.Limit {
			break
		}
		last := items[len(items)-1]
		page.After = store.Cursor{CreatedAt: *last.DeletedAt, ID: last.ID}
	}
	if !slices.Equal(got, want) {
		t.Errorf("alice's trash\n got %v\nwant %v", got, want)
	}

	p := trashed[0]
	deleted, err := s.GetDeletedProject(ctx, p.ID)
	must(t, err)
	if deleted.SiteID != site.ID || !deleted.DeletedAt.Equal(at(10)) {
		t.Errorf("deleted %+v", deleted)
	}

	// Restoring clears deleted_at and sets the site; it happens once.
	must(t, s.RestoreProject(ctx, p.ID, "", at(20)))
	wantErr(t, s.RestoreProject(ctx, p.ID, site.ID, at(21)), store.ErrNotFound)
	back, err := s.GetProject(ctx, p.ID)
	must(t, err)
	if back.DeletedAt != nil || back.SiteID != "" || !back.UpdatedAt.Equal(at(20)) {
		t.Errorf("restored %+v", back)
	}
	_, err = s.GetDeletedProject(ctx, p.ID)
	wantErr(t, err, store.ErrNotFound)
	must(t, s.RestoreProject(ctx, trashed[1].ID, site.ID, at(20)))
	if back, _ := s.GetProject(ctx, trashed[1].ID); back.SiteID != site.ID {
		t.Errorf("restored into %q", back.SiteID)
	}

	// A purge that comes after a restore finds nothing to remove.
	wantErr(t, s.Tx(ctx, func(q store.Queries) error { return q.PurgeProject(ctx, p.ID, at(30)) }), store.ErrNotFound)
}
