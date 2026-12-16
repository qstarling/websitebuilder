package httpapi

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth/softauthn"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/docschema"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

const (
	testOrigin    = "https://builder.example.com"
	testHostURL   = "https://deploy.example-sites.net"
	testAssetsURL = "https://assets.example.com"
)

// testSigner signs the harness's deploy and upload tokens with a fixed key.
var testSigner = tokens.NewSigner(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{9}, ed25519.SeedSize)))

// testClock is a clock tests move by hand.
type testClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *testClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *testClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// syncBuffer collects log output from concurrent requests.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// harness is a server on a fresh store, driven in process.
type harness struct {
	t     testing.TB
	srv   *Server
	store storetest.TestStore
	clock *testClock
	logs  *syncBuffer
	dns   *fakeDNS
	// clients counts the clients made, each given its own IP.
	clients int
	// secrets are every token, cookie and code the tests have seen, which
	// must never reach the log.
	secretsMu sync.Mutex
	secrets   map[string]bool
}

// noteSecret records a value that must not be logged.
func (h *harness) noteSecret(s string) {
	if s == "" {
		return
	}
	h.secretsMu.Lock()
	defer h.secretsMu.Unlock()
	h.secrets[s] = true
}

// noteSecrets records the secrets a response hands out.
func (h *harness) noteSecrets(body []byte) {
	var out struct {
		CSRFToken     string   `json:"csrfToken"`
		RecoveryCodes []string `json:"recoveryCodes"`
		Token         string   `json:"token"`
		DeviceCode    string   `json:"deviceCode"`
	}
	if json.Unmarshal(body, &out) != nil {
		return
	}
	h.noteSecret(out.CSRFToken)
	h.noteSecret(out.Token)
	h.noteSecret(out.DeviceCode)
	for _, c := range out.RecoveryCodes {
		h.noteSecret(c)
		h.noteSecret(strings.ReplaceAll(c, "-", ""))
	}
}

var ctxT = context.Background()

// each runs fn against a harness on every store.
func each(t *testing.T, fn func(t *testing.T, h *harness)) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		fn(t, newHarness(t, open(t), nil))
	})
}

func newHarness(t testing.TB, st storetest.TestStore, edit func(*Config)) *harness {
	t.Helper()
	clock := &testClock{t: time.Date(2026, 11, 2, 10, 0, 0, 0, time.UTC)}
	logs := &syncBuffer{}
	validator, err := docschema.New(docschema.Options{})
	if err != nil {
		t.Fatal(err)
	}
	passkeys, err := auth.NewPasskeys(auth.PasskeyConfig{RPID: "example.com", RPName: "Test", Origins: []string{testOrigin}})
	if err != nil {
		t.Fatal(err)
	}
	dns := &fakeDNS{records: map[string][]string{}}
	cfg := Config{
		Resolver: dns, HostToken: testHostToken, DomainTarget: DomainTarget{CNAME: "sites.example-host.net"},
		DomainPolicy: &domains.Policy{
			PlatformHosts: []string{"builder.example.com", "example-sites.net", "deploy.example-sites.net", "assets.example.com"},
			EditorHost:    "builder.example.com",
		},
		Signer: testSigner, HostURL: testHostURL, AssetsURL: testAssetsURL,
		Store: st, Validator: validator, Passkeys: passkeys, Secret: bytes.Repeat([]byte{7}, 32),
		PublicURL: testOrigin, AllowedOrigins: []string{testOrigin}, CookieSecure: true, Signup: config.SignupOpen,
		Limits: config.DefaultLimits(), MetricsToken: "metrics-token-for-tests",
		Logger: slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})), Now: clock.now,
	}
	if edit != nil {
		edit(&cfg)
	}
	srv, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{t: t, srv: srv, store: st, clock: clock, logs: logs, dns: dns, secrets: map[string]bool{}}
	h.noteSecret(cfg.MetricsToken)
	h.noteSecret(cfg.HostToken)
	h.noteSecret(hex.EncodeToString(cfg.Secret))
	h.noteSecret(base64.StdEncoding.EncodeToString(cfg.Secret))
	return h
}

// client is a browser: an authenticator, a session cookie and its CSRF token.
type client struct {
	h      *harness
	authn  *softauthn.Authenticator
	ip     string
	cookie string
	csrf   string
	user   userView
	codes  []string
	// header is added to every request.
	header http.Header
	// cli clients are not browsers: they send no Origin or Sec-Fetch-Site.
	cli bool
}

// bearer is a CLI client using an API token.
func (h *harness) bearer(token string) *client {
	c := h.anonymous()
	c.cli = true
	c.header.Set("Authorization", "Bearer "+token)
	return c
}

// anonymous is a new browser at an address of its own, so tests do not
// share per-IP rate limits unless they mean to.
func (h *harness) anonymous() *client {
	h.clients++
	ip := "10.0." + strconv.Itoa(h.clients/250) + "." + strconv.Itoa(1+h.clients%250)
	return &client{h: h, authn: softauthn.New(testOrigin), ip: ip, header: http.Header{}}
}

type response struct {
	status int
	header http.Header
	body   []byte
}

func (r response) decode(t testing.TB, dst any) {
	t.Helper()
	if err := json.Unmarshal(r.body, dst); err != nil {
		t.Fatalf("decode %s: %v", r.body, err)
	}
}

func (r response) code() string {
	var e struct {
		Error struct{ Code string } `json:"error"`
	}
	_ = json.Unmarshal(r.body, &e)
	return e.Error.Code
}

// expectSignedOut checks that c has no session (or that the one it had is
// over): GET /session answers 200 with no user.
func expectSignedOut(t testing.TB, c *client) {
	t.Helper()
	r := c.do("GET", api+"/session", nil)
	expect(t, r, http.StatusOK, "")
	var v signedOutView
	r.decode(t, &v)
	if v.User != nil || v.SignupMode == "" {
		t.Errorf("signed-out session %s", r.body)
	}
}

// do sends a request as the client. A body that is not []byte is sent as JSON.
func (c *client) do(method, path string, body any, extra ...string) response {
	c.h.t.Helper()
	var reader io.Reader
	switch b := body.(type) {
	case nil:
	case []byte:
		reader = bytes.NewReader(b)
	default:
		data, err := json.Marshal(b)
		if err != nil {
			c.h.t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req := httptest.NewRequest(method, "https://builder.example.com"+path, reader)
	req.RemoteAddr = c.ip + ":5555"
	if !c.cli {
		req.Header.Set("Origin", testOrigin)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.csrf != "" {
		req.Header.Set(CSRFHeader, c.csrf)
	}
	if c.cookie != "" {
		req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: c.cookie})
	}
	for k, vs := range c.header {
		req.Header[k] = vs
	}
	// Each extra header replaces the default; naming one again adds a line.
	set := map[string]bool{}
	for i := 0; i+1 < len(extra); i += 2 {
		switch {
		case extra[i+1] == "":
			req.Header.Del(extra[i])
		case set[extra[i]]:
			req.Header.Add(extra[i], extra[i+1])
		default:
			req.Header.Set(extra[i], extra[i+1])
		}
		set[extra[i]] = true
	}
	rec := httptest.NewRecorder()
	c.h.srv.ServeHTTP(rec, req)
	res := rec.Result()
	for _, ck := range res.Cookies() {
		if ck.Name == auth.CookieName {
			c.cookie = ck.Value
			if ck.MaxAge < 0 {
				c.cookie = ""
			}
		}
	}
	c.h.noteSecret(c.cookie)
	c.h.noteSecrets(rec.Body.Bytes())
	return response{status: rec.Code, header: rec.Header(), body: rec.Body.Bytes()}
}

func expect(t testing.TB, r response, status int, code string) {
	t.Helper()
	if r.status != status || (code != "" && r.code() != code) {
		t.Fatalf("got %d %s, want %d %s", r.status, r.body, status, code)
	}
}

// ceremony runs a begin request and returns the ceremony ID and options JSON.
func (c *client) ceremony(path string, body any) (string, []byte) {
	c.h.t.Helper()
	r := c.do("POST", path, body)
	expect(c.h.t, r, http.StatusOK, "")
	var out struct {
		CeremonyID string          `json:"ceremonyId"`
		Options    json.RawMessage `json:"options"`
	}
	r.decode(c.h.t, &out)
	return out.CeremonyID, out.Options
}

// register signs a new account up with a new passkey, as the client.
func (c *client) register(username string, extra map[string]any) response {
	c.h.t.Helper()
	body := map[string]any{"username": username, "displayName": "User " + username}
	for k, v := range extra {
		body[k] = v
	}
	id, opts := c.ceremony(api+"/auth/register/begin", body)
	cred, err := c.authn.Create(opts)
	if err != nil {
		c.h.t.Fatal(err)
	}
	r := c.do("POST", api+"/auth/register/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)})
	if r.status == http.StatusCreated {
		var out registeredView
		r.decode(c.h.t, &out)
		c.user, c.csrf, c.codes = out.User, out.CSRFToken, out.RecoveryCodes
	}
	return r
}

// signUp is a new signed-in user.
func (h *harness) signUp(username string) *client {
	h.t.Helper()
	c := h.anonymous()
	expect(h.t, c.register(username, nil), http.StatusCreated, "")
	return c
}

// login signs the client in with its passkey.
func (c *client) login() response {
	c.h.t.Helper()
	id, opts := c.ceremony(api+"/auth/login/begin", map[string]any{})
	cred, err := c.authn.Get(opts)
	if err != nil {
		c.h.t.Fatal(err)
	}
	r := c.do("POST", api+"/auth/login/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)})
	if r.status == http.StatusOK {
		var out sessionView
		r.decode(c.h.t, &out)
		c.user, c.csrf = out.User, out.CSRFToken
	}
	return r
}

// reauth confirms the client with its passkey, refreshing sudo.
func (c *client) reauth() response {
	c.h.t.Helper()
	id, opts := c.ceremony(api+"/auth/reauth/begin", map[string]any{})
	cred, err := c.authn.Get(opts)
	if err != nil {
		c.h.t.Fatal(err)
	}
	r := c.do("POST", api+"/auth/reauth/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)})
	if r.status == http.StatusOK {
		var out sessionView
		r.decode(c.h.t, &out)
		c.csrf = out.CSRFToken
	}
	return r
}

// auditTargets are the targets of the audit events of a kind.
func (h *harness) auditTargets(kind string) []string {
	h.t.Helper()
	rows, err := h.store.DB().QueryContext(ctxT, "SELECT target FROM audit_events WHERE kind = '"+kind+"'")
	if err != nil {
		h.t.Fatal(err)
	}
	defer rows.Close()
	var targets []string
	for rows.Next() {
		var target string
		if err := rows.Scan(&target); err != nil {
			h.t.Fatal(err)
		}
		targets = append(targets, target)
	}
	if err := rows.Err(); err != nil {
		h.t.Fatal(err)
	}
	return targets
}

// createInvite stores an invite and returns its code.
func (h *harness) createInvite(code string, expires time.Time) {
	h.t.Helper()
	h.noteSecret(code)
	if err := h.store.CreateInvite(ctxT, store.Invite{CodeHash: HashInvite(code), ExpiresAt: expires}); err != nil {
		h.t.Fatal(err)
	}
}
