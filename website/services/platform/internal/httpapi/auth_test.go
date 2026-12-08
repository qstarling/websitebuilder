package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

func TestRegisterAndSession(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		anon := h.anonymous()
		expectSignedOut(t, anon)

		alice := h.anonymous()
		r := alice.register("alice", nil)
		expect(t, r, http.StatusCreated, "")
		if !alice.user.IsAdmin || len(alice.codes) != 10 || alice.cookie == "" || alice.csrf == "" {
			t.Fatalf("first user %+v, %d codes", alice.user, len(alice.codes))
		}
		cookie := r.header.Get("Set-Cookie")
		for _, attr := range []string{auth.CookieName + "=", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"} {
			if !strings.Contains(cookie, attr) {
				t.Errorf("cookie %q lacks %s", cookie, attr)
			}
		}
		var ses sessionView
		r = alice.do("GET", api+"/session", nil)
		expect(t, r, http.StatusOK, "")
		r.decode(t, &ses)
		if ses.User.Username != "alice" || ses.CSRFToken != alice.csrf || ses.Recovery || ses.AuthenticatedAt.IsZero() {
			t.Errorf("session %+v", ses)
		}

		bob := h.signUp("bob")
		if bob.user.IsAdmin {
			t.Error("the second user is an admin")
		}
		expect(t, h.anonymous().do("POST", api+"/auth/register/begin", map[string]any{"username": "bob", "displayName": "B"}),
			http.StatusConflict, "username-taken")
		for _, name := range []string{"B", "-bob", "a", strings.Repeat("a", 40), "bob_1"} {
			expect(t, h.anonymous().do("POST", api+"/auth/register/begin", map[string]any{"username": name, "displayName": "B"}),
				http.StatusBadRequest, "bad-request")
		}
		expect(t, h.anonymous().do("POST", api+"/auth/register/begin", map[string]any{"username": "carol", "displayName": "\x00"}),
			http.StatusBadRequest, "bad-request")
		expect(t, h.anonymous().do("POST", api+"/auth/register/begin", map[string]any{"username": "carol", "displayName": "C", "extra": 1}),
			http.StatusBadRequest, "bad-request")
	})
}

// signupMode is what GET /session tells a signed-out client about sign-up.
func signupMode(t *testing.T, c *client) string {
	t.Helper()
	var v signedOutView
	r := c.do("GET", api+"/session", nil)
	expect(t, r, http.StatusOK, "")
	r.decode(t, &v)
	return v.SignupMode
}

func TestSignupModes(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		for _, mode := range []string{config.SignupClosed, config.SignupInvite} {
			h := newHarness(t, open(t), func(c *Config) { c.Signup = mode })
			// The first account is always allowed, and the session says so to the editor.
			if got := signupMode(t, h.anonymous()); got != config.SignupOpen {
				t.Errorf("signup mode before any account: %q", got)
			}
			h.signUp("admin")
			if got := signupMode(t, h.anonymous()); got != mode {
				t.Errorf("signup mode: %q, want %q", got, mode)
			}
			body := map[string]any{"username": "late", "displayName": "Late"}
			want := map[string]string{config.SignupClosed: "signup-closed", config.SignupInvite: "invite-invalid"}[mode]
			expect(t, h.anonymous().do("POST", api+"/auth/register/begin", body), http.StatusForbidden, want)
			if mode != config.SignupInvite {
				continue
			}
			h.createInvite("good-invite", h.clock.now().Add(time.Hour))
			h.createInvite("old-invite", h.clock.now().Add(-time.Hour))
			expect(t, h.anonymous().do("POST", api+"/auth/register/begin",
				map[string]any{"username": "late", "displayName": "L", "invite": "old-invite"}), http.StatusForbidden, "invite-invalid")
			c := h.anonymous()
			expect(t, c.register("late", map[string]any{"invite": "good-invite"}), http.StatusCreated, "")
			// Used once, it is used up.
			expect(t, h.anonymous().do("POST", api+"/auth/register/begin",
				map[string]any{"username": "later", "displayName": "L", "invite": "good-invite"}), http.StatusForbidden, "invite-invalid")
		}
	})
}

func TestLoginLogout(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		first := alice.cookie
		expect(t, alice.login(), http.StatusOK, "")
		if alice.cookie == first || alice.user.Username != "alice" {
			t.Fatal("login did not mint a new session")
		}
		// The cookie that came with the login no longer works.
		stale := h.anonymous()
		stale.cookie = first
		expectSignedOut(t, stale)

		// A passkey the server does not know.
		mallory := h.anonymous()
		mallory.authn.Credentials = nil
		id, opts := mallory.ceremony(api+"/auth/login/begin", map[string]any{})
		other := h.anonymous()
		other.register("other", nil)
		cred, _ := other.authn.Get(opts)
		cred = []byte(strings.Replace(string(cred), `"signature":"`, `"signature":"AAAA`, 1))
		expect(t, mallory.do("POST", api+"/auth/login/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)}),
			http.StatusUnauthorized, "invalid-credential")

		r := alice.do("POST", api+"/auth/logout", map[string]any{})
		expect(t, r, http.StatusNoContent, "")
		if alice.cookie != "" {
			t.Error("logout did not clear the cookie")
		}
		expectSignedOut(t, alice)
	})
}

func TestCSRF(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		patch := map[string]any{"displayName": "A"}
		expect(t, alice.do("PATCH", api+"/account", patch, CSRFHeader, ""), http.StatusForbidden, "csrf-failed")
		expect(t, alice.do("PATCH", api+"/account", patch, CSRFHeader, alice.csrf+"x"), http.StatusForbidden, "csrf-failed")
		expect(t, alice.do("PATCH", api+"/account", patch, "Origin", "https://evil.example"), http.StatusForbidden, "csrf-failed")
		expect(t, alice.do("PATCH", api+"/account", patch, "Origin", ""), http.StatusForbidden, "csrf-failed")
		expect(t, alice.do("PATCH", api+"/account", patch, "Sec-Fetch-Site", "same-site"), http.StatusForbidden, "csrf-failed")
		expect(t, alice.do("PATCH", api+"/account", patch, "Content-Type", "text/plain"), http.StatusUnsupportedMediaType, "unsupported-media-type")
		expect(t, alice.do("PATCH", api+"/account", patch, "Content-Encoding", "gzip"), http.StatusUnsupportedMediaType, "unsupported-media-type")
		// Pre-session ceremonies need the origin too.
		expect(t, h.anonymous().do("POST", api+"/auth/login/begin", map[string]any{}, "Origin", "https://evil.example"),
			http.StatusForbidden, "csrf-failed")
		// Reads need no token.
		expect(t, alice.do("GET", api+"/account", nil, CSRFHeader, ""), http.StatusOK, "")
		expect(t, alice.do("PATCH", api+"/account", patch), http.StatusOK, "")
	})
}

func TestSudoAndPasskeys(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		var passkeys list[passkeyView]
		alice.do("GET", api+"/account/passkeys", nil).decode(t, &passkeys)
		if len(passkeys.Items) != 1 || passkeys.Items[0].Name != "Passkey" {
			t.Fatalf("passkeys %+v", passkeys)
		}
		only := passkeys.Items[0].ID
		expect(t, alice.do("DELETE", api+"/account/passkeys/"+only, nil), http.StatusConflict, "last-passkey")

		// After the sudo window, sensitive changes need a reauthentication.
		h.clock.advance(16 * time.Minute)
		expect(t, alice.do("POST", api+"/account/passkeys/begin", map[string]any{}), http.StatusForbidden, "reauth-required")
		expect(t, alice.do("POST", api+"/account/recovery-codes", map[string]any{}), http.StatusForbidden, "reauth-required")
		before := alice.cookie
		expect(t, alice.reauth(), http.StatusOK, "")
		if alice.cookie == before {
			t.Error("reauthentication did not rotate the session")
		}
		stale := h.anonymous()
		stale.cookie = before
		expectSignedOut(t, stale)

		// A second passkey, on another authenticator.
		id, opts := alice.ceremony(api+"/account/passkeys/begin", map[string]any{})
		phone := h.anonymous().authn
		cred, err := phone.Create(opts)
		if err != nil {
			t.Fatal(err)
		}
		r := alice.do("POST", api+"/account/passkeys/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred), "name": "Phone"})
		expect(t, r, http.StatusCreated, "")
		var added passkeyView
		r.decode(t, &added)
		// The same passkey again is refused (the authenticator itself would refuse, so it is replayed).
		id, opts = alice.ceremony(api+"/account/passkeys/begin", map[string]any{})
		dup, _ := phone.Reregister(phone.Credentials[0], opts)
		expect(t, alice.do("POST", api+"/account/passkeys/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(dup)}),
			http.StatusConflict, "passkey-exists")

		expect(t, alice.do("PATCH", api+"/account/passkeys/"+added.ID, map[string]any{"name": "My phone"}), http.StatusOK, "")
		expect(t, alice.do("PATCH", api+"/account/passkeys/AAAA", map[string]any{"name": "x"}), http.StatusNotFound, "not-found")
		expect(t, alice.do("DELETE", api+"/account/passkeys/"+only, nil), http.StatusNoContent, "")
		alice.do("GET", api+"/account/passkeys", nil).decode(t, &passkeys)
		if len(passkeys.Items) != 1 || passkeys.Items[0].Name != "My phone" {
			t.Errorf("passkeys %+v", passkeys)
		}
		// Bob cannot touch Alice's passkey: it is not his.
		bob := h.signUp("bob")
		expect(t, bob.do("DELETE", api+"/account/passkeys/"+added.ID, nil), http.StatusNotFound, "not-found")

		var codes struct{ RecoveryCodes []string }
		r = alice.do("POST", api+"/account/recovery-codes", map[string]any{})
		expect(t, r, http.StatusOK, "")
		r.decode(t, &codes)
		if len(codes.RecoveryCodes) != 10 || codes.RecoveryCodes[0] == alice.codes[0] {
			t.Errorf("codes %v", codes.RecoveryCodes)
		}
	})
}

func TestPasskeyQuota(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Limits.MaxPasskeys = 1 })
	alice := h.signUp("alice")
	expect(t, alice.do("POST", api+"/account/passkeys/begin", map[string]any{}), http.StatusForbidden, "quota-exceeded")
}

func TestRecovery(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		lost := h.anonymous() // a new device, without the passkey
		lost.ip = "203.0.113.5"
		wrong := map[string]any{"username": "alice", "code": "aaaa-aaaa-aaaa-aaaa"}
		r1 := lost.do("POST", api+"/auth/recover", wrong)
		expect(t, r1, http.StatusUnauthorized, "invalid-recovery")
		r2 := lost.do("POST", api+"/auth/recover", map[string]any{"username": "nobody", "code": alice.codes[0]})
		expect(t, r2, http.StatusUnauthorized, "invalid-recovery")
		if string(r1.body) != string(r2.body) {
			t.Errorf("the answers differ:\n%s\n%s", r1.body, r2.body)
		}

		r := lost.do("POST", api+"/auth/recover", map[string]any{"username": "Alice", "code": strings.ToUpper(alice.codes[0])})
		expect(t, r, http.StatusOK, "")
		var ses sessionView
		r.decode(t, &ses)
		lost.csrf = ses.CSRFToken
		if !ses.Recovery {
			t.Fatal("not a recovery session")
		}
		// A recovery session may only manage passkeys and codes.
		expect(t, lost.do("GET", api+"/account", nil), http.StatusForbidden, "forbidden")
		expect(t, lost.do("GET", api+"/account/sessions", nil), http.StatusForbidden, "forbidden")
		expect(t, lost.do("GET", api+"/account/passkeys", nil), http.StatusOK, "")
		id, opts := lost.ceremony(api+"/account/passkeys/begin", map[string]any{})
		cred, _ := lost.authn.Create(opts)
		expect(t, lost.do("POST", api+"/account/passkeys/finish", map[string]any{"ceremonyId": id, "credential": json.RawMessage(cred)}),
			http.StatusCreated, "")
		// The code is used up.
		expect(t, h.anonymous().do("POST", api+"/auth/recover", map[string]any{"username": "alice", "code": alice.codes[0]}),
			http.StatusUnauthorized, "invalid-recovery")
		// And the new passkey signs in.
		expect(t, lost.do("POST", api+"/auth/logout", map[string]any{}), http.StatusNoContent, "")
		expect(t, lost.login(), http.StatusOK, "")
	})
}

func TestSessionsList(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		laptop := h.signUp("alice")
		phone := &client{h: h, authn: laptop.authn, ip: "192.0.2.77", header: http.Header{}}
		expect(t, phone.login(), http.StatusOK, "")
		tablet := &client{h: h, authn: laptop.authn, ip: "192.0.2.78", header: http.Header{}}
		expect(t, tablet.login(), http.StatusOK, "")

		var sessions list[sessionListView]
		laptop.do("GET", api+"/account/sessions", nil).decode(t, &sessions)
		if len(sessions.Items) != 3 {
			t.Fatalf("%d sessions", len(sessions.Items))
		}
		var phoneID string
		var phoneSessions list[sessionListView]
		phone.do("GET", api+"/account/sessions", nil).decode(t, &phoneSessions)
		for _, s := range phoneSessions.Items {
			if s.Current {
				phoneID = s.ID
			}
		}
		expect(t, laptop.do("DELETE", api+"/account/sessions/"+phoneID, nil), http.StatusNoContent, "")
		expectSignedOut(t, phone)
		expect(t, laptop.do("DELETE", api+"/account/sessions/"+phoneID, nil), http.StatusNotFound, "not-found")
		expect(t, laptop.do("DELETE", api+"/account/sessions", nil), http.StatusBadRequest, "bad-request")
		expect(t, laptop.do("DELETE", api+"/account/sessions?others=1", nil), http.StatusNoContent, "")
		expectSignedOut(t, tablet)
		expect(t, laptop.do("GET", api+"/session", nil), http.StatusOK, "")

		// An idle session expires; the client's stale cookie is cleared.
		h.clock.advance(auth.IdleTimeout + time.Minute)
		expectSignedOut(t, laptop)
		if laptop.cookie != "" {
			t.Error("the stale cookie was not cleared")
		}
	})
}

func TestAuthRateLimits(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	c := h.anonymous()
	for range 5 {
		expect(t, c.do("POST", api+"/auth/register/begin", map[string]any{"username": "x1", "displayName": "X"}), http.StatusOK, "")
	}
	r := c.do("POST", api+"/auth/register/begin", map[string]any{"username": "x1", "displayName": "X"})
	expect(t, r, http.StatusTooManyRequests, "rate-limited")
	if r.header.Get("Retry-After") == "" {
		t.Error("no Retry-After")
	}

	// Recovery: 5 per 15 minutes per username, whatever the IP.
	for i := range 5 {
		other := h.anonymous()
		other.ip = "203.0.113." + string(rune('1'+i))
		expect(t, other.do("POST", api+"/auth/recover", map[string]any{"username": "victim", "code": "x"}), http.StatusUnauthorized, "invalid-recovery")
	}
	expect(t, h.anonymous().do("POST", api+"/auth/recover", map[string]any{"username": "VICTIM", "code": "x"}),
		http.StatusTooManyRequests, "rate-limited")

	// At most 20 open ceremonies per IP.
	h2 := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Limits.LoginPerIP = config.Rate{N: 1000, Per: time.Minute} })
	c2 := h2.anonymous()
	for range 20 {
		expect(t, c2.do("POST", api+"/auth/login/begin", map[string]any{}), http.StatusOK, "")
	}
	r = c2.do("POST", api+"/auth/login/begin", map[string]any{})
	expect(t, r, http.StatusTooManyRequests, "rate-limited")
	if r.header.Get("Retry-After") != "300" {
		t.Errorf("Retry-After %q", r.header.Get("Retry-After"))
	}
}
