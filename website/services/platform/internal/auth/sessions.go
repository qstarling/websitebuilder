// Package auth is pb-api's authentication: sessions and their cookie, CSRF
// tokens, recovery codes, and the passkey ceremonies (WebAuthn, through
// go-webauthn) with the adapter it needs. Sudo, the recent-authentication
// rule, is a policy in authz.
//
// A session's secret is the 256-bit token in its cookie. The database keeps
// only the token's SHA-256, so reading the database does not give anyone a
// session, and tokens never appear in logs.
package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Session lifetimes.
const (
	// IdleTimeout ends a session not used for this long; each use extends it.
	IdleTimeout = 7 * 24 * time.Hour
	// AbsoluteTimeout ends a session this long after it began, used or not.
	AbsoluteTimeout = 30 * 24 * time.Hour
	// RecoveryTimeout ends a recovery session: long enough to add a passkey.
	RecoveryTimeout = time.Hour
	// touchEvery limits how often a session's last use is written.
	touchEvery = time.Minute
	// maxUserAgent bounds the User-Agent kept with a session.
	maxUserAgent = 256
)

// Cookie names: __Host- binds the cookie to this host, over HTTPS, at /.
// The plain name is only for -dev on http://localhost, where Secure cookies
// would not be sent.
const (
	CookieName    = "__Host-pb_session"
	DevCookieName = "pb_session"
)

// ErrNoSession is returned for a missing, unknown or expired session, or
// one whose user is disabled.
var ErrNoSession = errors.New("auth: no valid session")

var b64 = base64.RawURLEncoding

// NewToken is a new session token: 256 random bits, base64url.
func NewToken() string {
	var b [32]byte
	_, _ = rand.Read(b[:]) // crypto/rand.Read never fails.
	return b64.EncodeToString(b[:])
}

// HashToken is what the database keeps of a token.
func HashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// PublicSessionID names a session in the API (to list or end it) without
// revealing its token or the token's hash.
func PublicSessionID(idHash []byte) string {
	sum := sha256.Sum256(append([]byte("pb-api public session id\x00"), idHash...))
	return store.PrefixSession + store.Base32(sum[:16])
}

// Sessions creates and checks sessions.
type Sessions struct {
	Store  store.Store
	Secret []byte
	// Secure selects the __Host- cookie (HTTPS) over the -dev one.
	Secure bool
	Now    func() time.Time
}

func (m *Sessions) now() time.Time {
	if m.Now != nil {
		return store.Time(m.Now())
	}
	return store.Now()
}

// ClientInfo is what a session records about the client that opened it.
type ClientInfo struct {
	UserAgent string
	IPPrefix  string
}

// Create opens a session for a user in q (part of the caller's transaction)
// and returns its token and row. A recovery session is short and limited.
func (m *Sessions) Create(ctx context.Context, q store.Queries, userID string, recovery bool, client ClientInfo) (string, store.Session, error) {
	now := m.now()
	token := NewToken()
	lifetime := AbsoluteTimeout
	if recovery {
		lifetime = RecoveryTimeout
	}
	s := store.Session{
		IDHash: HashToken(token), UserID: userID, CreatedAt: now, LastSeenAt: now,
		IdleExpiresAt: now.Add(min(IdleTimeout, lifetime)), ExpiresAt: now.Add(lifetime), AuthenticatedAt: now,
		Recovery: recovery, UserAgent: truncate(client.UserAgent, maxUserAgent), IPPrefix: client.IPPrefix,
	}
	if err := q.CreateSession(ctx, s); err != nil {
		return "", store.Session{}, err
	}
	return token, s, nil
}

// Rotate replaces a session with a new one that has just authenticated,
// as after a reauthentication: the old token stops working at once.
func (m *Sessions) Rotate(ctx context.Context, q store.Queries, old store.Session, client ClientInfo) (string, store.Session, error) {
	if err := q.DeleteSession(ctx, old.IDHash); err != nil {
		return "", store.Session{}, err
	}
	return m.Create(ctx, q, old.UserID, old.Recovery, client)
}

// Lookup finds the live session for a token and its user, and records the
// use (at most once a minute).
func (m *Sessions) Lookup(ctx context.Context, token string) (store.Session, store.User, error) {
	if token == "" || len(token) > 64 {
		return store.Session{}, store.User{}, ErrNoSession
	}
	s, err := m.Store.GetSession(ctx, HashToken(token))
	if errors.Is(err, store.ErrNotFound) {
		return store.Session{}, store.User{}, ErrNoSession
	}
	if err != nil {
		return store.Session{}, store.User{}, err
	}
	now := m.now()
	if !now.Before(s.IdleExpiresAt) || !now.Before(s.ExpiresAt) {
		return store.Session{}, store.User{}, ErrNoSession
	}
	u, err := m.Store.GetUser(ctx, s.UserID)
	if err != nil {
		return store.Session{}, store.User{}, err
	}
	if u.DisabledAt != nil {
		return store.Session{}, store.User{}, ErrNoSession
	}
	if now.Sub(s.LastSeenAt) >= touchEvery {
		idle := now.Add(IdleTimeout)
		if idle.After(s.ExpiresAt) {
			idle = s.ExpiresAt
		}
		if err := m.Store.TouchSession(ctx, s.IDHash, now, idle); err != nil && !errors.Is(err, store.ErrNotFound) {
			return store.Session{}, store.User{}, err
		}
		s.LastSeenAt, s.IdleExpiresAt = now, idle
	}
	return s, u, nil
}

// CookieName is the session cookie's name for this server.
func (m *Sessions) CookieName() string {
	if m.Secure {
		return CookieName
	}
	return DevCookieName
}

// SetCookie sends the session cookie. It lives as long as the session can.
func (m *Sessions) SetCookie(w http.ResponseWriter, token string, s store.Session) {
	http.SetCookie(w, &http.Cookie{
		Name: m.CookieName(), Value: token, Path: "/", Expires: s.ExpiresAt,
		HttpOnly: true, Secure: m.Secure, SameSite: http.SameSiteLaxMode,
	})
}

// ClearCookie removes the session cookie.
func (m *Sessions) ClearCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name: m.CookieName(), Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: m.Secure, SameSite: http.SameSiteLaxMode,
	})
}

// Token is the session token a request's cookie carries, or "".
func (m *Sessions) Token(r *http.Request) string {
	c, err := r.Cookie(m.CookieName())
	if err != nil {
		return ""
	}
	return c.Value
}

// CSRFToken is the token unsafe requests on this session must send in
// X-PB-CSRF: an HMAC of the session's ID hash under the server's secret, so
// it is tied to the session and changes when the session is rotated.
func (m *Sessions) CSRFToken(s store.Session) string {
	mac := hmac.New(sha256.New, m.Secret)
	mac.Write([]byte("pb-api csrf\x00"))
	mac.Write(s.IDHash)
	return b64.EncodeToString(mac.Sum(nil))
}

// CheckCSRF compares a request's X-PB-CSRF with the session's, in constant time.
func (m *Sessions) CheckCSRF(s store.Session, got string) bool {
	want := m.CSRFToken(s)
	return subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	// Cut on a rune boundary so the stored text stays valid UTF-8.
	for n > 0 && s[n]&0xC0 == 0x80 {
		n--
	}
	return s[:n]
}
