package auth_test

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth/softauthn"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

const origin = "https://builder.example.com"

var ctx = context.Background()

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

type fixture struct {
	store    storetest.TestStore
	passkeys *auth.Passkeys
	sessions *auth.Sessions
	clock    *clock
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	pk, err := auth.NewPasskeys(auth.PasskeyConfig{RPID: "example.com", RPName: "Test", Origins: []string{origin}})
	if err != nil {
		t.Fatal(err)
	}
	c := &clock{t: time.Now().UTC()}
	pk.Now = c.now
	s := storetest.OpenSQLite(t)
	return &fixture{store: s, passkeys: pk, clock: c,
		sessions: &auth.Sessions{Store: s, Secret: make([]byte, 32), Secure: true, Now: c.now}}
}

func options(t *testing.T, c auth.Ceremony) []byte {
	t.Helper()
	data, err := json.Marshal(c.Options)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// register runs a whole registration for a new account and stores the result.
func (f *fixture) register(t *testing.T, a *softauthn.Authenticator, username string) store.User {
	t.Helper()
	pending := &auth.PendingUser{ID: store.NewID(store.PrefixUser), Username: username, DisplayName: username, Handle: auth.NewHandle()}
	c, err := f.passkeys.BeginRegistration(ctx, f.store, store.User{}, nil, pending, "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	resp, err := a.Create(options(t, c))
	if err != nil {
		t.Fatal(err)
	}
	cred, got, err := f.passkeys.FinishRegistration(ctx, f.store, c.ID, resp, nil)
	if err != nil {
		t.Fatal(err)
	}
	u := store.User{ID: got.ID, Username: got.Username, DisplayName: got.DisplayName, WebAuthnHandle: got.Handle, CreatedAt: store.Now()}
	if err := f.store.CreateUser(ctx, u); err != nil {
		t.Fatal(err)
	}
	cred.Name = "test"
	if err := f.store.CreateCredential(ctx, cred); err != nil {
		t.Fatal(err)
	}
	return u
}

func (f *fixture) login(t *testing.T, a *softauthn.Authenticator) (auth.Assertion, error) {
	t.Helper()
	c, err := f.passkeys.BeginLogin(ctx, f.store, "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	resp, err := a.Get(options(t, c))
	if err != nil {
		t.Fatal(err)
	}
	return f.passkeys.FinishLogin(ctx, f.store, c.ID, resp)
}

func TestRegisterLoginReauth(t *testing.T) {
	f := newFixture(t)
	a := softauthn.New(origin)
	a.BackupEligible, a.BackupState = true, true
	u := f.register(t, a, "alice")
	creds, err := f.store.ListCredentials(ctx, u.ID)
	if err != nil || len(creds) != 1 {
		t.Fatalf("%v %v", creds, err)
	}
	if c := creds[0]; !c.BackupEligible || !c.BackupState || c.AttestationFmt != "none" || len(c.Transports) != 2 {
		t.Errorf("credential %+v", c)
	}

	got, err := f.login(t, a)
	if err != nil {
		t.Fatal(err)
	}
	if got.User.ID != u.ID || got.Credential.SignCount != 1 || got.CloneWarning {
		t.Errorf("login %+v", got)
	}

	c, err := f.passkeys.BeginReauth(ctx, f.store, u, creds, "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	opts := options(t, c)
	if !strings.Contains(string(opts), `"allowCredentials"`) {
		t.Errorf("reauth does not name the user's passkeys: %s", opts)
	}
	resp, err := a.Get(opts)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.passkeys.FinishReauth(ctx, f.store, c.ID, resp, u); err != nil {
		t.Fatal(err)
	}
}

func TestOptions(t *testing.T) {
	f := newFixture(t)
	pending := &auth.PendingUser{ID: store.NewID(store.PrefixUser), Username: "alice", DisplayName: "Alice", Handle: auth.NewHandle()}
	c, err := f.passkeys.BeginRegistration(ctx, f.store, store.User{}, nil, pending, "192.0.2.1")
	if err != nil {
		t.Fatal(err)
	}
	var o struct {
		PublicKey struct {
			Attestation            string
			AuthenticatorSelection struct {
				ResidentKey      string
				UserVerification string
			}
			PubKeyCredParams []struct{ Alg int }
		}
	}
	if err := json.Unmarshal(options(t, c), &o); err != nil {
		t.Fatal(err)
	}
	pk := o.PublicKey
	var algs []int
	for _, p := range pk.PubKeyCredParams {
		algs = append(algs, p.Alg)
	}
	if pk.Attestation != "none" || pk.AuthenticatorSelection.ResidentKey != "required" ||
		pk.AuthenticatorSelection.UserVerification != "required" || len(algs) != 3 || algs[0] != -7 || algs[1] != -8 || algs[2] != -257 {
		t.Errorf("options %+v", pk)
	}
}

func TestCeremonyFailures(t *testing.T) {
	f := newFixture(t)
	good := softauthn.New(origin)
	f.register(t, good, "alice")

	for _, tc := range []struct {
		name string
		edit func(a *softauthn.Authenticator)
	}{
		{"wrong origin", func(a *softauthn.Authenticator) { a.Origin = "https://evil.example" }},
		{"cross-origin iframe", func(a *softauthn.Authenticator) { a.CrossOrigin = true }},
		{"top origin", func(a *softauthn.Authenticator) { a.CrossOrigin, a.TopOrigin = true, "https://evil.example" }},
		{"top origin without crossOrigin", func(a *softauthn.Authenticator) { a.TopOrigin = "https://evil.example" }},
		{"user not verified", func(a *softauthn.Authenticator) { a.SkipUserVerification = true }},
	} {
		t.Run("registration: "+tc.name, func(t *testing.T) {
			a := softauthn.New(origin)
			tc.edit(a)
			pending := &auth.PendingUser{ID: store.NewID(store.PrefixUser), Username: "bob", Handle: auth.NewHandle()}
			c, err := f.passkeys.BeginRegistration(ctx, f.store, store.User{}, nil, pending, "192.0.2.1")
			if err != nil {
				t.Fatal(err)
			}
			resp, err := a.Create(options(t, c))
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := f.passkeys.FinishRegistration(ctx, f.store, c.ID, resp, nil); !errors.Is(err, auth.ErrCeremony) {
				t.Errorf("got %v", err)
			}
		})
		t.Run("login: "+tc.name, func(t *testing.T) {
			a := *good
			tc.edit(&a)
			if _, err := f.login(t, &a); !errors.Is(err, auth.ErrCeremony) {
				t.Errorf("got %v", err)
			}
		})
	}

	t.Run("replayed ceremony", func(t *testing.T) {
		c, err := f.passkeys.BeginLogin(ctx, f.store, "192.0.2.1")
		if err != nil {
			t.Fatal(err)
		}
		resp, _ := good.Get(options(t, c))
		if _, err := f.passkeys.FinishLogin(ctx, f.store, c.ID, resp); err != nil {
			t.Fatal(err)
		}
		if _, err := f.passkeys.FinishLogin(ctx, f.store, c.ID, resp); !errors.Is(err, auth.ErrCeremony) {
			t.Errorf("replay: %v", err)
		}
	})
	t.Run("expired ceremony", func(t *testing.T) {
		c, _ := f.passkeys.BeginLogin(ctx, f.store, "192.0.2.1")
		resp, _ := good.Get(options(t, c))
		f.clock.t = f.clock.t.Add(auth.CeremonyTTL + time.Second)
		defer func() { f.clock.t = f.clock.t.Add(-auth.CeremonyTTL - time.Second) }()
		if _, err := f.passkeys.FinishLogin(ctx, f.store, c.ID, resp); !errors.Is(err, auth.ErrCeremony) {
			t.Errorf("got %v", err)
		}
	})
	t.Run("ceremony of another kind", func(t *testing.T) {
		c, _ := f.passkeys.BeginLogin(ctx, f.store, "192.0.2.1")
		resp, _ := good.Get(options(t, c))
		if _, _, err := f.passkeys.FinishRegistration(ctx, f.store, c.ID, resp, nil); !errors.Is(err, auth.ErrCeremony) {
			t.Errorf("got %v", err)
		}
	})
	t.Run("malformed ceremony id", func(t *testing.T) {
		if _, err := f.passkeys.FinishLogin(ctx, f.store, "nonsense", []byte(`{}`)); !errors.Is(err, auth.ErrCeremony) {
			t.Errorf("got %v", err)
		}
	})
	t.Run("duplicate credential", func(t *testing.T) {
		pending := &auth.PendingUser{ID: store.NewID(store.PrefixUser), Username: "carol", Handle: auth.NewHandle()}
		c, _ := f.passkeys.BeginRegistration(ctx, f.store, store.User{}, nil, pending, "192.0.2.1")
		resp, err := good.Reregister(good.Credentials[0], options(t, c))
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := f.passkeys.FinishRegistration(ctx, f.store, c.ID, resp, nil); !errors.Is(err, auth.ErrDuplicatePasskey) {
			t.Errorf("got %v", err)
		}
	})
	t.Run("sign count regression is reported, not refused", func(t *testing.T) {
		good.Credentials[0].SignCount = 100
		if _, err := f.login(t, good); err != nil {
			t.Fatal(err)
		}
		got, _ := f.store.ListCredentials(ctx, f.mustUser(t, "alice").ID)
		if err := f.store.UpdateCredentialUse(ctx, got[0].ID, 101, false, store.Now()); err != nil {
			t.Fatal(err)
		}
		good.Credentials[0].SignCount = 5
		a, err := f.login(t, good)
		if err != nil || !a.CloneWarning {
			t.Errorf("got %+v, %v", a, err)
		}
	})
	t.Run("disabled user", func(t *testing.T) {
		u := f.mustUser(t, "alice")
		if err := f.store.DisableUser(ctx, u.ID, store.Now()); err != nil {
			t.Fatal(err)
		}
		if _, err := f.login(t, good); !errors.Is(err, auth.ErrCeremony) {
			t.Errorf("got %v", err)
		}
	})
}

func (f *fixture) mustUser(t *testing.T, name string) store.User {
	t.Helper()
	u, err := f.store.GetUserByUsername(ctx, name)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestSessions(t *testing.T) {
	f := newFixture(t)
	u := f.register(t, softauthn.New(origin), "alice")
	token, s, err := f.sessions.Create(ctx, f.store, u.ID, false, auth.ClientInfo{UserAgent: strings.Repeat("é", 300), IPPrefix: "192.0.2.0/24"})
	if err != nil {
		t.Fatal(err)
	}
	if len(token) != 43 || len(s.UserAgent) > 256 || !strings.HasPrefix(s.UserAgent, "é") || !s.ExpiresAt.Equal(s.CreatedAt.Add(auth.AbsoluteTimeout)) {
		t.Errorf("token %q, session %+v", token, s)
	}
	if _, _, err := f.sessions.Lookup(ctx, token); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.sessions.Lookup(ctx, token+"x"); !errors.Is(err, auth.ErrNoSession) {
		t.Errorf("wrong token: %v", err)
	}
	csrf := f.sessions.CSRFToken(s)
	if !f.sessions.CheckCSRF(s, csrf) || f.sessions.CheckCSRF(s, csrf[:10]) || f.sessions.CheckCSRF(s, "") {
		t.Error("CSRF check")
	}

	// Each use within the idle timeout keeps it alive.
	for range 3 {
		f.clock.t = f.clock.t.Add(6 * 24 * time.Hour)
		if _, _, err := f.sessions.Lookup(ctx, token); err != nil {
			t.Fatal(err)
		}
	}
	// Idle for longer than the idle timeout.
	f.clock.t = f.clock.t.Add(auth.IdleTimeout + time.Second)
	if _, _, err := f.sessions.Lookup(ctx, token); !errors.Is(err, auth.ErrNoSession) {
		t.Errorf("idle session: %v", err)
	}

	// Rotation replaces the token and refreshes the authentication time.
	token2, s2, _ := f.sessions.Create(ctx, f.store, u.ID, false, auth.ClientInfo{})
	f.clock.t = f.clock.t.Add(time.Hour)
	token3, s3, err := f.sessions.Rotate(ctx, f.store, s2, auth.ClientInfo{})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.sessions.Lookup(ctx, token2); !errors.Is(err, auth.ErrNoSession) {
		t.Errorf("old token after rotation: %v", err)
	}
	if _, _, err := f.sessions.Lookup(ctx, token3); err != nil || !s3.AuthenticatedAt.After(s2.AuthenticatedAt) || f.sessions.CSRFToken(s3) == f.sessions.CSRFToken(s2) {
		t.Errorf("rotated: %v", err)
	}

	// A recovery session ends within the hour, used or not.
	rtoken, rs, _ := f.sessions.Create(ctx, f.store, u.ID, true, auth.ClientInfo{})
	if !rs.Recovery || !rs.ExpiresAt.Equal(rs.CreatedAt.Add(auth.RecoveryTimeout)) {
		t.Errorf("recovery session %+v", rs)
	}
	f.clock.t = f.clock.t.Add(auth.RecoveryTimeout)
	if _, _, err := f.sessions.Lookup(ctx, rtoken); !errors.Is(err, auth.ErrNoSession) {
		t.Errorf("recovery session after an hour: %v", err)
	}
}

func TestRecoveryCodes(t *testing.T) {
	f := newFixture(t)
	u := f.register(t, softauthn.New(origin), "alice")
	codes, err := auth.ReplaceRecoveryCodes(ctx, f.store, u.ID)
	if err != nil {
		t.Fatal(err)
	}
	format := regexp.MustCompile(`^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$`)
	seen := map[string]bool{}
	for _, c := range codes {
		if !format.MatchString(c) || seen[c] {
			t.Errorf("code %q", c)
		}
		seen[c] = true
	}
	if len(codes) != auth.RecoveryCodeCount {
		t.Fatalf("%d codes", len(codes))
	}
	now := store.Now()
	// Typed in capitals without hyphens, it still works, once.
	typed := strings.ToUpper(strings.ReplaceAll(codes[3], "-", " "))
	if err := auth.UseRecoveryCode(ctx, f.store, u.ID, typed, now); err != nil {
		t.Fatal(err)
	}
	if err := auth.UseRecoveryCode(ctx, f.store, u.ID, codes[3], now); !errors.Is(err, auth.ErrInvalidRecovery) {
		t.Errorf("reuse: %v", err)
	}
	if err := auth.UseRecoveryCode(ctx, f.store, u.ID, "aaaa-aaaa-aaaa-aaaa", now); !errors.Is(err, auth.ErrInvalidRecovery) {
		t.Errorf("wrong code: %v", err)
	}
	// New codes replace the old ones.
	if _, err := auth.ReplaceRecoveryCodes(ctx, f.store, u.ID); err != nil {
		t.Fatal(err)
	}
	if err := auth.UseRecoveryCode(ctx, f.store, u.ID, codes[4], now); !errors.Is(err, auth.ErrInvalidRecovery) {
		t.Errorf("old code after replacement: %v", err)
	}
	if auth.PublicSessionID([]byte("a")) == auth.PublicSessionID([]byte("b")) || !store.IsID(store.PrefixSession, auth.PublicSessionID([]byte("a"))) {
		t.Error("public session IDs")
	}
}
