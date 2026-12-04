package httpapi

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

// The actors of the authorization matrix.
const (
	anonymous = "anonymous"
	owner     = "owner"      // owns the project and the site
	editor    = "editor"     // an editor of the project's site
	nonMember = "non-member" // a member of another site, not this one
	other     = "other"      // a signed-in user with nothing shared
	recovery  = "recovery"   // the owner, through a recovery session
	expired   = "expired"    // the owner's session, expired
)

var actors = []string{anonymous, owner, editor, nonMember, other, recovery, expired}

// Outcomes: ok is anything but a refusal by authn or authz.
const (
	ok        = "ok"
	unauth    = "unauthenticated"
	forbidden = "forbidden"
	notFound  = "not-found"
)

// matrixFixture is the world each matrix request runs in.
type matrixFixture struct {
	h       *harness
	clients map[string]*client
	project string
	first   string // the project's first revision, main's head
	siteID  string
}

func newMatrixFixture(t *testing.T, open func(testing.TB) storetest.TestStore) *matrixFixture {
	h := newHarness(t, open(t), nil)
	f := &matrixFixture{h: h, clients: map[string]*client{anonymous: h.anonymous()}}
	alice, bob, carol, dave := h.signUp("alice"), h.signUp("bob"), h.signUp("carol"), h.signUp("dave")
	f.clients[owner], f.clients[editor], f.clients[nonMember], f.clients[other] = alice, bob, carol, dave

	r := alice.do("POST", api+"/sites", map[string]any{"name": "shared"})
	expect(t, r, http.StatusCreated, "")
	var site siteDetailView
	r.decode(t, &site)
	f.siteID = site.ID
	expect(t, alice.do("PUT", api+"/sites/shared/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
	expect(t, carol.do("POST", api+"/sites", map[string]any{"name": "elsewhere"}), http.StatusCreated, "")
	r = alice.do("POST", api+"/projects", map[string]any{"name": "P", "siteId": site.ID, "document": corpusDocument(t, "valid/empty.json")})
	expect(t, r, http.StatusCreated, "")
	var created createdProjectView
	r.decode(t, &created)
	f.project, f.first = created.Project.ID, created.Revision.ID
	expect(t, alice.do("POST", api+"/projects/"+f.project+"/configurations", map[string]any{"name": "draft", "fromRevision": f.first}),
		http.StatusCreated, "")

	rec := h.anonymous()
	r = rec.do("POST", api+"/auth/recover", map[string]any{"username": "alice", "code": alice.codes[0]})
	expect(t, r, http.StatusOK, "")
	var ses sessionView
	r.decode(t, &ses)
	rec.csrf = ses.CSRFToken
	f.clients[recovery] = rec

	// An expired session of alice's: its cookie is sent, but it is past its end.
	token := auth.NewToken()
	h.noteSecret(token)
	past := h.clock.now().Add(-time.Hour)
	err := h.store.CreateSession(ctxT, store.Session{
		IDHash: auth.HashToken(token), UserID: alice.user.ID, CreatedAt: past.Add(-time.Hour), LastSeenAt: past,
		IdleExpiresAt: past, ExpiresAt: past, AuthenticatedAt: past,
	})
	if err != nil {
		t.Fatal(err)
	}
	f.clients[expired] = &client{h: h, authn: alice.authn, ip: "10.9.9.9", cookie: token, csrf: alice.csrf, header: http.Header{}}
	return f
}

// call is one request of the matrix, made for an actor.
type call struct {
	path   string
	body   any
	header []string
}

// row is a route's entry: how to call it and what each actor should get.
type row struct {
	call func(f *matrixFixture, actor string) call
	want map[string]string
	// loose rows' "ok" requests are not meant to succeed (a ceremony with no
	// passkey behind it): they pass if no authn or authz refusal comes back.
	loose bool
	// fresh rows change what other actors' requests depend on, so each
	// actor gets a fixture of its own.
	fresh bool
}

func all(outcome string) map[string]string {
	m := map[string]string{}
	for _, a := range actors {
		m[a] = outcome
	}
	return m
}

// Expectations by policy.
var (
	everyone     = all(ok)
	anySignIn    = map[string]string{anonymous: unauth, owner: ok, editor: ok, nonMember: ok, other: ok, recovery: ok, expired: unauth}
	fullSignIn   = map[string]string{anonymous: unauth, owner: ok, editor: ok, nonMember: ok, other: ok, recovery: forbidden, expired: unauth}
	useProject   = map[string]string{anonymous: unauth, owner: ok, editor: ok, nonMember: notFound, other: notFound, recovery: forbidden, expired: unauth}
	ownProject   = map[string]string{anonymous: unauth, owner: ok, editor: forbidden, nonMember: notFound, other: notFound, recovery: forbidden, expired: unauth}
	memberOfSite = useProject
	ownerOfSite  = ownProject
)

func get(path string) func(*matrixFixture, string) call {
	return func(*matrixFixture, string) call { return call{path: path} }
}

func with(path string, body any, header ...string) func(*matrixFixture, string) call {
	return func(*matrixFixture, string) call { return call{path: path, body: body, header: header} }
}

func (f *matrixFixture) p(suffix string) string { return api + "/projects/" + f.project + suffix }

// ownSession is the public ID of the actor's current session (or a made-up one).
func (f *matrixFixture) ownSession(actor string) string {
	c := f.clients[actor]
	if c.cookie == "" {
		return "ses_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	}
	return auth.PublicSessionID(auth.HashToken(c.cookie))
}

// ownPasskey is the actor's first passkey ID (or a made-up one). The
// recovery session's are the owner's.
func (f *matrixFixture) ownPasskey(actor string) string {
	if actor == recovery {
		actor = owner
	}
	c := f.clients[actor]
	if len(c.authn.Credentials) == 0 {
		return "AAAA"
	}
	return b64.EncodeToString(c.authn.Credentials[0].ID)
}

func matrix() map[string]row {
	fake := map[string]any{"ceremonyId": "cer_aaaaaaaaaaaaaaaaaaaaaaaaaa", "credential": json.RawMessage(`{}`)}
	return map[string]row{
		"GET /healthz": {call: get("/healthz"), want: everyone},
		"GET /readyz":  {call: get("/readyz"), want: everyone},
		"GET /metrics": {call: func(*matrixFixture, string) call {
			return call{path: "/metrics", header: []string{"Authorization", "Bearer metrics-token-for-tests"}}
		}, want: everyone},

		"GET /api/v1/session": {call: get(api + "/session"), want: anySignIn},
		"POST /api/v1/auth/register/begin": {call: func(_ *matrixFixture, actor string) call {
			return call{path: api + "/auth/register/begin", body: map[string]any{"username": "new-" + actor, "displayName": "N"}}
		}, want: everyone},
		"POST /api/v1/auth/register/finish": {call: with(api+"/auth/register/finish", fake), want: everyone, loose: true},
		"POST /api/v1/auth/login/begin":     {call: with(api+"/auth/login/begin", map[string]any{}), want: everyone},
		"POST /api/v1/auth/login/finish":    {call: with(api+"/auth/login/finish", fake), want: everyone, loose: true},
		"POST /api/v1/auth/reauth/begin":    {call: with(api+"/auth/reauth/begin", map[string]any{}), want: fullSignIn},
		"POST /api/v1/auth/reauth/finish":   {call: with(api+"/auth/reauth/finish", fake), want: fullSignIn, loose: true},
		"POST /api/v1/auth/recover": {call: with(api+"/auth/recover", map[string]any{"username": "alice", "code": "wrong"}),
			want: everyone, loose: true},
		"POST /api/v1/auth/logout": {call: with(api+"/auth/logout", map[string]any{}), want: anySignIn, fresh: true},

		"GET /api/v1/account":                  {call: get(api + "/account"), want: fullSignIn},
		"PATCH /api/v1/account":                {call: with(api+"/account", map[string]any{"displayName": "D"}), want: fullSignIn},
		"GET /api/v1/account/passkeys":         {call: get(api + "/account/passkeys"), want: anySignIn},
		"POST /api/v1/account/passkeys/begin":  {call: with(api+"/account/passkeys/begin", map[string]any{}), want: anySignIn},
		"POST /api/v1/account/passkeys/finish": {call: with(api+"/account/passkeys/finish", fake), want: anySignIn, loose: true},
		"POST /api/v1/account/recovery-codes":  {call: with(api+"/account/recovery-codes", map[string]any{}), want: anySignIn},
		"GET /api/v1/account/sessions":         {call: get(api + "/account/sessions"), want: fullSignIn},
		"DELETE /api/v1/account/sessions":      {call: get(api + "/account/sessions?others=1"), want: fullSignIn, fresh: true},
		"PATCH /api/v1/account/passkeys/{passkey}": {call: func(f *matrixFixture, actor string) call {
			return call{path: api + "/account/passkeys/" + f.ownPasskey(actor), body: map[string]any{"name": "Renamed"}}
		}, want: fullSignIn},
		// Removing the only passkey is 409 last-passkey: not a refusal by authz.
		"DELETE /api/v1/account/passkeys/{passkey}": {call: func(f *matrixFixture, actor string) call {
			return call{path: api + "/account/passkeys/" + f.ownPasskey(actor)}
		}, want: anySignIn, loose: true},
		"DELETE /api/v1/account/sessions/{session}": {call: func(f *matrixFixture, actor string) call {
			return call{path: api + "/account/sessions/" + f.ownSession(actor)}
		}, want: fullSignIn, fresh: true},

		"GET /api/v1/sites": {call: get(api + "/sites"), want: fullSignIn},
		"POST /api/v1/sites": {call: func(_ *matrixFixture, actor string) call {
			return call{path: api + "/sites", body: map[string]any{"name": "site-" + actor}}
		}, want: fullSignIn},
		"GET /api/v1/sites/{site}":    {call: get(api + "/sites/shared"), want: memberOfSite},
		"DELETE /api/v1/sites/{site}": {call: get(api + "/sites/shared"), want: ownerOfSite, fresh: true},
		"PUT /api/v1/sites/{site}/members/{username}": {call: with(api+"/sites/shared/members/dave", map[string]any{"role": "editor"}),
			want: ownerOfSite, fresh: true},
		"DELETE /api/v1/sites/{site}/members/{username}": {call: get(api + "/sites/shared/members/bob"), want: ownerOfSite, fresh: true},

		"GET /api/v1/projects": {call: get(api + "/projects"), want: fullSignIn},
		"POST /api/v1/projects": {call: func(f *matrixFixture, _ string) call {
			return call{path: api + "/projects", body: map[string]any{"name": "Mine", "document": corpusDocument(f.h.t, "valid/empty.json")}}
		}, want: fullSignIn},
		"GET /api/v1/projects/{id}": {call: func(f *matrixFixture, _ string) call { return call{path: f.p("")} }, want: useProject},
		"PATCH /api/v1/projects/{id}": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p(""), body: map[string]any{"name": "Renamed"}}
		}, want: useProject},
		"DELETE /api/v1/projects/{id}": {call: func(f *matrixFixture, _ string) call { return call{path: f.p("")} }, want: ownProject, fresh: true},
		"GET /api/v1/projects/{id}/configurations": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/configurations")}
		}, want: useProject},
		"POST /api/v1/projects/{id}/configurations": {call: func(f *matrixFixture, actor string) call {
			return call{path: f.p("/configurations"), body: map[string]any{"name": "c-" + strings.ReplaceAll(actor, "-", ""), "fromRevision": f.first}}
		}, want: useProject},
		"PATCH /api/v1/projects/{id}/configurations/{name}": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/configurations/draft"), body: map[string]any{"name": "draft2"}}
		}, want: useProject, fresh: true},
		"DELETE /api/v1/projects/{id}/configurations/{name}": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/configurations/draft")}
		}, want: useProject, fresh: true},
		"GET /api/v1/projects/{id}/configurations/{name}/document": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/configurations/main/document")}
		}, want: useProject},
		"POST /api/v1/projects/{id}/configurations/{name}/revisions": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/configurations/main/revisions"), header: []string{"If-Match", etag(f.first)},
				body: map[string]any{"document": corpusDocument(f.h.t, "valid/rich.json"), "kind": "checkpoint"}}
		}, want: useProject, fresh: true},
		"POST /api/v1/projects/{id}/configurations/{name}/restore": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/configurations/main/restore"), header: []string{"If-Match", etag(f.first)},
				body: map[string]any{"revisionId": f.first}}
		}, want: useProject, fresh: true},
		"GET /api/v1/projects/{id}/revisions": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/revisions")}
		}, want: useProject},
		"GET /api/v1/projects/{id}/revisions/{rid}": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/revisions/" + f.first)}
		}, want: useProject},
		"GET /api/v1/projects/{id}/revisions/{rid}/document": {call: func(f *matrixFixture, _ string) call {
			return call{path: f.p("/revisions/" + f.first + "/document")}
		}, want: useProject},
	}
}

// TestAuthorizationMatrix sends every route's request as every actor. It
// fails when a route is missing from the matrix, so a new route cannot
// ship without its authorization being stated and tested. The logs of
// every fixture are then searched for the secrets it handed out.
func TestAuthorizationMatrix(t *testing.T) {
	m := matrix()
	srv := newHarness(t, storetest.OpenSQLite(t), nil).srv
	var patterns []string
	for _, rt := range srv.routes {
		patterns = append(patterns, rt.pattern)
		if _, ok := m[rt.pattern]; !ok {
			t.Errorf("route %q is missing from the authorization matrix", rt.pattern)
		}
	}
	for pattern := range m {
		if !slices.Contains(patterns, pattern) {
			t.Errorf("the matrix has %q, which is not a route", pattern)
		}
	}
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		for _, pattern := range patterns {
			r := m[pattern]
			t.Run(pattern, func(t *testing.T) {
				t.Parallel()
				var shared *matrixFixture
				for _, actor := range actors {
					f := shared
					if f == nil || r.fresh {
						f = newMatrixFixture(t, open)
						if !r.fresh {
							shared = f
						}
					}
					checkCell(t, f, pattern, actor, r)
					scanLogs(t, f.h)
				}
			})
		}
	})
}

func checkCell(t *testing.T, f *matrixFixture, pattern, actor string, r row) {
	t.Helper()
	method, _, _ := strings.Cut(pattern, " ")
	c := r.call(f, actor)
	res := f.clients[actor].do(method, c.path, c.body, c.header...)
	want := r.want[actor]
	switch {
	case want != ok:
		if res.code() != want {
			t.Errorf("%s: got %d %s, want %s", actor, res.status, res.body, want)
		}
	case r.loose:
		if code := res.code(); code == unauth || code == forbidden || code == "reauth-required" || res.status == http.StatusNotFound {
			t.Errorf("%s: refused: %d %s", actor, res.status, res.body)
		}
	case res.status >= 400:
		t.Errorf("%s: got %d %s, want success", actor, res.status, res.body)
	}
}

// scanLogs fails if any secret the harness handed out appears in its log:
// session cookies, CSRF tokens, recovery codes, invite codes, the metrics
// token or the server's secret.
func scanLogs(t *testing.T, h *harness) {
	t.Helper()
	logs := h.logs.String()
	if !strings.Contains(logs, `"msg":"request"`) {
		t.Fatal("nothing was logged")
	}
	h.secretsMu.Lock()
	defer h.secretsMu.Unlock()
	for secret := range h.secrets {
		if strings.Contains(logs, secret) {
			t.Errorf("a secret (%.6s…) is in the log", secret)
		}
	}
}

// TestLogsHoldNoSecrets runs the flows that hand out secrets, including
// failures that log, and checks the log for every one of them.
func TestLogsHoldNoSecrets(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		h.createInvite("an-invite-code-123", h.clock.now().Add(time.Hour))
		alice.do("POST", api+"/auth/recover", map[string]any{"username": "alice", "code": alice.codes[1]})
		alice.do("POST", api+"/auth/recover", map[string]any{"username": "alice", "code": "wrong-code-zzzz"})
		alice.login()
		h.clock.advance(20 * time.Minute)
		alice.reauth()
		alice.do("POST", api+"/account/recovery-codes", map[string]any{})
		alice.do("GET", "/metrics", nil, "Authorization", "Bearer metrics-token-for-tests")
		alice.do("GET", "/metrics", nil, "Authorization", "Bearer wrong-metrics-token")
		alice.do("PATCH", api+"/account", map[string]any{"displayName": "A"}, CSRFHeader, "wrong-csrf-token")
		alice.do("GET", api+"/session?token="+alice.cookie, nil)
		h.noteSecret("wrong-metrics-token")
		h.noteSecret("wrong-csrf-token")
		h.noteSecret("wrong-code-zzzz")
		// Cookies, CSRF tokens, two sets of recovery codes (with and without hyphens) and the rest.
		if len(h.secrets) < 40 {
			t.Fatalf("only %d secrets were collected", len(h.secrets))
		}
		scanLogs(t, h)
	})
}
