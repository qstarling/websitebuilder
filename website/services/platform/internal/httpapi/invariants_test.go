package httpapi

import (
	"encoding/json"
	"net/http"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// TestPushKeepsTheSite: a push touches only updated_at, so a project its
// owner took out of a site stays out, whoever pushes after.
func TestPushKeepsTheSite(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob := h.signUp("alice"), h.signUp("bob")
		var site siteDetailView
		alice.do("POST", api+"/sites", map[string]any{"name": "shared"}).decode(t, &site)
		expect(t, alice.do("PUT", api+"/sites/shared/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
		r := alice.do("POST", api+"/projects", map[string]any{"name": "P", "siteId": site.ID, "document": corpusDocument(t, "valid/empty.json")})
		expect(t, r, http.StatusCreated, "")
		var created createdProjectView
		r.decode(t, &created)
		id := created.Project.ID
		expect(t, alice.do("PATCH", api+"/projects/"+id, map[string]any{"siteId": nil}), http.StatusOK, "")
		expect(t, alice.push(id, "main", created.Revision.ID, corpusDocument(t, "valid/rich.json")), http.StatusCreated, "")
		var p projectView
		alice.do("GET", api+"/projects/"+id, nil).decode(t, &p)
		if p.SiteID != nil || p.Name != "P" {
			t.Errorf("project %+v", p)
		}
		expect(t, bob.do("GET", api+"/projects/"+id, nil), http.StatusNotFound, "not-found")
		// A rename and a move in one PATCH both apply.
		r = alice.do("PATCH", api+"/projects/"+id, map[string]any{"name": "Q", "siteId": site.ID})
		expect(t, r, http.StatusOK, "")
		r.decode(t, &p)
		if p.Name != "Q" || p.SiteID == nil || *p.SiteID != site.ID {
			t.Errorf("patched %+v", p)
		}
	})
}

// TestConcurrentPasskeyDeletes: two deletes of an account's two passkeys at
// once leave one, never none.
func TestConcurrentPasskeyDeletes(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		id, opts := alice.ceremony(api+"/account/passkeys/begin", map[string]any{})
		cred, err := h.anonymous().authn.Create(opts) // a second device
		if err != nil {
			t.Fatal(err)
		}
		expect(t, alice.do("POST", api+"/account/passkeys/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)}),
			http.StatusCreated, "")
		var keys list[passkeyView]
		alice.do("GET", api+"/account/passkeys", nil).decode(t, &keys)
		if len(keys.Items) != 2 {
			t.Fatalf("%d passkeys", len(keys.Items))
		}
		start := make(chan struct{})
		results := make([]response, 2)
		var wg sync.WaitGroup
		for i := range 2 {
			wg.Go(func() {
				<-start
				results[i] = alice.do("DELETE", api+"/account/passkeys/"+keys.Items[i].ID, nil)
			})
		}
		close(start)
		wg.Wait()
		deleted := 0
		for _, r := range results {
			switch {
			case r.status == http.StatusNoContent:
				deleted++
			case r.code() != "last-passkey":
				t.Errorf("got %d %s", r.status, r.body)
			}
		}
		n, err := h.store.CountCredentials(ctxT, alice.user.ID)
		if deleted != 1 || err != nil || n != 1 {
			t.Errorf("%d deleted, %d left (%v)", deleted, n, err)
		}
	})
}

// TestConcurrentOwnerDemotions: two owners demoting each other at once leave
// the site one owner.
func TestConcurrentOwnerDemotions(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob := h.signUp("alice"), h.signUp("bob")
		expect(t, alice.do("POST", api+"/sites", map[string]any{"name": "shared"}), http.StatusCreated, "")
		expect(t, alice.do("PUT", api+"/sites/shared/members/bob", map[string]any{"role": "owner"}), http.StatusOK, "")
		start := make(chan struct{})
		results := make([]response, 2)
		var wg sync.WaitGroup
		for i, pair := range [][2]any{{alice, "bob"}, {bob, "alice"}} {
			wg.Go(func() {
				<-start
				results[i] = pair[0].(*client).do("PUT", api+"/sites/shared/members/"+pair[1].(string), map[string]any{"role": "editor"})
			})
		}
		close(start)
		wg.Wait()
		var site siteDetailView
		for _, c := range []*client{alice, bob} {
			if r := c.do("GET", api+"/sites/shared", nil); r.status == http.StatusOK {
				r.decode(t, &site)
			}
		}
		owners := 0
		for _, m := range site.Members {
			if m.Role == "owner" {
				owners++
			}
		}
		if owners != 1 {
			t.Errorf("%d owners after %d %s / %d %s", owners, results[0].status, results[0].body, results[1].status, results[1].body)
		}
	})
}

// TestMembersWaitForAMark: a new site, a new member, or a deleted site changes
// whose assets the site's deploys keep, so it waits while a garbage collection mark holds
// asset references (store.HoldAssetRefs), as a push does.
func TestMembersWaitForAMark(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		h.signUp("bob")
		alice.site("blog")
		alice.site("old")
		for name, write := range map[string]func() response{
			"member": func() response {
				return alice.do("PUT", api+"/sites/blog/members/bob", map[string]any{"role": "editor"})
			},
			"site":   func() response { return alice.do("POST", api+"/sites", map[string]any{"name": "news"}) },
			"delete": func() response { return alice.do("DELETE", api+"/sites/old", nil) },
		} {
			held, release := make(chan struct{}), make(chan struct{})
			go h.store.HoldAssetRefs(ctxT, func(store.Queries) error {
				close(held)
				<-release
				return nil
			})
			<-held
			done := make(chan response, 1)
			go func() { done <- write() }()
			select {
			case r := <-done:
				t.Fatalf("%s: written during the hold: %d", name, r.status)
			case <-time.After(200 * time.Millisecond):
			}
			close(release)
			if r := <-done; r.status != http.StatusOK && r.status != http.StatusCreated && r.status != http.StatusNoContent {
				t.Errorf("%s: %d %s", name, r.status, r.body)
			}
		}
	})
}

// TestLostMarkRefusesReferenceWrites: while a garbage collection mark pb-api
// lost track of (started, with no outcome) may still be under way, on any
// node, a push, a new site or a site deletion is refused with a 503 until its
// deadline.
func TestLostMarkRefusesReferenceWrites(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		id, first := alice.createProject("A", corpusDocument(t, "valid/empty.json"))
		alice.site("old")
		if err := h.store.CreateAuditEvent(ctxT, store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: assetgc.AuditKind,
			Target: "dry-run false: started, mark lost", CreatedAt: h.clock.now()}); err != nil {
			t.Fatal(err)
		}
		r := alice.push(id, "main", first, corpusDocument(t, "valid/empty.json"))
		expect(t, r, http.StatusServiceUnavailable, "asset-gc-recovering")
		if after := r.header.Get("Retry-After"); after != strconv.Itoa(int((assetgc.MarkWindow - time.Second).Seconds())) {
			t.Errorf("Retry-After %q", after)
		}
		expect(t, alice.do("POST", api+"/sites", map[string]any{"name": "news"}), http.StatusServiceUnavailable, "asset-gc-recovering")
		deleted := alice.do("DELETE", api+"/sites/old", nil)
		expect(t, deleted, http.StatusServiceUnavailable, "asset-gc-recovering")
		if deleted.header.Get("Retry-After") == "" {
			t.Error("a refused site deletion has no Retry-After")
		}
		h.clock.advance(assetgc.MarkWindow)
		expect(t, alice.push(id, "main", first, corpusDocument(t, "valid/empty.json")), http.StatusCreated, "")
	})
}
