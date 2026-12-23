package assetgc

import (
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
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
	// onMark, when set, runs as fakeAssets takes each mark, before it answers.
	onMark func(Mark)
}

func newEnv(t *testing.T) *env {
	return newEnvIn(t, storetest.OpenSQLite(t))
}

func newEnvIn(t *testing.T, st storetest.TestStore) *env {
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
		if err != nil || r.URL.Path != "/v1/admin/gc" || !slices.Equal(c.Act, []string{tokens.ActGC}) || c.Sub != "pb-api" || c.Exp-c.Iat > 300 || c.Exp-c.Iat < 240 {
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
		if e.onMark != nil {
			e.onMark(m)
		}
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

// hostCalls are the routes a fakeHost answered, in order.
type hostCalls struct {
	sync.Mutex
	routes []string
}

func (c *hostCalls) list() []string {
	c.Lock()
	defer c.Unlock()
	return slices.Clone(c.routes)
}

func fakeHost(t *testing.T, e *env, files ...string) *httptest.Server {
	srv, _ := fakeHostCalls(t, e, files...)
	return srv
}

// fakeHostCalls is pb-host: its linked files, its hold and release, with
// pb-api's gc token for pb-host.
func fakeHostCalls(t *testing.T, e *env, files ...string) (*httptest.Server, *hostCalls) {
	calls := &hostCalls{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		route := r.Method + " " + r.URL.Path
		ok := map[string]bool{"GET /v1/admin/linked-files": true, "POST /v1/admin/linked-files/hold": true, "POST /v1/admin/linked-files/release": true}[route]
		v := tokens.Verifier{Keys: map[string]ed25519.PublicKey{e.signer.Kid(): e.public}, Audience: tokens.AudienceHost}
		c, err := v.Verify(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if err == nil {
			err = tokens.Authorize(c, "", tokens.ActGC)
		}
		if err != nil || c.Sub != tokens.Issuer || c.Exp-c.Iat != int64(hostTokenLife/time.Second) || !ok {
			http.Error(w, `{"error":{"code":"unauthorized"}}`, http.StatusUnauthorized)
			return
		}
		calls.Lock()
		calls.routes = append(calls.routes, route)
		calls.Unlock()
		switch route {
		case "POST /v1/admin/linked-files/release":
			if r.URL.Query().Get("hold") != "hold-1" {
				t.Errorf("released %q", r.URL.Query().Get("hold"))
			}
			w.Write([]byte(`{}`))
		case "POST /v1/admin/linked-files/hold":
			json.NewEncoder(w).Encode(map[string]any{"files": files, "sites": map[string]any{"legacy": map[string][]string{"files": files}}, "hold": "hold-1"})
		default:
			json.NewEncoder(w).Encode(map[string]any{"files": files, "sites": map[string]any{"legacy": map[string][]string{"files": files}}})
		}
	}))
	t.Cleanup(srv.Close)
	return srv, calls
}

// audit is the marks' outcomes in the audit log; started, their "started" events.
func (e *env) audit(t *testing.T) []string {
	return e.auditWhere(t, "NOT LIKE")
}

func (e *env) started(t *testing.T) []string {
	return e.auditWhere(t, "LIKE")
}

func (e *env) auditWhere(t *testing.T, like string) []string {
	rows, err := e.st.DB().QueryContext(ctx, "SELECT target FROM audit_events WHERE kind = 'assets-gc' AND target "+like+" '%: started, mark %' ORDER BY created_at, id")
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
		HostURL: fakeHost(t, e, "deployed-64w.eeeeeeeeeeee.jpg").URL}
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

// A site's linked files count for the assets of its members and of the users
// who made its kept deploys alone; those of a deploy with no maker, and of a
// site pb-api does not know, for everyone's.
func TestLinkedFilesAreScopedBySite(t *testing.T) {
	e := newEnv(t)
	bob := storetest.User(t, e.st, "bob")
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: e.user.ID, CreatedAt: e.now}
	if err := errors.Join(e.st.CreateSite(ctx, site), e.st.PutSiteMember(ctx, site.ID, e.user.ID, store.RoleOwner),
		e.st.PutSiteMember(ctx, site.ID, bob.ID, store.RoleEditor)); err != nil {
		t.Fatal(err)
	}
	e.push(t, doc("img-00000000000000a1", "kept-640w.aaaaaaaaaaaa.webp"), e.now.Add(-time.Hour))
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"files": []string{"blog-1w.bbbbbbbbbbbb.png", "legacy-1w.dddddddddddd.png", "old-1w.cccccccccccc.png"}, "hold": "hold-1",
			"sites": map[string]any{
				// usr_carol left blog after deploying; bob made a deploy too.
				"blog": map[string][]string{"files": {"blog-1w.bbbbbbbbbbbb.png", "legacy-1w.dddddddddddd.png"},
					"deployers": {"usr_carol", bob.ID}, "unscoped": {"legacy-1w.dddddddddddd.png"}},
				"gone": map[string][]string{"files": {"old-1w.cccccccccccc.png"}},
			},
		})
	}))
	t.Cleanup(host.Close)
	var marks []Mark
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL, HostURL: host.URL}
	if _, err := r.Run(ctx, e.now, false); err != nil {
		t.Fatal(err)
	}
	live := marks[0].Live
	users := []string{e.user.ID, bob.ID, "usr_carol"}
	slices.Sort(users)
	if !slices.Equal(live.Files, []string{"kept-640w.aaaaaaaaaaaa.webp", "legacy-1w.dddddddddddd.png", "old-1w.cccccccccccc.png"}) || len(live.Scoped) != 1 ||
		!slices.Equal(live.Scoped[0].Users, users) || !slices.Equal(live.Scoped[0].Files, []string{"blog-1w.bbbbbbbbbbbb.png", "legacy-1w.dddddddddddd.png"}) {
		t.Errorf("live %+v", live)
	}
}

// A site name deleted and taken again keeps its deploys on pb-host: those
// made before this site, or with a deploy token issued before it, count for
// everyone's, and give their makers no say over the site's other files unless
// they have deployed to it since with a token issued since. Deploys
// in a shape pb-api does not know count all the site's files for everyone's.
func TestDeploysBeforeTheSiteAreUnscoped(t *testing.T) {
	e := newEnv(t)
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: e.user.ID, CreatedAt: e.now.Add(-time.Hour)}
	wiki := store.Site{ID: store.NewID(store.PrefixSite), Name: "wiki", CreatedBy: e.user.ID, CreatedAt: e.now.Add(-time.Hour)}
	if err := errors.Join(e.st.CreateSite(ctx, site), e.st.PutSiteMember(ctx, site.ID, e.user.ID, store.RoleOwner),
		e.st.CreateSite(ctx, wiki), e.st.PutSiteMember(ctx, wiki.ID, e.user.ID, store.RoleOwner)); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"docs", "news", "shop"} {
		if err := e.st.CreateSite(ctx, store.Site{ID: store.NewID(store.PrefixSite), Name: name, CreatedBy: e.user.ID, CreatedAt: e.now.Add(-time.Hour)}); err != nil {
			t.Fatal(err)
		}
	}
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{
			"files": []string{"carol-1w.dddddddddddd.png", "new-1w.bbbbbbbbbbbb.png", "old-1w.cccccccccccc.png", "older-1w.eeeeeeeeeeee.png", "wiki-1w.ffffffffffff.png"}, "hold": "hold-1",
			"sites": map[string]any{
				"blog": map[string]any{
					"files":     []string{"carol-1w.dddddddddddd.png", "erin-1w.aaaaaaaaaaae.png", "new-1w.bbbbbbbbbbbb.png", "old-1w.cccccccccccc.png", "older-1w.eeeeeeeeeeee.png"},
					"deployers": []string{"usr_bob", "usr_carol", "usr_dave", "usr_erin"}, "unscoped": []string{},
					"byDeployer": map[string]any{
						"usr_carol": []map[string]any{
							{"at": e.now.Add(-48 * time.Hour), "files": []string{"old-1w.cccccccccccc.png"}},
							{"at": e.now.Add(-time.Minute), "issuedAt": e.now.Add(-2 * time.Minute), "files": []string{"carol-1w.dddddddddddd.png"}},
						},
						// Made since, with a token issued for the site before it, still valid: no say.
						"usr_erin": []map[string]any{{"at": e.now.Add(-time.Minute), "issuedAt": e.now.Add(-2 * time.Hour), "files": []string{"erin-1w.aaaaaaaaaaae.png"}}},
						"usr_bob":  []map[string]any{{"at": e.now.Add(-time.Minute), "files": []string{"new-1w.bbbbbbbbbbbb.png"}}},
						"usr_dave": []map[string]any{{"at": e.now.Add(-72 * time.Hour), "files": []string{"older-1w.eeeeeeeeeeee.png"}}},
					}},
				// A pb-host's shape before deploys were listed one by one.
				"wiki": map[string]any{
					"files": []string{"wiki-1w.ffffffffffff.png"}, "deployers": []string{"usr_bob"}, "unscoped": []string{},
					"byDeployer": map[string]any{"usr_bob": map[string]any{"since": e.now.Add(-time.Minute), "files": []string{"wiki-1w.ffffffffffff.png"}}},
				},
				// A null deploy, or one without files, is a shape this does not know too; an empty list is not.
				"docs": map[string]any{
					"files": []string{"docs-1w.aaaaaaaaaaab.png"}, "deployers": []string{"usr_bob"}, "unscoped": []string{},
					"byDeployer": map[string]any{"usr_bob": []any{nil}},
				},
				"news": map[string]any{
					"files": []string{"news-1w.aaaaaaaaaaac.png"}, "deployers": []string{"usr_bob"}, "unscoped": []string{},
					"byDeployer": map[string]any{"usr_bob": []map[string]any{{"at": e.now.Add(-time.Minute)}}},
				},
				"shop": map[string]any{
					"files": []string{"shop-1w.aaaaaaaaaaad.png"}, "deployers": []string{"usr_bob"}, "unscoped": []string{},
					"byDeployer": map[string]any{"usr_bob": []map[string]any{
						{"at": e.now.Add(-time.Minute), "files": []string{"shop-1w.aaaaaaaaaaad.png"}}, {"at": e.now.Add(-time.Minute), "files": []string{}},
					}},
				},
			},
		})
	}))
	t.Cleanup(host.Close)
	var marks []Mark
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL, HostURL: host.URL}
	if _, err := r.Run(ctx, e.now, false); err != nil {
		t.Fatal(err)
	}
	live := marks[0].Live
	users := []string{e.user.ID, "usr_bob", "usr_carol"}
	slices.Sort(users)
	if !slices.Equal(live.Files, []string{"docs-1w.aaaaaaaaaaab.png", "erin-1w.aaaaaaaaaaae.png", "news-1w.aaaaaaaaaaac.png", "old-1w.cccccccccccc.png",
		"older-1w.eeeeeeeeeeee.png", "wiki-1w.ffffffffffff.png"}) ||
		len(live.Scoped) != 3 || !slices.Equal(live.Scoped[0].Users, users) || !slices.Equal(live.Scoped[1].Users, []string{"usr_bob"}) ||
		!slices.Equal(live.Scoped[1].Files, []string{"shop-1w.aaaaaaaaaaad.png"}) || !slices.Equal(live.Scoped[2].Users, []string{e.user.ID}) {
		t.Errorf("live %+v", live)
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
	// Valid JSON that names the asset only through escapes, in a value and in a
	// key, after a number too large for a float64.
	hash := strings.Repeat("e", 64)
	body := `{"schemaVersion":9,"big":1e400,"assets":{"img\u002d00000000000000e5":{"id":"img\u002d00000000000000e5","type":"image",` +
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
	_, key, _ := ed25519.GenerateKey(rand.Reader)
	stranger := tokens.NewSigner(key)
	for name, r := range map[string]*Runner{
		"down":        {HostURL: down.URL, Signer: e.signer},
		"no key":      {HostURL: fakeHost(t, e).URL},
		"another key": {HostURL: fakeHost(t, e).URL, Signer: stranger},
	} {
		r.Store, r.AssetsURL = e.st, assets
		if _, err := r.Run(ctx, e.now, false); err == nil || !strings.Contains(err.Error(), "pb-host") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if len(marks) != 0 {
		t.Errorf("a mark was sent without pb-host's files: %d", len(marks))
	}
	// Each was audited as started, and then as not sent.
	if done := e.audit(t); len(e.started(t)) != 3 || len(done) != 3 || !strings.HasPrefix(done[0], "dry-run false: not sent, pb-host") {
		t.Errorf("audit %q", done)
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

// commitFails is a store whose HoldAssetRefs fails once fn has run, as a
// PostgreSQL commit can.
type commitFails struct{ store.Store }

var errCommit = errors.New("commit failed")

func (s commitFails) HoldAssetRefs(ctx context.Context, fn func(store.Queries) error) error {
	return errors.Join(s.Store.HoldAssetRefs(ctx, fn), errCommit)
}

// auditFails is a store whose audit writes fail, in its holds too.
type auditFails struct{ store.Store }

func (auditFails) CreateAuditEvent(context.Context, store.AuditEvent) error {
	return errors.New("audit failed")
}

func (s auditFails) HoldAssetRefs(ctx context.Context, fn func(store.Queries) error) error {
	return s.Store.HoldAssetRefs(ctx, func(q store.Queries) error { return fn(auditFailsQ{q}) })
}

type auditFailsQ struct{ store.Queries }

func (auditFailsQ) CreateAuditEvent(context.Context, store.AuditEvent) error {
	return errors.New("audit failed")
}

// A real mark is audited as started before it is sent, and the outcome after,
// with the same mark id: one whose outcome is lost still shows. A dry run has
// its outcome alone. A push that waits for the mark sees both events, so it
// does not take the mark for lost.
func TestRealMarkIsAuditedBeforeItIsSent(t *testing.T) {
	for _, d := range storetest.Dialects {
		t.Run(d.Name, func(t *testing.T) { testRealMarkIsAuditedBeforeItIsSent(t, d.Open(t)) })
	}
}

func testRealMarkIsAuditedBeforeItIsSent(t *testing.T, st storetest.TestStore) {
	e := newEnvIn(t, st)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now)
	var marks []Mark
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL}
	lost := make(chan []string, 1)
	e.onMark = func(Mark) {
		if started, done := e.started(t), e.audit(t); len(started) != 1 || len(done) != 0 {
			t.Errorf("as pb-assets takes the mark: started %q, outcomes %q", started, done)
		}
		go e.st.RefTx(ctx, func(q store.Queries) error {
			ids, _, err := LostMarks(ctx, q, time.Now())
			if err != nil {
				t.Error(err)
			}
			lost <- ids
			return nil
		})
	}
	if _, err := r.Run(ctx, e.now, false); err != nil {
		t.Fatal(err)
	}
	if ids := <-lost; len(ids) != 0 {
		t.Errorf("a push waiting for the mark takes it for lost: %q", ids)
	}
	started, done := e.started(t), e.audit(t)
	if len(started) != 1 || len(done) != 1 || !strings.HasPrefix(started[0], "dry-run false: started, mark ") ||
		started[0][strings.LastIndex(started[0], " "):] != done[0][strings.LastIndex(done[0], " "):] {
		t.Errorf("started %q, outcomes %q", started, done)
	}
	e.onMark = nil
	if _, err := r.Run(ctx, e.now, true); err != nil || len(e.started(t)) != 1 || len(e.audit(t)) != 2 {
		t.Errorf("a dry run: %v, started %q", err, e.started(t))
	}
	// A mark that cannot be audited first is not sent.
	r.Store = auditFails{e.st}
	if _, err := r.Run(ctx, e.now, false); err == nil || !strings.Contains(err.Error(), "audit failed") || len(marks) != 2 {
		t.Errorf("%v, %d marks", err, len(marks))
	}
}

// With one connection to PostgreSQL (-db-max-conns 1), which the hold on
// pushes takes, the mark's events are written on it: the mark is sent.
func TestRealMarkWithOneConnection(t *testing.T) {
	st := storetest.OpenPostgres(t)
	e := newEnvIn(t, st)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now)
	st.DB().SetMaxOpenConns(1)
	var marks []Mark
	r := &Runner{Store: st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL}
	done := make(chan error, 1)
	go func() {
		_, err := r.Run(ctx, e.now, false)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil || len(marks) != 1 || len(e.started(t)) != 1 || len(e.audit(t)) != 1 {
			t.Fatalf("%v, %d marks", err, len(marks))
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the mark waits for the connection the hold has")
	}
}

// A real mark with a started event and no outcome (pb-api crashed during it)
// is lost until MarkWindow after that event, and is then audited abandoned; a
// mark with its outcome, or past its deadline, is not lost.
func TestLostMarkIsAbandonedAtItsDeadline(t *testing.T) {
	e := newEnv(t)
	started := store.Now().Add(-MarkWindow + 300*time.Millisecond)
	for _, ev := range []struct {
		target string
		at     time.Time
	}{
		{auditStarted + ", mark lost", started}, {auditStarted + ", mark done", started}, {"dry-run false: owned 0, mark done", started},
		{auditStarted + ", mark old", started.Add(-time.Second)},
	} {
		if err := e.st.CreateAuditEvent(ctx, store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: AuditKind, Target: ev.target, CreatedAt: ev.at}); err != nil {
			t.Fatal(err)
		}
	}
	if lost, until, err := LostMarks(ctx, e.st, time.Now()); err != nil || !slices.Equal(lost, []string{"lost"}) || !until.Equal(started.Add(MarkWindow)) {
		t.Fatalf("lost %q until %v: %v", lost, until, err)
	}
	ended, err := AbandonLostMarks(ctx, e.st, time.Now, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	<-ended
	if time.Now().Before(started.Add(MarkWindow)) {
		t.Error("audited abandoned before its deadline")
	}
	if done := e.audit(t); !slices.Contains(done, auditAbandoned+", mark lost") || slices.Contains(done, auditAbandoned+", mark done") {
		t.Errorf("outcomes %q", done)
	}
	if lost, until, err := LostMarks(ctx, e.st, time.Now()); err != nil || lost != nil || !until.IsZero() {
		t.Errorf("after its deadline: lost %q until %v: %v", lost, until, err)
	}
}

// A real mark does not start while one pb-api lost track of may still be
// under way: it neither asks pb-host for a hold, which would replace the lost
// mark's, nor sends anything, and says when to try again. A dry run still runs.
func TestNoRealMarkWhileOneIsLost(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now.Add(-time.Hour))
	at := store.Now().Add(-time.Minute)
	if err := e.st.CreateAuditEvent(ctx, store.AuditEvent{ID: store.NewID(store.PrefixAudit), Kind: AuditKind, Target: auditStarted + ", mark lost", CreatedAt: at}); err != nil {
		t.Fatal(err)
	}
	var marks []Mark
	host, calls := fakeHostCalls(t, e, "deployed-64w.eeeeeeeeeeee.jpg")
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL, HostURL: host.URL}
	_, err := r.Run(ctx, e.now, false)
	if err == nil || !strings.Contains(err.Error(), "lost track") || !strings.Contains(err.Error(), at.Add(MarkWindow).Format(time.RFC3339)) {
		t.Errorf("%v", err)
	}
	if len(marks) != 0 || len(calls.list()) != 0 || len(e.started(t)) != 1 {
		t.Errorf("%d marks, pb-host's calls %v, started %q", len(marks), calls.list(), e.started(t))
	}
	if _, err := r.Run(ctx, e.now, true); err != nil || len(marks) != 1 {
		t.Errorf("a dry run: %v, %d marks", err, len(marks))
	}
}

func TestMarkSentIsAuditedWhenTheHoldFails(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now)
	var marks []Mark
	r := &Runner{Store: commitFails{e.st}, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL}
	if _, err := r.Run(ctx, e.now, false); !errors.Is(err, errCommit) {
		t.Fatalf("%v", err)
	}
	if got := e.audit(t); len(marks) != 1 || len(got) != 1 || !strings.HasPrefix(got[0], "dry-run false: owned") {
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

// A push that arrives while a mark is sent waits for pb-assets' answer, and is
// in the next mark; pb-host holds deploys meanwhile. A dry run holds nothing.
func TestMarkHoldsPushesAndDeploys(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now.Add(-time.Hour))
	var marks []Mark
	host, calls := fakeHostCalls(t, e, "deployed-64w.eeeeeeeeeeee.jpg")
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: fakeAssets(t, e, http.StatusOK, &marks).URL, HostURL: host.URL}
	late := doc("img-00000000000000f6", "late-640w.ffffffffffff.webp")
	pushed := make(chan error, 1)
	e.onMark = func(m Mark) {
		if !slices.Equal(calls.list(), []string{"POST /v1/admin/linked-files/hold"}) {
			t.Errorf("pb-host's calls during the mark: %v", calls.list())
		}
		go func() {
			_, err := storetest.Push(e.st, &e.cfg, e.user.ID, late, store.KindCheckpoint, e.now)
			pushed <- err
		}()
		select {
		case err := <-pushed:
			t.Errorf("a push got through while the mark was sent: %v", err)
		case <-time.After(200 * time.Millisecond):
		}
	}
	if _, err := r.Run(ctx, e.now, false); err != nil {
		t.Fatal(err)
	}
	if err := <-pushed; err != nil {
		t.Fatal(err)
	}
	if got := calls.list(); !slices.Equal(got, []string{"POST /v1/admin/linked-files/hold", "POST /v1/admin/linked-files/release"}) {
		t.Errorf("pb-host's calls: %v", got)
	}
	if slices.Contains(marks[0].Live.IDs, "img-00000000000000f6") {
		t.Error("the held mark has the push that waited for it")
	}

	// A dry run holds neither: the push goes through while it is sent, and it is in the next mark.
	e.onMark = func(Mark) {
		go func() {
			_, err := storetest.Push(e.st, &e.cfg, e.user.ID, doc("img-00000000000000b7", "dry-640w.cccccccccccc.webp"), store.KindCheckpoint, e.now)
			pushed <- err
		}()
		select {
		case err := <-pushed:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(5 * time.Second):
			t.Error("a dry run held a push")
		}
	}
	if _, err := r.Run(ctx, e.now, true); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(marks[1].Live.IDs, "img-00000000000000f6") {
		t.Errorf("the push that waited is not in the next mark: %v", marks[1].Live.IDs)
	}
	if got := calls.list(); len(got) != 3 || got[2] != "GET /v1/admin/linked-files" {
		t.Errorf("a dry run's pb-host calls: %v", got)
	}
}

// A mark pb-assets does not answer may still be under way: pushes and deploys
// stay held until its deadline, pb-host's hold less the margin, which is its
// token's expiry.
func TestHoldsLastUntilTheDeadlineWithoutAnAnswer(t *testing.T) {
	e := newEnv(t)
	e.push(t, doc("img-00000000000000a1", "a-640w.aaaaaaaaaaaa.webp"), e.now.Add(-time.Hour))
	var released time.Time
	var mu sync.Mutex
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/admin/linked-files/release" {
			mu.Lock()
			released = time.Now()
			mu.Unlock()
		}
		json.NewEncoder(w).Encode(map[string]any{"files": []string{}, "sites": map[string][]string{}, "hold": "hold-1", "holdMs": 1500})
	}))
	t.Cleanup(host.Close)
	start := time.Now()
	deadline := start.Add(time.Second) // 1.5 s less the margin
	pushed := make(chan time.Time, 1)
	assets := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := tokens.Verifier{Keys: map[string]ed25519.PublicKey{e.signer.Kid(): e.public}, Audience: tokens.AudienceAssets, Now: time.Now}
		if c, err := v.Verify(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")); err != nil || c.Exp > deadline.Add(time.Second).Unix() {
			t.Errorf("token %+v %v: it expires after the deadline", c, err)
		}
		time.Sleep(200 * time.Millisecond) // pb-api has given up by now
		go func() {
			if _, err := storetest.Push(e.st, &e.cfg, e.user.ID, doc("img-00000000000000f6", "late-640w.ffffffffffff.webp"), store.KindCheckpoint, e.now); err != nil {
				t.Error(err)
			}
			pushed <- time.Now()
		}()
		w.Write([]byte(`{}`))
	}))
	t.Cleanup(assets.Close)
	r := &Runner{Store: e.st, Signer: e.signer, AssetsURL: assets.URL, HostURL: host.URL,
		Client: &http.Client{Timeout: 100 * time.Millisecond}, Margin: 500 * time.Millisecond}
	if _, err := r.Run(ctx, e.now, false); err == nil || !strings.Contains(err.Error(), "Timeout") {
		t.Fatalf("%v", err)
	}
	ended := time.Now()
	mu.Lock()
	defer mu.Unlock()
	if ended.Before(deadline) || released.Before(deadline) {
		t.Errorf("the holds ended %v and %v after the start, before the deadline", ended.Sub(start), released.Sub(start))
	}
	if at := <-pushed; at.Before(deadline) {
		t.Errorf("a push got through %v after the start, before the deadline", at.Sub(start))
	}
	if got := e.audit(t); len(got) != 1 || !strings.HasPrefix(got[0], "dry-run false: failed") {
		t.Errorf("audit %q", got)
	}
}
