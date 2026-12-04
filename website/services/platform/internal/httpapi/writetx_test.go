package httpapi

import (
	"net/http"
	"testing"
)

// TestAccessIsCheckedInTheWrite removes a membership between the route's
// authorization and the write's transaction (the beforeWriteTx hook): the
// write must see the removal and refuse, since it checks again inside.
func TestAccessIsCheckedInTheWrite(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob := h.signUp("alice"), h.signUp("bob")
		var site siteDetailView
		alice.do("POST", api+"/sites", map[string]any{"name": "shared"}).decode(t, &site)
		r := alice.do("POST", api+"/projects", map[string]any{"name": "P", "siteId": site.ID, "document": corpusDocument(t, "valid/empty.json")})
		expect(t, r, http.StatusCreated, "")
		var created createdProjectView
		r.decode(t, &created)
		bobsOwn, _ := bob.createProject("Bob's", corpusDocument(t, "valid/empty.json"))

		// Each case makes bob an editor, then removes him just before the write.
		cases := []struct {
			name, method, path string
			body               any
			header             []string
		}{
			{"push", "POST", "/projects/" + created.Project.ID + "/configurations/main/revisions",
				map[string]any{"document": corpusDocument(t, "valid/rich.json"), "kind": "autosave"}, []string{"If-Match", etag(created.Revision.ID)}},
			{"restore", "POST", "/projects/" + created.Project.ID + "/configurations/main/restore",
				map[string]any{"revisionId": created.Revision.ID}, []string{"If-Match", etag(created.Revision.ID)}},
			{"rename project", "PATCH", "/projects/" + created.Project.ID, map[string]any{"name": "Mine now"}, nil},
			{"new configuration", "POST", "/projects/" + created.Project.ID + "/configurations",
				map[string]any{"name": "sneaky", "fromRevision": created.Revision.ID}, nil},
			{"create in the site", "POST", "/projects", map[string]any{"name": "In", "siteId": site.ID, "document": corpusDocument(t, "valid/empty.json")}, nil},
			{"move into the site", "PATCH", "/projects/" + bobsOwn, map[string]any{"siteId": site.ID}, nil},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				expect(t, alice.do("PUT", api+"/sites/shared/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
				h.srv.beforeWriteTx = func(*http.Request) {
					if err := h.store.DeleteSiteMember(ctxT, site.ID, bob.user.ID); err != nil {
						t.Error(err)
					}
				}
				defer func() { h.srv.beforeWriteTx = nil }()
				expect(t, bob.do(tc.method, api+tc.path, tc.body, tc.header...), http.StatusNotFound, "not-found")
			})
		}
		// Nothing bob tried landed.
		var p projectView
		alice.do("GET", api+"/projects/"+created.Project.ID, nil).decode(t, &p)
		if p.Name != "P" {
			t.Errorf("project %+v", p)
		}
		var revs list[revisionView]
		alice.do("GET", api+"/projects/"+created.Project.ID+"/revisions", nil).decode(t, &revs)
		if len(revs.Items) != 1 {
			t.Errorf("%d revisions", len(revs.Items))
		}
		var mine projectView
		bob.do("GET", api+"/projects/"+bobsOwn, nil).decode(t, &mine)
		if mine.SiteID != nil {
			t.Errorf("bob's project moved into the site: %+v", mine)
		}

		// An owner demoted to editor in between cannot delete the site.
		expect(t, alice.do("PUT", api+"/sites/shared/members/bob", map[string]any{"role": "owner"}), http.StatusOK, "")
		h.srv.beforeWriteTx = func(*http.Request) {
			if err := h.store.PutSiteMember(ctxT, site.ID, bob.user.ID, "editor"); err != nil {
				t.Error(err)
			}
		}
		expect(t, bob.do("DELETE", api+"/sites/shared", nil), http.StatusForbidden, "forbidden")
		h.srv.beforeWriteTx = nil
	})
}
