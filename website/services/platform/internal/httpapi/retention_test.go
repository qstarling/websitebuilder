package httpapi

import (
	"crypto/sha256"
	"net/http"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/ops"
)

// TestPrunedRevision checks how a revision whose document retention removed
// is answered: listed as pruned, 410 for its document and for a restore, and
// pushed again, its document comes back.
func TestPrunedRevision(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		empty, rich := corpusDocument(t, "valid/empty.json"), corpusDocument(t, "valid/rich.json")
		id, first := alice.createProject("Portfolio", empty)
		r := alice.push(id, "main", first, rich)
		expect(t, r, http.StatusCreated, "")
		old := revisionOf(t, r)
		r = alice.push(id, "main", old.ID, corpusDocument(t, "valid/colors-edge-cases.json"))
		expect(t, r, http.StatusCreated, "")
		head := revisionOf(t, r).ID

		sum := sha256.Sum256(rich)
		if pruned, err := h.store.PruneBlob(ctxT, id, sum[:], h.clock.now()); err != nil || !pruned {
			t.Fatalf("prune: %v %v", pruned, err)
		}
		if err := h.store.AddProjectBytes(ctxT, id, -int64(len(rich))); err != nil {
			t.Fatal(err)
		}

		var revs list[revisionView]
		alice.do("GET", api+"/projects/"+id+"/revisions", nil).decode(t, &revs)
		for _, rev := range revs.Items {
			if rev.Pruned != (rev.ID == old.ID) {
				t.Errorf("revision %s pruned=%v", rev.ID, rev.Pruned)
			}
		}
		var one revisionView
		alice.do("GET", api+"/projects/"+id+"/revisions/"+old.ID, nil).decode(t, &one)
		if !one.Pruned {
			t.Error("the revision does not say pruned")
		}
		expect(t, alice.do("GET", api+"/projects/"+id+"/revisions/"+old.ID+"/document", nil), http.StatusGone, "revision-pruned")
		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations/main/restore", map[string]any{"revisionId": old.ID},
			"If-Match", etag(head)), http.StatusGone, "revision-pruned")

		expect(t, alice.do("POST", api+"/projects/"+id+"/configurations", map[string]any{"name": "draft", "fromRevision": old.ID}),
			http.StatusGone, "revision-pruned")

		// The same document pushed again is stored again, and charged.
		expect(t, alice.push(id, "main", head, rich), http.StatusCreated, "")
		r = alice.do("GET", api+"/projects/"+id+"/revisions/"+old.ID+"/document", nil)
		expect(t, r, http.StatusOK, "")
		if string(r.body) != string(rich) {
			t.Error("the document did not come back")
		}
		if rep, err := ops.Check(ctxT, h.store); err != nil || !rep.OK() {
			t.Errorf("check: %+v %v", rep, err)
		}
	})
}
