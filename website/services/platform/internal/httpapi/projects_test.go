package httpapi

import (
	"bytes"
	"encoding/json"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

// corpusDocument reads a document from the shared parity corpus, compacted
// as json.Marshal sends it inside a request's envelope.
func corpusDocument(t testing.TB, name string) json.RawMessage {
	t.Helper()
	data, err := os.ReadFile("../../../../testdata/documents/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := json.Compact(&out, data); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// createProject makes a project as c and returns its ID and first revision.
func (c *client) createProject(name string, doc json.RawMessage, extra ...string) (string, string) {
	c.h.t.Helper()
	return c.postProject(map[string]any{"name": name, "document": doc}, extra...)
}

// sharedProject makes a project of c's in the site and returns its ID and first revision.
func (c *client) sharedProject(siteID string) (string, string) {
	c.h.t.Helper()
	return c.postProject(map[string]any{"name": "Shared", "siteId": siteID, "document": corpusDocument(c.h.t, "valid/empty.json")})
}

func (c *client) postProject(body map[string]any, extra ...string) (string, string) {
	c.h.t.Helper()
	r := c.do("POST", api+"/projects", body, extra...)
	expect(c.h.t, r, http.StatusCreated, "")
	var out createdProjectView
	r.decode(c.h.t, &out)
	return out.Project.ID, out.Revision.ID
}

func (c *client) push(project, cfg, base string, doc json.RawMessage, extra ...string) response {
	c.h.t.Helper()
	c.h.clock.advance(time.Second) // so revisions sort by time, as they would
	return c.do("POST", api+"/projects/"+project+"/configurations/"+cfg+"/revisions",
		map[string]any{"document": doc, "kind": "autosave"}, append([]string{"If-Match", etag(base)}, extra...)...)
}

func revisionOf(t testing.TB, r response) revisionView {
	t.Helper()
	var out struct{ Revision revisionView }
	r.decode(t, &out)
	return out.Revision
}

func TestProjectLifecycle(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		empty := corpusDocument(t, "valid/empty.json")
		rich := corpusDocument(t, "valid/rich.json")
		id, first := alice.createProject("Portfolio", empty)

		// The document comes back byte for byte, with its revision as ETag.
		r := alice.do("GET", api+"/projects/"+id+"/configurations/main/document", nil)
		expect(t, r, http.StatusOK, "")
		if string(r.body) != string(empty) || r.header.Get("ETag") != etag(first) {
			t.Fatalf("document %q etag %q", r.body, r.header.Get("ETag"))
		}
		expect(t, alice.do("GET", api+"/projects/"+id+"/configurations/main/document", nil, "If-None-Match", etag(first)),
			http.StatusNotModified, "")

		// Pushes need If-Match, and move the head.
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations/main/revisions",
			map[string]any{"document": rich, "kind": "autosave"}), http.StatusPreconditionRequired, "if-match-required")
		r = alice.push(id, "main", first, rich)
		expect(t, r, http.StatusCreated, "")
		second := revisionOf(t, r)
		if second.ParentID != first || r.header.Get("ETag") != etag(second.ID) || second.Kind != "autosave" {
			t.Errorf("revision %+v", second)
		}
		// A push from the old head is refused, naming the new one.
		r = alice.push(id, "main", first, empty)
		expect(t, r, http.StatusPreconditionFailed, "head-moved")
		var moved struct{ Error apiError }
		r.decode(t, &moved)
		if moved.Error.Head == nil || moved.Error.Head.ID != second.ID || moved.Error.Head.Author != "alice" {
			t.Errorf("head-moved %s", r.body)
		}

		// Another configuration, from the first revision.
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "draft", "fromRevision": first}),
			http.StatusCreated, "")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "draft", "fromRevision": first}),
			http.StatusConflict, "name-taken")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "Bad Name", "fromRevision": first}),
			http.StatusBadRequest, "bad-request")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "x", "fromRevision": "rev_nope"}),
			http.StatusNotFound, "not-found")
		r = alice.do("GET", api+"/projects/"+id+"/configurations/draft/document", nil)
		if string(r.body) != string(empty) {
			t.Error("draft does not start at the first revision")
		}
		expect(t, alice.do("PATCH", api+"/projects/"+id+"/configurations/draft", map[string]any{"name": "staging"}), http.StatusOK, "")
		expect(t, alice.do("PATCH", api+"/projects/"+id+"/configurations/main", map[string]any{"name": "other"}), http.StatusConflict, "cannot-rename-main")
		expect(t, alice.do("DELETE", api+"/projects/"+id+"/configurations/main", nil), http.StatusConflict, "cannot-delete-main")

		// Restore: a new revision with the old document, on top of the head.
		h.clock.advance(time.Second)
		r = alice.do("POST", api+"/projects/"+id+"/configurations/main/restore", map[string]any{"revisionId": first},
			"If-Match", etag(second.ID))
		expect(t, r, http.StatusCreated, "")
		restored := revisionOf(t, r)
		if restored.Kind != "restore" || restored.RestoredFrom != first || restored.ParentID != second.ID || restored.SHA256 == second.SHA256 {
			t.Errorf("restore %+v", restored)
		}
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations/main/restore", map[string]any{"revisionId": first}),
			http.StatusPreconditionRequired, "if-match-required")
		r = alice.do("GET", api+"/projects/"+id+"/configurations/main/document", nil)
		if string(r.body) != string(empty) {
			t.Error("restore did not bring back the first document")
		}

		// History: newest first, paged, filterable by configuration.
		var revs list[revisionView]
		r = alice.do("GET", api+"/projects/"+id+"/revisions?limit=2", nil)
		r.decode(t, &revs)
		if len(revs.Items) != 2 || revs.Items[0].ID != restored.ID || revs.NextCursor == "" {
			t.Fatalf("page 1 %s", r.body)
		}
		next := revs.NextCursor
		revs = list[revisionView]{}
		alice.do("GET", api+"/projects/"+id+"/revisions?limit=2&cursor="+next, nil).decode(t, &revs)
		if len(revs.Items) != 1 || revs.Items[0].ID != first || revs.NextCursor != "" {
			t.Errorf("page 2 %+v", revs)
		}
		revs = list[revisionView]{}
		alice.do("GET", api+"/projects/"+id+"/revisions?configuration=staging", nil).decode(t, &revs)
		if len(revs.Items) != 0 {
			t.Errorf("staging has %d revisions of its own", len(revs.Items))
		}
		expect(t, alice.do("GET", api+"/projects/"+id+"/revisions?cursor=garbage", nil), http.StatusBadRequest, "bad-request")
		expect(t, alice.do("GET", api+"/projects/"+id+"/revisions?limit=201", nil), http.StatusBadRequest, "bad-request")
		expect(t, alice.do("GET", api+"/projects/"+id+"/revisions/"+second.ID, nil), http.StatusOK, "")
		r = alice.do("GET", api+"/projects/"+id+"/revisions/"+second.ID+"/document", nil)
		if string(r.body) != string(rich) {
			t.Error("a revision's document is not what was pushed")
		}

		// The list shows each project's configuration heads.
		var projects list[projectSummaryView]
		alice.do("GET", api+"/projects", nil).decode(t, &projects)
		if len(projects.Items) != 1 || len(projects.Items[0].Configurations) != 2 || projects.Items[0].Configurations[0].RevisionID != restored.ID {
			t.Errorf("projects %+v", projects)
		}

		expect(t, alice.do("PATCH", api+"/projects/"+id, map[string]any{"name": "Renamed"}), http.StatusOK, "")
		expect(t, alice.do("DELETE", api+"/projects/"+id+"/configurations/staging", nil), http.StatusNoContent, "")
		expect(t, alice.do("DELETE", api+"/projects/"+id, nil), http.StatusNoContent, "")
		expect(t, alice.do("GET", api+"/projects/"+id, nil), http.StatusNotFound, "not-found")
	})
}

func TestDocumentRefusals(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		id, first := alice.createProject("P", corpusDocument(t, "valid/empty.json"))
		r := alice.push(id, "main", first, corpusDocument(t, "invalid/key-id-mismatch.json"))
		expect(t, r, http.StatusUnprocessableEntity, "invalid-document")
		var e struct{ Error apiError }
		r.decode(t, &e)
		if len(e.Error.Issues) != 5 {
			t.Errorf("issues %+v", e.Error.Issues)
		}
		expect(t, alice.push(id, "main", first, corpusDocument(t, "invalid/schema-version-8.json")),
			http.StatusUnprocessableEntity, "unsupported-schema-version")
		// At most 50 issues.
		many := map[string]any{"schemaVersion": 13, "tokens": map[string]any{}, "pages": map[string]any{}, "animations": map[string]any{}}
		nodes := map[string]any{}
		for i := range 80 {
			nodes[strings.Repeat("n", i+1)] = map[string]any{"id": "x"}
		}
		many["nodes"] = nodes
		doc, _ := json.Marshal(many)
		r = alice.push(id, "main", first, doc)
		expect(t, r, http.StatusUnprocessableEntity, "invalid-document")
		r.decode(t, &e)
		if len(e.Error.Issues) != maxIssues {
			t.Errorf("%d issues", len(e.Error.Issues))
		}

		big := []byte(`{"schemaVersion":13,"pad":"` + strings.Repeat("x", 2<<20) + `"}`)
		expect(t, alice.push(id, "main", first, big), http.StatusRequestEntityTooLarge, "document-too-large")
		expect(t, alice.push(id, "main", first, corpusDocument(t, "valid/empty.json"), "Content-Type", "text/plain"),
			http.StatusUnsupportedMediaType, "unsupported-media-type")
		deep := []byte(strings.Repeat("[", 70) + strings.Repeat("]", 70))
		expect(t, alice.push(id, "main", first, deep), http.StatusBadRequest, "bad-request")
		raw := []byte(`{"document":{"schemaVersion":13,"x":"` + "\xff" + `"},"kind":"autosave"}`)
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations/main/revisions", raw, "If-Match", etag(first)),
			http.StatusBadRequest, "bad-request")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations/main/revisions",
			map[string]any{"document": json.RawMessage(`{}`), "kind": "restore"}, "If-Match", etag(first)), http.StatusBadRequest, "bad-request")
		expect(t, alice.push(id, "nope", first, corpusDocument(t, "valid/empty.json")), http.StatusNotFound, "not-found")
	})
}

func TestIdempotency(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		empty := corpusDocument(t, "valid/empty.json")
		rich := corpusDocument(t, "valid/rich.json")
		id1, rev1 := alice.createProject("P", empty, "Idempotency-Key", "create-1")
		id2, rev2 := alice.createProject("P", empty, "Idempotency-Key", "create-1")
		if id1 != id2 || rev1 != rev2 {
			t.Fatal("a retried creation made a second project")
		}
		expect(t, alice.do("POST", api+"/projects", map[string]any{"name": "P", "document": rich}, "Idempotency-Key", "create-1"),
			http.StatusConflict, "idempotency-key-reused")
		expect(t, alice.do("POST", api+"/projects", map[string]any{"name": "P", "document": rich}, "Idempotency-Key", "bad key"),
			http.StatusBadRequest, "bad-request")

		r1 := alice.push(id1, "main", rev1, rich, "Idempotency-Key", "push-1")
		expect(t, r1, http.StatusCreated, "")
		// The retry carries the old If-Match: it still gets the same 201.
		r2 := alice.push(id1, "main", rev1, rich, "Idempotency-Key", "push-1")
		expect(t, r2, http.StatusCreated, "")
		if revisionOf(t, r1).ID != revisionOf(t, r2).ID {
			t.Error("a retried push made a second revision")
		}
		expect(t, alice.push(id1, "main", revisionOf(t, r1).ID, empty, "Idempotency-Key", "push-1"),
			http.StatusConflict, "idempotency-key-reused")
	})
}

// TestConcurrentPushes: two pushes from the same head, exactly one wins.
func TestConcurrentPushes(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		id, first := alice.createProject("P", corpusDocument(t, "valid/empty.json"))
		docs := []json.RawMessage{corpusDocument(t, "valid/rich.json"), corpusDocument(t, "valid/content-left-out.json")}
		statuses := make([]int, 2)
		var wg sync.WaitGroup
		for i := range 2 {
			wg.Go(func() { statuses[i] = alice.push(id, "main", first, docs[i]).status })
		}
		wg.Wait()
		if !(statuses[0] == 201 && statuses[1] == 412 || statuses[0] == 412 && statuses[1] == 201) {
			t.Errorf("statuses %v", statuses)
		}
	})
}

func TestQuotasAndPushLimit(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		h := newHarness(t, open(t), func(c *Config) {
			c.Limits.MaxProjects, c.Limits.MaxConfigs, c.Limits.MaxSites = 2, 2, 1
			c.Limits.QuotaBytes = 4000
			c.Limits.PushesPerProject = config.Rate{N: 3, Per: 3600e9}
		})
		alice := h.signUp("alice")
		empty := corpusDocument(t, "valid/empty.json")
		id, first := alice.createProject("A", empty)
		alice.createProject("B", empty)
		expect(t, alice.do("POST", api+"/projects", map[string]any{"name": "C", "document": empty}), http.StatusForbidden, "quota-exceeded")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "two", "fromRevision": first}), http.StatusCreated, "")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "three", "fromRevision": first}),
			http.StatusForbidden, "quota-exceeded")
		expect(t, alice.do("POST", api+"/sites", map[string]any{"name": "one"}), http.StatusCreated, "")
		expect(t, alice.do("POST", api+"/sites", map[string]any{"name": "two"}), http.StatusForbidden, "quota-exceeded")

		// rich.json is about 4 kB: over the 4000-byte storage quota with the two empty documents.
		expect(t, alice.push(id, "main", first, corpusDocument(t, "valid/rich.json")), http.StatusForbidden, "quota-exceeded")
		// The same document again costs nothing.
		r := alice.push(id, "main", first, empty)
		expect(t, r, http.StatusCreated, "")
		head := revisionOf(t, r).ID
		r = alice.push(id, "main", head, empty)
		expect(t, r, http.StatusCreated, "")
		// Three pushes an hour per project here; the failed one counted too.
		r = alice.push(id, "main", revisionOf(t, r).ID, empty)
		expect(t, r, http.StatusTooManyRequests, "rate-limited")
		if r.header.Get("Retry-After") == "" {
			t.Error("no Retry-After")
		}
	})
}

// TestSiteMemberLimit checks that adding members is limited per owner,
// names that exist or not, so usernames cannot be probed quickly.
func TestSiteMemberLimit(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Limits.SiteMembersPerUser = config.Rate{N: 2, Per: time.Hour} })
	alice := h.signUp("alice")
	h.signUp("bob")
	alice.site("blog")
	put := func(username string) response {
		return alice.do("PUT", api+"/sites/blog/members/"+username, map[string]any{"role": "editor"})
	}
	expect(t, put("nobody"), http.StatusNotFound, "unknown-user")
	expect(t, put("bob"), http.StatusOK, "")
	r := put("bob")
	expect(t, r, http.StatusTooManyRequests, "rate-limited")
	if r.header.Get("Retry-After") == "" {
		t.Error("no Retry-After")
	}
}

func TestSitesAndSharing(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob, carol := h.signUp("alice"), h.signUp("bob"), h.signUp("carol")
		expect(t, alice.do("POST", api+"/sites", map[string]any{"name": "team-blog"}), http.StatusCreated, "")
		expect(t, bob.do("POST", api+"/sites", map[string]any{"name": "team-blog"}), http.StatusConflict, "name-taken")
		for _, bad := range []string{"Team", "-x", "x-", "a--b", strings.Repeat("a", 50), ""} {
			expect(t, alice.do("POST", api+"/sites", map[string]any{"name": bad}), http.StatusBadRequest, "bad-request")
		}
		var site siteDetailView
		alice.do("GET", api+"/sites/team-blog", nil).decode(t, &site)
		expect(t, bob.do("GET", api+"/sites/team-blog", nil), http.StatusNotFound, "not-found")
		expect(t, alice.do("PUT", api+"/sites/team-blog/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
		// A name with no account is told apart from a site the caller cannot see.
		expect(t, alice.do("PUT", api+"/sites/team-blog/members/nobody", map[string]any{"role": "editor"}), http.StatusNotFound, "unknown-user")
		expect(t, alice.do("PUT", api+"/sites/no-such-site/members/bob", map[string]any{"role": "editor"}), http.StatusNotFound, "not-found")
		expect(t, carol.do("PUT", api+"/sites/team-blog/members/nobody", map[string]any{"role": "editor"}), http.StatusNotFound, "not-found")
		expect(t, alice.do("PUT", api+"/sites/team-blog/members/bob", map[string]any{"role": "admin"}), http.StatusBadRequest, "bad-request")
		expect(t, bob.do("GET", api+"/sites/team-blog", nil), http.StatusOK, "")
		expect(t, bob.do("PUT", api+"/sites/team-blog/members/carol", map[string]any{"role": "editor"}), http.StatusForbidden, "forbidden")
		expect(t, alice.do("PUT", api+"/sites/team-blog/members/alice", map[string]any{"role": "editor"}), http.StatusConflict, "last-owner")
		expect(t, alice.do("DELETE", api+"/sites/team-blog/members/alice", nil), http.StatusConflict, "last-owner")

		// A project in the site: bob can work on it, carol cannot see it.
		empty := corpusDocument(t, "valid/empty.json")
		r := alice.do("POST", api+"/projects", map[string]any{"name": "Shared", "siteId": site.ID, "document": empty})
		expect(t, r, http.StatusCreated, "")
		var created createdProjectView
		r.decode(t, &created)
		id, first := created.Project.ID, created.Revision.ID
		expect(t, carol.do("POST", api+"/projects", map[string]any{"name": "Sneaky", "siteId": site.ID, "document": empty}),
			http.StatusNotFound, "not-found")
		expect(t, bob.push(id, "main", first, corpusDocument(t, "valid/rich.json")), http.StatusCreated, "")
		expect(t, carol.push(id, "main", first, empty), http.StatusNotFound, "not-found")
		expect(t, carol.do("GET", api+"/projects/"+id, nil), http.StatusNotFound, "not-found")
		// An editor may rename but not move or delete it.
		expect(t, bob.do("PATCH", api+"/projects/"+id, map[string]any{"name": "Shared 2"}), http.StatusOK, "")
		expect(t, bob.do("PATCH", api+"/projects/"+id, map[string]any{"siteId": nil}), http.StatusForbidden, "forbidden")
		expect(t, bob.do("DELETE", api+"/projects/"+id, nil), http.StatusForbidden, "forbidden")
		var bobs, alices list[projectSummaryView]
		bob.do("GET", api+"/projects", nil).decode(t, &bobs)
		if len(bobs.Items) != 1 || bobs.Items[0].Owner {
			t.Errorf("bob sees %+v", bobs.Items)
		}
		alice.do("GET", api+"/projects", nil).decode(t, &alices)
		if len(alices.Items) != 1 || !alices.Items[0].Owner {
			t.Errorf("alice sees %+v", alices.Items)
		}
		// Removed from the site, bob loses it.
		expect(t, alice.do("DELETE", api+"/sites/team-blog/members/bob", nil), http.StatusNoContent, "")
		expect(t, bob.do("GET", api+"/projects/"+id, nil), http.StatusNotFound, "not-found")
		// Added again, he leaves of his own accord; the last owner cannot.
		expect(t, alice.do("PUT", api+"/sites/team-blog/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
		expect(t, bob.do("GET", api+"/projects/"+id, nil), http.StatusOK, "")
		expect(t, bob.do("POST", api+"/sites/team-blog/leave", map[string]any{}), http.StatusNoContent, "")
		expect(t, bob.do("GET", api+"/projects/"+id, nil), http.StatusNotFound, "not-found")
		expect(t, bob.do("POST", api+"/sites/team-blog/leave", map[string]any{}), http.StatusNotFound, "not-found")
		expect(t, alice.do("POST", api+"/sites/team-blog/leave", map[string]any{}), http.StatusConflict, "last-owner")
		// Membership changes name the member, as <site ID>:<user ID>.
		bobInSite := site.ID + ":" + bob.user.ID
		for kind, want := range map[string][]string{
			"site-member-put": {bobInSite, bobInSite}, "site-member-delete": {bobInSite}, "site-member-leave": {bobInSite},
		} {
			if got := h.auditTargets(kind); !slices.Equal(got, want) {
				t.Errorf("%s audited %v, want %v", kind, got, want)
			}
		}
		// The owner takes it out of the site, then deletes the site.
		expect(t, alice.do("PATCH", api+"/projects/"+id, map[string]any{"siteId": nil}), http.StatusOK, "")
		expect(t, alice.do("PATCH", api+"/projects/"+id, map[string]any{"siteId": "site_aaaaaaaaaaaaaaaaaaaaaaaaaa"}), http.StatusNotFound, "not-found")
		var sites list[siteView]
		alice.do("GET", api+"/sites", nil).decode(t, &sites)
		if len(sites.Items) != 1 || sites.Items[0].Role != "owner" {
			t.Errorf("sites %+v", sites)
		}
		expect(t, alice.do("DELETE", api+"/sites/team-blog", nil), http.StatusNoContent, "")
		expect(t, alice.do("GET", api+"/sites/team-blog", nil), http.StatusNotFound, "not-found")
	})
}
