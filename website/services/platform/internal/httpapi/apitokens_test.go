package httpapi

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// token makes an API token as c and returns its secret and view.
func (c *client) token(body map[string]any) (string, apiTokenView) {
	c.h.t.Helper()
	r := c.do("POST", api+"/account/tokens", body)
	expect(c.h.t, r, http.StatusCreated, "")
	var out createdTokenView
	r.decode(c.h.t, &out)
	return out.Token, out.APIToken
}

func (c *client) site(name string) string {
	c.h.t.Helper()
	r := c.do("POST", api+"/sites", map[string]any{"name": name})
	expect(c.h.t, r, http.StatusCreated, "")
	var site siteDetailView
	r.decode(c.h.t, &site)
	return site.ID
}

func TestAPITokenLifecycle(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob := h.signUp("alice"), h.signUp("bob")
		alice.site("blog")
		bob.site("bobs")

		for _, tc := range []struct {
			body map[string]any
			code string
		}{
			{map[string]any{"name": "x", "scopes": []string{"deploy"}}, "sites-required"},
			{map[string]any{"name": "x", "sites": []string{}, "scopes": []string{"deploy"}}, "sites-required"},
			{map[string]any{"name": "x", "sites": []string{"bobs"}, "scopes": []string{"deploy"}}, "unknown-site"},
			{map[string]any{"name": "x", "sites": []string{"blog"}, "allSites": true, "scopes": []string{"deploy"}}, "bad-request"},
			{map[string]any{"name": "x", "sites": []string{"blog"}, "scopes": []string{"admin"}}, "bad-request"},
			{map[string]any{"name": "x", "sites": []string{"blog"}, "scopes": []string{"deploy", "deploy"}}, "bad-request"},
			{map[string]any{"name": "x", "sites": []string{"blog"}, "scopes": []string{}}, "bad-request"},
			{map[string]any{"name": "", "sites": []string{"blog"}, "scopes": []string{"deploy"}}, "bad-request"},
			{map[string]any{"name": "x", "sites": []string{"blog"}, "scopes": []string{"deploy"}, "expiresInDays": 400}, "bad-request"},
		} {
			r := alice.do("POST", api+"/account/tokens", tc.body)
			if r.code() != tc.code {
				t.Errorf("%v: got %d %s, want %s", tc.body, r.status, r.body, tc.code)
			}
		}
		// Scope refusals name every scope there is.
		for _, scopes := range [][]string{{"admin"}, {"projects:write", "projects:write"}} {
			r := alice.do("POST", api+"/account/tokens", map[string]any{"name": "x", "sites": []string{"blog"}, "scopes": scopes})
			if !strings.Contains(string(r.body), "Scopes are deploy, promote, projects:read, projects:write, each at most once.") {
				t.Errorf("%v: %s", scopes, r.body)
			}
		}

		secret, view := alice.token(map[string]any{"name": "laptop", "sites": []string{"blog", "blog"},
			"scopes": []string{"deploy", "projects:read", "projects:write"}, "expiresInDays": 30})
		if !strings.HasPrefix(secret, "pbt_"+view.ID+"_") || len(secret) != 56 {
			t.Fatalf("token %q for %+v", secret, view)
		}
		if !slices.Equal(view.Sites, []string{"blog"}) || !slices.Equal(view.Scopes, []string{"deploy", "projects:read", "projects:write"}) ||
			view.AllSites || !view.ExpiresAt.Equal(h.clock.now().Add(30*24*time.Hour)) {
			t.Fatalf("view %+v", view)
		}
		// Listed, but never with its secret.
		r := alice.do("GET", api+"/account/tokens", nil)
		expect(t, r, http.StatusOK, "")
		if strings.Contains(string(r.body), secret[len("pbt_")+9:]) || !strings.Contains(string(r.body), view.ID) {
			t.Fatalf("list %s", r.body)
		}

		// The bearer acts for alice: whoami, with no Origin and no CSRF token.
		cli := h.bearer(secret)
		r = cli.do("GET", api+"/session", nil)
		expect(t, r, http.StatusOK, "")
		var who tokenSessionView
		r.decode(t, &who)
		if who.User.Username != "alice" || who.Token.ID != view.ID || who.Token.LastUsedAt == nil {
			t.Fatalf("whoami %s", r.body)
		}
		// A cookie sent beside the bearer is ignored: this is bob's cookie, and the answer is alice's.
		cli.cookie = bob.cookie
		r = cli.do("GET", api+"/session", nil)
		r.decode(t, &who)
		if who.User.Username != "alice" {
			t.Fatalf("the cookie won: %s", r.body)
		}
		cli.cookie = ""

		// Session-only routes refuse it; sudo cannot be reached with a token either.
		expect(t, cli.do("GET", api+"/account", nil), http.StatusForbidden, "token-not-allowed")
		expect(t, cli.do("POST", api+"/account/tokens", map[string]any{"name": "y", "allSites": true, "scopes": []string{"deploy"}}),
			http.StatusForbidden, "token-not-allowed")

		// Creating needs a recent passkey check.
		h.clock.advance(20 * time.Minute)
		expect(t, alice.do("POST", api+"/account/tokens", map[string]any{"name": "y", "allSites": true, "scopes": []string{"deploy"}}),
			http.StatusForbidden, "reauth-required")

		// Bob cannot revoke alice's token; alice can; then it stops working.
		expect(t, bob.do("DELETE", api+"/account/tokens/"+view.ID, nil), http.StatusNotFound, "not-found")
		expect(t, alice.do("DELETE", api+"/account/tokens/"+view.ID, nil), http.StatusNoContent, "")
		expect(t, cli.do("GET", api+"/session", nil), http.StatusUnauthorized, "invalid-token")
		scanLogs(t, h)
	})
}

func TestAPITokenEndsAndLimits(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Limits.MaxAPITokens = 3 })
	alice := h.signUp("alice")
	body := map[string]any{"name": "t", "allSites": true, "scopes": []string{"projects:read"}, "expiresInDays": 1}
	first, _ := alice.token(body)
	alice.token(body)
	alice.token(body)
	expect(t, alice.do("POST", api+"/account/tokens", body), http.StatusForbidden, "quota-exceeded")

	// pb logout: the token revokes itself; a session cannot use that route.
	expect(t, alice.do("DELETE", api+"/account/tokens/current", nil), http.StatusForbidden, "token-required")
	expect(t, h.bearer(first).do("DELETE", api+"/account/tokens/current", nil), http.StatusNoContent, "")
	expect(t, h.bearer(first).do("GET", api+"/session", nil), http.StatusUnauthorized, "invalid-token")

	// Malformed and wrong secrets are refused alike.
	second, view := alice.token(map[string]any{"name": "t", "allSites": true, "scopes": []string{"projects:read"}})
	for _, bad := range []string{"pbt_", "pbt_" + view.ID + "_" + strings.Repeat("A", 43), second + "A", second[:13] + strings.Repeat("B", 43)} {
		h.noteSecret(bad)
		expect(t, h.bearer(bad).do("GET", api+"/projects", nil), http.StatusUnauthorized, "invalid-token")
	}
	expect(t, h.bearer(second).do("GET", api+"/projects", nil), http.StatusOK, "")

	// Expired tokens stop working (and no longer count against the quota).
	h.clock.advance(25 * time.Hour)
	expect(t, h.bearer(second).do("GET", api+"/projects", nil), http.StatusOK, "")
	h.clock.advance(90 * 24 * time.Hour)
	expect(t, h.bearer(second).do("GET", api+"/projects", nil), http.StatusUnauthorized, "invalid-token")

	// A disabled account's tokens stop working.
	expect(t, alice.login(), http.StatusOK, "")
	third, _ := alice.token(body)
	if err := h.store.DisableUser(ctxT, alice.user.ID, h.clock.now()); err != nil {
		t.Fatal(err)
	}
	expect(t, h.bearer(third).do("GET", api+"/projects", nil), http.StatusUnauthorized, "invalid-token")
	scanLogs(t, h)
}

func TestAPITokenSiteScope(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		blogID, docsID := alice.site("blog"), alice.site("docs")
		doc := corpusDocument(t, "valid/empty.json")
		mk := func(name, siteID string) string {
			body := map[string]any{"name": name, "document": doc}
			if siteID != "" {
				body["siteId"] = siteID
			}
			r := alice.do("POST", api+"/projects", body)
			expect(t, r, http.StatusCreated, "")
			var out createdProjectView
			r.decode(t, &out)
			return out.Project.ID
		}
		inBlog, inDocs, loose := mk("in blog", blogID), mk("in docs", docsID), mk("no site", "")

		blogOnly, _ := alice.token(map[string]any{"name": "b", "sites": []string{"blog"}, "scopes": []string{"projects:read"}})
		everything, _ := alice.token(map[string]any{"name": "a", "allSites": true, "scopes": []string{"projects:read"}})
		listed := func(secret, path string) []string {
			r := h.bearer(secret).do("GET", api+path, nil)
			expect(t, r, http.StatusOK, "")
			var out struct {
				Items []struct {
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"items"`
			}
			r.decode(t, &out)
			var names []string
			for _, it := range out.Items {
				names = append(names, it.Name)
			}
			slices.Sort(names)
			return names
		}
		if got := listed(blogOnly, "/projects"); !slices.Equal(got, []string{"in blog"}) {
			t.Errorf("blog token lists %v", got)
		}
		if got := listed(everything, "/projects"); !slices.Equal(got, []string{"in blog", "in docs", "no site"}) {
			t.Errorf("all-sites token lists %v", got)
		}
		if got := listed(blogOnly, "/sites"); !slices.Equal(got, []string{"blog"}) {
			t.Errorf("blog token lists sites %v", got)
		}
		expect(t, h.bearer(blogOnly).do("GET", api+"/projects/"+inBlog, nil), http.StatusOK, "")
		expect(t, h.bearer(blogOnly).do("GET", api+"/projects/"+inDocs, nil), http.StatusNotFound, "not-found")
		expect(t, h.bearer(blogOnly).do("GET", api+"/projects/"+loose, nil), http.StatusNotFound, "not-found")
		expect(t, h.bearer(everything).do("GET", api+"/projects/"+loose, nil), http.StatusOK, "")
		// projects:read does not write.
		expect(t, h.bearer(everything).do("PATCH", api+"/projects/"+inBlog, map[string]any{"name": "x"}), http.StatusForbidden,
			"token-not-allowed")

		// A site a token names that is deleted leaves the token with nothing.
		expect(t, alice.do("DELETE", api+"/sites/blog", nil), http.StatusNoContent, "")
		if got := listed(blogOnly, "/projects"); len(got) != 0 {
			t.Errorf("after the site's deletion the token lists %v", got)
		}
	})
}

// cliClient is a CLI at an address of its own, with no credentials.
func (h *harness) cliClient() *client {
	c := h.anonymous()
	c.cli = true
	return c
}

// poll polls a CLI login once.
func (c *client) poll(deviceCode string) response {
	return c.do("POST", api+"/cli/login/poll", map[string]any{"deviceCode": deviceCode})
}

// cliLogin starts a `pb login` as a CLI client.
func (h *harness) cliLogin(name string) (*client, cliLoginView) {
	h.t.Helper()
	c := h.cliClient()
	r := c.do("POST", api+"/cli/login", map[string]any{"name": name})
	expect(h.t, r, http.StatusOK, "")
	var out cliLoginView
	r.decode(h.t, &out)
	return c, out
}

func TestCLILoginFlow(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		alice.site("blog")
		cli, login := h.cliLogin("work laptop")
		if login.Interval != 5 || login.ExpiresIn != 600 || len(login.UserCode) != 9 ||
			login.VerificationURL != testOrigin+"/?cli-login="+login.UserCode {
			t.Fatalf("login %+v", login)
		}
		poll := func() response { return cli.poll(login.DeviceCode) }
		expect(t, poll(), http.StatusPreconditionRequired, "authorization-pending")
		// Faster than the interval: slow down.
		expect(t, poll(), http.StatusTooManyRequests, "slow-down")
		h.clock.advance(5 * time.Second)
		expect(t, poll(), http.StatusPreconditionRequired, "authorization-pending")

		// The approval screen finds it by its code, in any case and without the hyphen.
		code := strings.ToLower(strings.ReplaceAll(login.UserCode, "-", ""))
		r := alice.do("GET", api+"/cli/login/"+code, nil)
		expect(t, r, http.StatusOK, "")
		var pending pendingLoginView
		r.decode(t, &pending)
		if pending.Name != "work laptop" || pending.UserCode != login.UserCode || pending.IPPrefix == "" {
			t.Fatalf("pending %s", r.body)
		}
		expect(t, alice.do("GET", api+"/cli/login/BBBB-BBBB", nil), http.StatusNotFound, "not-found")
		expect(t, alice.do("POST", api+"/cli/login/approve", map[string]any{"userCode": code, "scopes": []string{"deploy"}}),
			http.StatusUnprocessableEntity, "sites-required")
		expect(t, alice.do("POST", api+"/cli/login/approve", map[string]any{"userCode": code, "sites": []string{"blog"},
			"scopes": []string{"deploy", "promote", "projects:write"}}), http.StatusNoContent, "")
		// Approved once only.
		expect(t, alice.do("POST", api+"/cli/login/approve", map[string]any{"userCode": code, "sites": []string{"blog"},
			"scopes": []string{"deploy"}}), http.StatusNotFound, "not-found")

		h.clock.advance(5 * time.Second)
		r = poll()
		expect(t, r, http.StatusOK, "")
		var got cliTokenView
		r.decode(t, &got)
		if got.User.Username != "alice" || got.APIToken.Name != "work laptop" || !slices.Equal(got.APIToken.Sites, []string{"blog"}) ||
			!slices.Equal(got.APIToken.Scopes, []string{"deploy", "promote", "projects:write"}) {
			t.Fatalf("poll %s", r.body)
		}
		expect(t, h.bearer(got.Token).do("GET", api+"/session", nil), http.StatusOK, "")
		// The login is used up.
		h.clock.advance(5 * time.Second)
		expect(t, poll(), http.StatusGone, "expired-token")

		// Denied.
		cli2, login2 := h.cliLogin("phished")
		expect(t, alice.do("POST", api+"/cli/login/approve", map[string]any{"userCode": login2.UserCode, "deny": true}),
			http.StatusNoContent, "")
		expect(t, cli2.poll(login2.DeviceCode), http.StatusForbidden, "access-denied")

		// Expired.
		cli3, login3 := h.cliLogin("slow")
		h.clock.advance(11 * time.Minute)
		expect(t, cli3.poll(login3.DeviceCode), http.StatusGone, "expired-token")
		expect(t, alice.do("GET", api+"/cli/login/"+login3.UserCode, nil), http.StatusNotFound, "not-found")
		// An unknown device code.
		expect(t, cli3.poll("x"), http.StatusGone, "expired-token")
		scanLogs(t, h)
	})
}

func TestCLILoginLosesItsSites(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice, bob := h.signUp("alice"), h.signUp("bob")
	alice.site("blog")
	expect(t, alice.do("PUT", api+"/sites/blog/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
	cli, login := h.cliLogin("ci")
	expect(t, bob.do("POST", api+"/cli/login/approve", map[string]any{"userCode": login.UserCode, "sites": []string{"blog"},
		"scopes": []string{"deploy"}}), http.StatusNoContent, "")
	// Bob leaves the site before the CLI polls: the login fails, and ends.
	expect(t, alice.do("DELETE", api+"/sites/blog/members/bob", nil), http.StatusNoContent, "")
	poll := func() response { return cli.poll(login.DeviceCode) }
	expect(t, poll(), http.StatusForbidden, "access-denied")
	h.clock.advance(5 * time.Second)
	expect(t, poll(), http.StatusGone, "expired-token")
}

func TestCLILoginRateLimits(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) {
		c.Limits.CLILoginPerIP = config.Rate{N: 2, Per: time.Hour}
	})
	c := h.cliClient()
	for i := range 3 {
		r := c.do("POST", api+"/cli/login", map[string]any{"name": "x"})
		if i < 2 {
			expect(t, r, http.StatusOK, "")
		} else {
			expect(t, r, http.StatusTooManyRequests, "rate-limited")
		}
	}
	// The browser's CSRF rules still hold for the browser's routes.
	expect(t, c.do("POST", api+"/auth/login/begin", map[string]any{}), http.StatusForbidden, "csrf-failed")
}

// User codes cannot be guessed: 30 lookups or answers an hour, per address and
// per user, found or not (RFC 8628, section 5.1).
func TestCLILoginCodeGuessing(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice := h.signUp("alice")
	for i := range 30 {
		expect(t, alice.do("GET", api+"/cli/login/BBBB-BBB"+string(rune('B'+i%20)), nil), http.StatusNotFound, "not-found")
	}
	expect(t, alice.do("GET", api+"/cli/login/BBBB-BBBB", nil), http.StatusTooManyRequests, "rate-limited")
	expect(t, alice.do("POST", api+"/cli/login/approve", map[string]any{"userCode": "BBBB-BBBB", "deny": true}),
		http.StatusTooManyRequests, "rate-limited")
	// The same account from another address is still limited: the user's bucket.
	other := h.anonymous()
	other.cookie, other.csrf = alice.cookie, alice.csrf
	expect(t, other.do("GET", api+"/cli/login/BBBB-BBBB", nil), http.StatusTooManyRequests, "rate-limited")
	// Another account at a fresh address is not.
	expect(t, h.signUp("bob").do("GET", api+"/cli/login/BBBB-BBBB", nil), http.StatusNotFound, "not-found")
}

// Polls racing each other on one device code: at most one passes the interval.
func TestCLILoginPollRace(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	_, login := h.cliLogin("racer")
	codes := make([]string, 8)
	clients := make([]*client, len(codes))
	for i := range clients {
		clients[i] = h.cliClient()
	}
	var wg sync.WaitGroup
	for i, c := range clients {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = c.poll(login.DeviceCode).code()
		}()
	}
	wg.Wait()
	if strings.Count(strings.Join(codes, " "), "authorization-pending") != 1 {
		t.Fatalf("codes %v", codes)
	}
}

// verifier checks tokens with the keys pb-api publishes.
func verifier(t *testing.T, h *harness, audience string) *tokens.Verifier {
	t.Helper()
	r := h.anonymous().do("GET", api+"/deploy-keys", nil)
	expect(t, r, http.StatusOK, "")
	var out list[tokens.PublicKey]
	r.decode(t, &out)
	data, _ := json.Marshal(out.Items)
	keys, err := tokens.ParseKeys(data)
	if err != nil {
		t.Fatal(err)
	}
	return &tokens.Verifier{Keys: keys, Audience: audience, Now: h.clock.now}
}

func issue(t *testing.T, c *client, path string, body map[string]any) (issuedTokenView, response) {
	t.Helper()
	r := c.do("POST", api+path, body)
	var out issuedTokenView
	if r.status == http.StatusCreated {
		r.decode(t, &out)
	}
	return out, r
}

func TestDeployTokens(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, bob := h.signUp("alice"), h.signUp("bob")
		siteID := alice.site("blog")
		expect(t, alice.do("PUT", api+"/sites/blog/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
		host := verifier(t, h, tokens.AudienceHost)

		check := func(tok issuedTokenView, r response, act ...string) tokens.Claims {
			t.Helper()
			expect(t, r, http.StatusCreated, "")
			c, err := host.Verify(tok.Token)
			if err != nil {
				t.Fatal(err)
			}
			if c.Site != "blog" || !slices.Equal(c.Act, act) || c.Exp-c.Iat != 900 || tok.HostURL != testHostURL ||
				!tok.ExpiresAt.Equal(time.Unix(c.Exp, 0)) {
				t.Fatalf("claims %+v, answer %+v", c, tok)
			}
			return c
		}
		tok, r := issue(t, bob, "/sites/blog/deploy-tokens", map[string]any{})
		if c := check(tok, r, "read", "deploy"); c.Sub != bob.user.ID {
			t.Errorf("sub %s", c.Sub)
		}
		tok, r = issue(t, bob, "/sites/blog/deploy-tokens", map[string]any{"access": "read"})
		check(tok, r, "read")
		tok, r = issue(t, bob, "/sites/blog/deploy-tokens", map[string]any{"access": "deploy"})
		check(tok, r, "read", "deploy")
		// Production is for owners.
		_, r = issue(t, bob, "/sites/blog/deploy-tokens", map[string]any{"production": true})
		expect(t, r, http.StatusForbidden, "forbidden")
		tok, r = issue(t, alice, "/sites/blog/deploy-tokens", map[string]any{"production": true})
		check(tok, r, "read", "deploy", "promote")
		tok, r = issue(t, alice, "/sites/blog/deploy-tokens", map[string]any{"access": "production", "production": true})
		check(tok, r, "read", "deploy", "promote")
		for _, bad := range []map[string]any{{"access": "admin"}, {"access": "read", "production": true}, {"revisionId": "rev_x"},
			{"extra": 1}} {
			_, r = issue(t, alice, "/sites/blog/deploy-tokens", bad)
			expect(t, r, http.StatusBadRequest, "bad-request")
		}

		// From an API token: production needs its promote scope as well as the owner role.
		deployOnly, _ := alice.token(map[string]any{"name": "d", "sites": []string{"blog"}, "scopes": []string{"deploy"}})
		promote, _ := alice.token(map[string]any{"name": "p", "sites": []string{"blog"}, "scopes": []string{"deploy", "promote"}})
		_, r = issue(t, h.bearer(deployOnly), "/sites/blog/deploy-tokens", map[string]any{"access": "production"})
		expect(t, r, http.StatusForbidden, "forbidden")
		tok, r = issue(t, h.bearer(deployOnly), "/sites/blog/deploy-tokens", map[string]any{})
		check(tok, r, "read", "deploy")
		tok, r = issue(t, h.bearer(promote), "/sites/blog/deploy-tokens", map[string]any{"production": true})
		check(tok, r, "read", "deploy", "promote")
		// Bob's token with promote is still not an owner's.
		bobPromote, _ := bob.token(map[string]any{"name": "p", "sites": []string{"blog"}, "scopes": []string{"deploy", "promote"}})
		_, r = issue(t, h.bearer(bobPromote), "/sites/blog/deploy-tokens", map[string]any{"production": true})
		expect(t, r, http.StatusForbidden, "forbidden")

		// A project and revision: the revision goes in the token; a project elsewhere is not found.
		doc := corpusDocument(t, "valid/empty.json")
		r = alice.do("POST", api+"/projects", map[string]any{"name": "P", "siteId": siteID, "document": doc})
		expect(t, r, http.StatusCreated, "")
		var created createdProjectView
		r.decode(t, &created)
		tok, r = issue(t, alice, "/sites/blog/deploy-tokens", map[string]any{"projectId": created.Project.ID,
			"revisionId": created.Revision.ID})
		if c := check(tok, r, "read", "deploy"); c.Rev != created.Revision.ID {
			t.Errorf("rev %q", c.Rev)
		}
		loose, _ := alice.createProject("loose", doc)
		_, r = issue(t, alice, "/sites/blog/deploy-tokens", map[string]any{"projectId": loose})
		expect(t, r, http.StatusNotFound, "not-found")
		_, r = issue(t, alice, "/sites/blog/deploy-tokens", map[string]any{"projectId": created.Project.ID,
			"revisionId": "rev_aaaaaaaaaaaaaaaaaaaaaaaaaa"})
		expect(t, r, http.StatusNotFound, "not-found")

		// Uploads: pb-assets' audience, the user's quota.
		up, r := issue(t, h.bearer(deployOnly), "/upload-tokens", map[string]any{})
		expect(t, r, http.StatusCreated, "")
		uc, err := verifier(t, h, tokens.AudienceAssets).Verify(up.Token)
		if err != nil || uc.Site != "" || !slices.Equal(uc.Act, []string{"upload"}) || uc.QB != config.DefaultLimits().QuotaBytes ||
			uc.Sub != alice.user.ID || up.AssetsURL != testAssetsURL {
			t.Fatalf("upload claims %+v %v %+v", uc, err, up)
		}
		if strings.Count(h.logs.String(), `"kind":"deploy-token-production"`) != 3 {
			t.Errorf("production tokens are not audited")
		}
		scanLogs(t, h)
	})
}

func TestDeployTokenLimitsAndConfiguration(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) {
		c.Limits.DeployTokensPerUser = config.Rate{N: 2, Per: time.Hour}
	})
	alice := h.signUp("alice")
	alice.site("blog")
	for i := range 3 {
		_, r := issue(t, alice, "/sites/blog/deploy-tokens", map[string]any{})
		if i < 2 {
			expect(t, r, http.StatusCreated, "")
		} else {
			expect(t, r, http.StatusTooManyRequests, "rate-limited")
		}
	}

	off := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Signer = nil })
	bob := off.signUp("bob")
	bob.site("blog")
	_, r := issue(t, bob, "/sites/blog/deploy-tokens", map[string]any{})
	expect(t, r, http.StatusServiceUnavailable, "not-configured")
	_, r = issue(t, bob, "/upload-tokens", map[string]any{})
	expect(t, r, http.StatusServiceUnavailable, "not-configured")
	r = bob.do("GET", api+"/deploy-keys", nil)
	expect(t, r, http.StatusOK, "")
	if !strings.Contains(string(r.body), `"items":[]`) {
		t.Errorf("keys without a signer: %s", r.body)
	}

	// The published keys of a rotation follow the active one, and verify their tokens.
	next := tokens.NewSigner(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, ed25519.SeedSize)))
	rotating := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.PublishKeys = []tokens.PublicKey{next.PublicKey()} })
	r = rotating.anonymous().do("GET", api+"/deploy-keys", nil)
	var keys list[tokens.PublicKey]
	r.decode(t, &keys)
	if len(keys.Items) != 2 || keys.Items[0] != testSigner.PublicKey() || keys.Items[1] != next.PublicKey() {
		t.Errorf("keys while rotating: %s", r.body)
	}
	now := rotating.clock.now().Unix()
	signed, _ := next.Sign(tokens.Claims{Iss: tokens.Issuer, Aud: tokens.AudienceHost, Sub: "usr_a", Site: "blog",
		Act: []string{tokens.ActDeploy}, Iat: now, Nbf: now, Exp: now + 60, Jti: tokens.NewJTI()})
	if _, err := verifier(t, rotating, tokens.AudienceHost).Verify(signed); err != nil {
		t.Errorf("a token of the published key: %v", err)
	}

	noHost := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.HostURL = "" })
	carol := noHost.signUp("carol")
	carol.site("blog")
	_, r = issue(t, carol, "/sites/blog/deploy-tokens", map[string]any{})
	expect(t, r, http.StatusServiceUnavailable, "not-configured")
}

func TestAPITokenParsing(t *testing.T) {
	token, id, hash := auth.NewAPIToken()
	gotID, secret, ok := auth.ParseAPIToken(token)
	if !ok || gotID != id || string(auth.HashToken(secret)) != string(hash) {
		t.Fatal("round trip")
	}
	for _, bad := range []string{"", token[:20], "pbx_" + token[4:], token[:12] + "-" + token[13:], "pbt_ABCDEFGH_" + token[13:]} {
		if _, _, ok := auth.ParseAPIToken(bad); ok {
			t.Errorf("parsed %q", bad)
		}
	}
	if _, ok := auth.BearerAPIToken("Bearer metrics-token"); ok {
		t.Error("a metrics token is not an API token")
	}
	if c := auth.NewUserCode(); auth.NormalizeUserCode(strings.ToLower(auth.FormatUserCode(c))) != c {
		t.Errorf("user code %q", c)
	}
	for _, bad := range []string{"", "AAAA-AAAA", "BCDF-GHJ", "BCDF-GHJK-L"} {
		if auth.NormalizeUserCode(bad) != "" {
			t.Errorf("normalized %q", bad)
		}
	}
	if auth.FormatUserCode("ABC") != "ABC" {
		t.Error("format")
	}
}
