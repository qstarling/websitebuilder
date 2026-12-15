package httpapi

import (
	"net/http"
	"slices"
	"sync"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

func (c *client) trash() []deletedProjectView {
	c.h.t.Helper()
	r := c.do("GET", api+"/projects/deleted", nil)
	expect(c.h.t, r, http.StatusOK, "")
	var out list[deletedProjectView]
	r.decode(c.h.t, &out)
	return out.Items
}

func (c *client) restore(id string) response {
	c.h.t.Helper()
	return c.do("POST", api+"/projects/"+id+"/restore", map[string]any{})
}

// restored restores a project and returns it.
func (c *client) restored(id string) projectView {
	c.h.t.Helper()
	r := c.restore(id)
	expect(c.h.t, r, http.StatusOK, "")
	var p projectView
	r.decode(c.h.t, &p)
	return p
}

// sharedProject makes a project of c's in the site and returns its ID and first revision.
func (c *client) sharedProject(siteID string) (string, string) {
	c.h.t.Helper()
	r := c.do("POST", api+"/projects", map[string]any{"name": "Shared", "siteId": siteID, "document": corpusDocument(c.h.t, "valid/empty.json")})
	expect(c.h.t, r, http.StatusCreated, "")
	var out createdProjectView
	r.decode(c.h.t, &out)
	return out.Project.ID, out.Revision.ID
}

func (c *client) deleteProject(id string) {
	c.h.t.Helper()
	expect(c.h.t, c.do("DELETE", api+"/projects/"+id, nil), http.StatusNoContent, "")
}

func TestTrashAndRestore(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		h := newHarness(t, open(t), func(c *Config) {
			c.Retention = retention.DefaultPolicy()
			c.Limits.MaxProjects = 2
		})
		alice, bob := h.signUp("alice"), h.signUp("bob")
		siteID := alice.site("team")
		expect(t, alice.do("PUT", api+"/sites/team/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
		id, head := alice.sharedProject(siteID)
		expect(t, alice.push(id, "main", head, corpusDocument(t, "valid/rich.json")), http.StatusCreated, "")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "draft", "fromRevision": head}),
			http.StatusCreated, "")
		alice.deleteProject(id)
		deletedAt := h.clock.now()

		trash := alice.trash()
		if len(trash) != 1 || trash[0].ID != id || trash[0].Name != "Shared" || *trash[0].SiteID != siteID ||
			!trash[0].DeletedAt.Equal(deletedAt) || !trash[0].PurgeAt.Equal(deletedAt.Add(30*retention.Day)) || trash[0].BytesUsed == 0 {
			t.Fatalf("trash %+v", trash)
		}
		// Only its owner sees or restores it: not the site's editor.
		if got := bob.trash(); len(got) != 0 {
			t.Errorf("bob's trash %+v", got)
		}
		expect(t, bob.restore(id), http.StatusNotFound, "not-found")

		// A project in the trash does not count, so the limit can fill meanwhile.
		alice.createProject("A", corpusDocument(t, "valid/empty.json"))
		other, _ := alice.createProject("B", corpusDocument(t, "valid/empty.json"))
		expect(t, alice.restore(id), http.StatusForbidden, "quota-exceeded")
		alice.deleteProject(other)

		p := alice.restored(id)
		if p.SiteID == nil || *p.SiteID != siteID || !p.Owner {
			t.Errorf("restored %+v", p)
		}
		expect(t, alice.restore(id), http.StatusNotFound, "not-found")
		if got := alice.trash(); len(got) != 1 || got[0].ID != other {
			t.Errorf("trash after restoring %+v", got)
		}
		var revs list[revisionView]
		bob.do("GET", api+"/projects/"+id+"/revisions", nil).decode(t, &revs)
		var cfgs list[configurationView]
		bob.do("GET", api+"/projects/"+id+"/configurations", nil).decode(t, &cfgs)
		if len(revs.Items) != 2 || len(cfgs.Items) != 2 {
			t.Errorf("revisions %+v configurations %+v", revs.Items, cfgs.Items)
		}
		if got := h.auditTargets("project-restore"); !slices.Equal(got, []string{id}) {
			t.Errorf("audited %v", got)
		}
	})
}

// TestRestoreOutsideTheSite restores projects whose site is gone, or whose
// owner has left it: they come back as the owner's own.
func TestRestoreOutsideTheSite(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob := h.signUp("alice"), h.signUp("bob")
		gone, _ := alice.sharedProject(alice.site("gone"))
		alice.deleteProject(gone)
		expect(t, alice.do("DELETE", api+"/sites/gone", nil), http.StatusNoContent, "")
		if p := alice.restored(gone); p.SiteID != nil {
			t.Errorf("restored into %v", *p.SiteID)
		}

		left, _ := alice.sharedProject(alice.site("left"))
		alice.deleteProject(left)
		expect(t, alice.do("PUT", api+"/sites/left/members/bob", map[string]any{"role": "owner"}), http.StatusOK, "")
		expect(t, bob.do("DELETE", api+"/sites/left/members/alice", nil), http.StatusNoContent, "")
		if p := alice.restored(left); p.SiteID != nil {
			t.Errorf("restored into %v", *p.SiteID)
		}
		expect(t, bob.do("GET", api+"/projects/"+left, nil), http.StatusNotFound, "not-found")
	})
}

func TestTrashRetention(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		policy := retention.DefaultPolicy()
		h := newHarness(t, open(t), func(c *Config) { c.Retention = policy })
		alice := h.signUp("alice")
		id, _ := alice.createProject("P", corpusDocument(t, "valid/empty.json"))
		later := func() {
			t.Helper()
			h.clock.advance(31 * retention.Day)
			expect(t, alice.login(), http.StatusOK, "")
		}

		// Past its purge time but not yet purged, it can still be restored.
		alice.deleteProject(id)
		later()
		alice.restored(id)

		alice.deleteProject(id)
		later()
		if _, err := (&retention.Sweeper{Store: h.store, Policy: policy}).All(ctxT, h.clock.now()); err != nil {
			t.Fatal(err)
		}
		expect(t, alice.restore(id), http.StatusNotFound, "not-found")
		if got := alice.trash(); len(got) != 0 {
			t.Errorf("trash %+v", got)
		}
	})
}

// With retention off nothing is purged, so nothing has a purge time.
func TestTrashKeptForever(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Retention = retention.Policy{Off: true, PurgeDeletedAfter: 30 * retention.Day} })
	alice := h.signUp("alice")
	id, _ := alice.createProject("P", corpusDocument(t, "valid/empty.json"))
	alice.deleteProject(id)
	if got := alice.trash(); len(got) != 1 || got[0].PurgeAt != nil {
		t.Errorf("trash %+v", got)
	}
}

// TestConcurrentCreatesAndRestores: creates and restores racing for the last
// free place under the project limit leave the owner at the limit, not over it.
func TestConcurrentCreatesAndRestores(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		h := newHarness(t, open(t), func(c *Config) { c.Limits.MaxProjects = 1 })
		alice := h.signUp("alice")
		doc := corpusDocument(t, "valid/empty.json")
		var trashed []string
		for range 8 {
			id, _ := alice.createProject("Old", doc)
			alice.deleteProject(id)
			trashed = append(trashed, id)
		}
		start := make(chan struct{})
		results := make([]response, 2*len(trashed))
		var wg sync.WaitGroup
		for i, id := range trashed {
			wg.Go(func() {
				<-start
				results[2*i] = alice.do("POST", api+"/projects", map[string]any{"name": "New", "document": doc})
			})
			wg.Go(func() {
				<-start
				results[2*i+1] = alice.restore(id)
			})
		}
		close(start)
		wg.Wait()
		won := 0
		for _, r := range results {
			switch {
			case r.status == http.StatusOK || r.status == http.StatusCreated:
				won++
			case r.code() != "quota-exceeded":
				t.Errorf("got %d %s", r.status, r.body)
			}
		}
		n, err := h.store.CountOwnedProjects(ctxT, alice.user.ID)
		if won != 1 || err != nil || n != 1 {
			t.Errorf("%d won, %d owned (%v)", won, n, err)
		}
	})
}
