package httpapi

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

// pushAs pushes doc to a project's main configuration from base, as pb push does.
func (c *client) pushAs(project, base, kind string, doc json.RawMessage, extra ...string) response {
	c.h.t.Helper()
	c.h.clock.advance(time.Second)
	return c.do("POST", api+"/projects/"+project+"/configurations/main/revisions",
		map[string]any{"document": doc, "kind": kind, "message": "pb push: 1 changed"}, append([]string{"If-Match", etag(base)}, extra...)...)
}

// A projects:write token pushes revisions of kind import, which are audited;
// everything else about a push holds as it does for a session.
func TestTokenPush(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		h := newHarness(t, open(t), func(c *Config) { c.Limits.PushesPerProject = config.Rate{N: 6, Per: time.Hour} })
		alice, bob := h.signUp("alice"), h.signUp("bob")
		siteID := alice.site("blog")
		expect(t, alice.do("PUT", api+"/sites/blog/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
		project, first := alice.sharedProject(siteID)
		loose, looseFirst := alice.createProject("loose", corpusDocument(t, "valid/empty.json"))
		rich := corpusDocument(t, "valid/rich.json")

		mint := func(c *client, scopes ...string) *client {
			secret, _ := c.token(map[string]any{"name": "pb", "sites": []string{"blog"}, "scopes": scopes})
			return h.bearer(secret)
		}
		write, read, bobWrite := mint(alice, "projects:write"), mint(alice, "projects:read"), mint(bob, "projects:write")
		alice.site("docs")
		docsSecret, _ := alice.token(map[string]any{"name": "docs", "sites": []string{"docs"}, "scopes": []string{"projects:write"}})
		revoked, revokedView := alice.token(map[string]any{"name": "old", "sites": []string{"blog"}, "scopes": []string{"projects:write"}})
		expect(t, alice.do("DELETE", api+"/account/tokens/"+revokedView.ID, nil), http.StatusNoContent, "")

		// Only kind import, and never without If-Match.
		expect(t, write.pushAs(project, first, "checkpoint", rich), http.StatusBadRequest, "bad-request")
		expect(t, write.do("POST", api+"/projects/"+project+"/configurations/main/revisions",
			map[string]any{"document": rich, "kind": "import"}), http.StatusPreconditionRequired, "if-match-required")

		r := write.pushAs(project, first, "import", rich, "Idempotency-Key", "push-1")
		expect(t, r, http.StatusCreated, "")
		rev := revisionOf(t, r)
		if rev.Kind != "import" || rev.AuthorID != alice.user.ID || rev.ParentID != first || r.header.Get("ETag") != etag(rev.ID) {
			t.Fatalf("revision %+v", rev)
		}
		// A retry after a lost answer gets the same revision.
		r = write.pushAs(project, first, "import", rich, "Idempotency-Key", "push-1")
		expect(t, r, http.StatusCreated, "")
		if again := revisionOf(t, r); again.ID != rev.ID {
			t.Fatalf("replay made %s, not %s", again.ID, rev.ID)
		}

		// Bob pushes from the editor: the token's next push names him.
		r = bob.pushAs(project, rev.ID, "autosave", corpusDocument(t, "valid/empty.json"))
		expect(t, r, http.StatusCreated, "")
		bobs := revisionOf(t, r)
		r = write.pushAs(project, rev.ID, "import", rich)
		expect(t, r, http.StatusPreconditionFailed, "head-moved")
		var moved struct{ Error apiError }
		r.decode(t, &moved)
		if moved.Error.Head == nil || moved.Error.Head.ID != bobs.ID || moved.Error.Head.Author != "bob" {
			t.Fatalf("head-moved %s", r.body)
		}

		// Only the token's push is audited.
		if got := h.auditTargets("revision-push-token"); !slices.Equal(got, []string{rev.ID}) {
			t.Errorf("audit targets %v", got)
		}
		if strings.Count(h.logs.String(), `"kind":"revision-push-token"`) != 1 {
			t.Error("the token push is not in the audit log")
		}

		// Refusals: the authz ones never reach the push bucket.
		expect(t, read.pushAs(project, first, "import", rich), http.StatusForbidden, "insufficient-scope")
		expect(t, h.bearer(docsSecret).pushAs(project, first, "import", rich), http.StatusNotFound, "not-found")
		expect(t, write.pushAs(loose, looseFirst, "import", rich), http.StatusNotFound, "not-found")
		expect(t, h.bearer(revoked).pushAs(project, first, "import", rich), http.StatusUnauthorized, "invalid-token")
		expect(t, alice.do("DELETE", api+"/sites/blog/members/bob", nil), http.StatusNoContent, "")
		expect(t, bobWrite.pushAs(project, first, "import", rich), http.StatusNotFound, "not-found")

		// Six pushes spent the project's bucket: the seventh waits.
		expect(t, write.pushAs(project, first, "import", rich), http.StatusTooManyRequests, "rate-limited")
		scanLogs(t, h)
	})
}
