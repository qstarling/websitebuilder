package assetgc

import (
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

var ctx = context.Background()

func doc(id, file string) []byte {
	return []byte(`{"schemaVersion":9,"assets":{"` + id + `":{"id":"` + id + `","type":"image","hash":"sha256:` + strings.Repeat("a", 63) + id[len(id)-1:] +
		`","url":"https://assets.example/files/` + file + `"}}}`)
}

type env struct {
	st     storetest.TestStore
	cfg    store.Configuration
	user   store.User
	signer *tokens.Signer
	public ed25519.PublicKey
	now    time.Time
}

func newEnv(t *testing.T) *env {
	st := storetest.OpenSQLite(t)
	user := storetest.User(t, st, "alice")
	_, _, cfg := storetest.Project(t, st, user, "", store.Now().Add(-time.Hour))
	public, key, _ := ed25519.GenerateKey(rand.Reader)
	return &env{st: st, cfg: cfg, user: user, signer: tokens.NewSigner(key), public: public, now: store.Now()}
}

func (e *env) push(t *testing.T, body []byte, at time.Time) store.Revision {
	t.Helper()
	rev, err := storetest.Push(e.st, &e.cfg, e.user.ID, body, store.KindCheckpoint, at)
	if err != nil {
		t.Fatal(err)
	}
	return rev
}

// fakeAssets is pb-assets: it checks each mark's token and answers with status.
func fakeAssets(t *testing.T, e *env, status int, marks *[]Mark) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := tokens.Verifier{Keys: map[string]ed25519.PublicKey{e.signer.Kid(): e.public}, Audience: tokens.AudienceAssets, Now: func() time.Time { return e.now }}
		c, err := v.Verify(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if err != nil || r.URL.Path != "/v1/admin/gc" || !slices.Equal(c.Act, []string{tokens.ActGC}) || c.Sub != "pb-api" || c.Exp-c.Iat != 300 {
			t.Errorf("token %+v %v, path %s", c, err, r.URL.Path)
		}
		zr, err := gzip.NewReader(r.Body)
		var m Mark
		if err == nil {
			err = json.NewDecoder(zr).Decode(&m)
		}
		if err != nil {
			t.Errorf("the mark: %v", err)
		}
		*marks = append(*marks, m)
		w.WriteHeader(status)
		if status == http.StatusOK {
			json.NewEncoder(w).Encode(Report{DryRun: m.DryRun, Owned: 3, Live: 2, Candidates: 1, Quarantined: []string{}, Deleted: []string{}})
		} else {
			w.Write([]byte(`{"error":{"code":"too-many","message":"no"}}`))
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func fakeHost(t *testing.T, files ...string) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer host-secret" || r.URL.Path != "/v1/admin/linked-files" {
			http.Error(w, `{"error":{"code":"unauthorized"}}`, http.StatusUnauthorized)
			return
		}
		json.NewEncoder(w).Encode(map[string][]string{"files": files})
	}))
	t.Cleanup(srv.Close)
	return srv
}

func (e *env) audit(t *testing.T) []string {
	rows, err := e.st.DB().QueryContext(ctx, "SELECT target FROM audit_events WHERE kind = 'assets-gc' ORDER BY created_at, id")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var targets []string
	for rows.Next() {
		var s string
		rows.Scan(&s)
		targets = append(targets, s)
	}
	return targets
}

func TestLiveSetAndMark(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "kept-640w.aaaaaaaaaaaa.webp"), e.now.Add(-time.Hour))
	pruned := e.push(t, doc("img-00000000000000b2", "gone-640w.bbbbbbbbbbbb.webp"), e.now.Add(-time.Hour))
	e.push(t, doc("mdl-00000000000000c3", "chair.cccccccccccc.glb"), e.now.Add(-time.Hour))
	if _, err := e.st.PruneBlob(ctx, e.cfg.ProjectID, pruned.BlobSHA256, e.now); err != nil {
		t.Fatal(err)
	}
	// A trashed project still counts.
	trashed, _, trashedCfg := storetest.Project(t, e.st, e.user, "", e.now.Add(-time.Hour))
	if _, err := storetest.Push(e.st, &trashedCfg, e.user.ID, doc("img-00000000000000d4", "trash-1w.dddddddddddd.png"), store.KindCheckpoint, e.now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := e.st.DeleteProject(ctx, trashed.ID, e.now); err != nil {
		t.Fatal(err)
	}

	var marks []Mark
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL,
		HostURL: fakeHost(t, "deployed-64w.eeeeeeeeeeee.jpg").URL, HostToken: "host-secret"}
	report, err := r.Run(ctx, e.now, true)
	if err != nil || !report.DryRun || report.Owned != 3 {
		t.Fatalf("%+v %v", report, err)
	}
	live := marks[0].Live
	wantIDs := []string{"img-00000000000000a1", "img-00000000000000d4", "mdl-00000000000000c3"}
	wantFiles := []string{"chair.cccccccccccc.glb", "deployed-64w.eeeeeeeeeeee.jpg", "kept-640w.aaaaaaaaaaaa.webp", "trash-1w.dddddddddddd.png"}
	if !slices.Equal(live.IDs, wantIDs) || !slices.Equal(live.Files, wantFiles) || len(live.Hashes) != 3 || !marks[0].DryRun {
		t.Errorf("live %+v", live)
	}
	// The instance is kept: the next mark carries the same.
	if _, err := r.Run(ctx, e.now.Add(time.Second), false); err != nil || marks[1].Instance != marks[0].Instance || !strings.HasPrefix(marks[0].Instance, "inst_") || marks[1].DryRun {
		t.Errorf("instances %q %q: %v", marks[0].Instance, marks[1].Instance, err)
	}
	if got := e.audit(t); len(got) != 2 || !strings.HasPrefix(got[0], "dry-run true: owned 3, live 2, candidates 1, quarantined 0, deleted 0, restored 0, mark ") {
		t.Errorf("audit %q", got)
	}
}

// pagesMissed is a store whose scan sees nothing, as if every push landed behind its cursor.
type pagesMissed struct{ store.Store }

func (pagesMissed) ListBlobsPage(context.Context, string, []byte, int) ([]store.Blob, error) {
	return nil, nil
}

func TestSecondPass(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "old-640w.aaaaaaaaaaaa.webp"), e.now.Add(-SecondPass-time.Minute))
	e.push(t, doc("img-00000000000000b2", "new-640w.bbbbbbbbbbbb.webp"), e.now.Add(-time.Minute))
	live, err := (&Runner{Store: pagesMissed{e.st}}).Live(ctx, e.now)
	if err != nil || !slices.Equal(live.IDs, []string{"img-00000000000000b2"}) {
		t.Errorf("%+v %v", live, err)
	}
}

func TestEscapedNamesAreLive(t *testing.T) {
	e := newEnv(t)
	// Valid JSON that names the asset only through escapes, in a value and in a key.
	hash := strings.Repeat("e", 64)
	body := `{"schemaVersion":9,"assets":{"img\u002d00000000000000e5":{"id":"img\u002d00000000000000e5","type":"image",` +
		`"hash":"sha256\u003a` + hash + `","url":"https://assets.example/files/esc\u002d640w.eeeeeeeeeeee.webp"}}}`
	e.push(t, []byte(body), e.now.Add(-time.Hour))
	live, err := (&Runner{Store: e.st}).Live(ctx, e.now)
	if err != nil || !slices.Equal(live.IDs, []string{"img-00000000000000e5"}) || !slices.Equal(live.Hashes, []string{"sha256:" + hash}) ||
		!slices.Contains(live.Files, "esc-640w.eeeeeeeeeeee.webp") {
		t.Errorf("%+v %v", live, err)
	}
}

func TestPbHostMissingAborts(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now)
	var marks []Mark
	assets := fakeAssets(t, e, http.StatusOK, &marks).URL
	down := httptest.NewServer(nil)
	down.Close()
	for name, r := range map[string]*Runner{
		"down":        {HostURL: down.URL, HostToken: "host-secret"},
		"no token":    {HostURL: fakeHost(t).URL},
		"wrong token": {HostURL: fakeHost(t).URL, HostToken: "nope"},
	} {
		r.Store, r.Signer, r.AssetsURL = e.st, e.signer, assets
		if _, err := r.Run(ctx, e.now, false); err == nil || !strings.Contains(err.Error(), "pb-host") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if len(marks) != 0 || len(e.audit(t)) != 0 {
		t.Errorf("a mark was sent without pb-host's files: %d", len(marks))
	}
}

func TestRefusalIsAudited(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now)
	var marks []Mark
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusConflict, &marks).URL}
	_, err := r.Run(ctx, e.now, false)
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "too-many" {
		t.Fatalf("%v", err)
	}
	if got := e.audit(t); len(got) != 1 || !strings.HasPrefix(got[0], "dry-run false: refused, too-many, mark ") {
		t.Errorf("audit %q", got)
	}
	// A mark that failed, or whose answer was lost, may have changed some assets: it is audited too.
	r.AssetsURL = "http://127.0.0.1:1"
	if _, err := r.Run(ctx, e.now, false); err == nil || !strings.Contains(err.Error(), "pb-assets") {
		t.Errorf("pb-assets down: %v", err)
	}
	r.AssetsURL = fakeAssets(t, e, http.StatusInternalServerError, &marks).URL
	if _, err := r.Run(ctx, e.now, false); err == nil || !strings.Contains(err.Error(), "500") {
		t.Errorf("pb-assets failed: %v", err)
	}
	got := strings.Join(e.audit(t), "\n")
	if strings.Count(got, "dry-run false: failed, pb-assets") != 2 || !strings.Contains(got, "connection refused, mark ") ||
		!strings.Contains(got, "500 Internal Server Error") {
		t.Errorf("audit %q", got)
	}
}

func TestTokenIssuedWhenSent(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now)
	var marks []Mark
	// The scan began 10 minutes ago: a token from then would have expired.
	scan := e.now.Add(-10 * time.Minute)
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL, Now: func() time.Time { return e.now }}
	if _, err := r.Run(ctx, scan, true); err != nil || len(marks) != 1 || !marks[0].GeneratedAt.Equal(scan) {
		t.Fatalf("%v %+v", err, marks)
	}
}
