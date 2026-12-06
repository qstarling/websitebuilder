package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// API tokens are pbt_<id>_<secret>: an 8-character ID (40 random bits in
// lowercase base32), which names the token in the API and the logs, and a
// 43-character secret (256 random bits, base64url). The database keeps the
// secret's SHA-256.
const (
	APITokenPrefix   = "pbt_"
	apiTokenIDLen    = 8
	apiTokenSecretLn = 43
	apiTokenLen      = len(APITokenPrefix) + apiTokenIDLen + 1 + apiTokenSecretLn
)

// ErrNoAPIToken is returned for a malformed, unknown, wrong, expired or
// revoked API token, or one whose user is disabled.
var ErrNoAPIToken = errors.New("auth: no valid API token")

// NewAPIToken is a new token and the ID and secret hash to store for it.
func NewAPIToken() (token, id string, secretHash []byte) {
	var idBytes [5]byte
	_, _ = rand.Read(idBytes[:]) // crypto/rand.Read never fails.
	id = store.Base32(idBytes[:])
	secret := NewToken()
	return APITokenPrefix + id + "_" + secret, id, HashToken(secret)
}

// ParseAPIToken splits a token into its ID and secret.
func ParseAPIToken(token string) (id, secret string, ok bool) {
	if len(token) != apiTokenLen || !strings.HasPrefix(token, APITokenPrefix) {
		return "", "", false
	}
	rest := token[len(APITokenPrefix):]
	if rest[apiTokenIDLen] != '_' {
		return "", "", false
	}
	id, secret = rest[:apiTokenIDLen], rest[apiTokenIDLen+1:]
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= '2' && c <= '7') {
			return "", "", false
		}
	}
	return id, secret, true
}

// BearerAPIToken is the API token a request's Authorization header carries,
// if it carries one: `Bearer pbt_…`. Other bearer tokens (the metrics
// token) are not API tokens.
func BearerAPIToken(header string) (string, bool) {
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || !strings.HasPrefix(token, APITokenPrefix) {
		return "", false
	}
	return token, true
}

// LookupAPIToken finds the live token for a bearer and its user, and
// records its use (at most once a minute).
func LookupAPIToken(ctx context.Context, q store.Queries, token string, now time.Time) (store.APIToken, store.User, error) {
	id, secret, ok := ParseAPIToken(token)
	if !ok {
		return store.APIToken{}, store.User{}, ErrNoAPIToken
	}
	t, err := q.GetAPIToken(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return store.APIToken{}, store.User{}, ErrNoAPIToken
	}
	if err != nil {
		return store.APIToken{}, store.User{}, err
	}
	if subtle.ConstantTimeCompare(HashToken(secret), t.SecretHash) != 1 || !now.Before(t.ExpiresAt) {
		return store.APIToken{}, store.User{}, ErrNoAPIToken
	}
	u, err := q.GetUser(ctx, t.UserID)
	if err != nil {
		return store.APIToken{}, store.User{}, err
	}
	if u.DisabledAt != nil {
		return store.APIToken{}, store.User{}, ErrNoAPIToken
	}
	if t.LastUsedAt == nil || now.Sub(*t.LastUsedAt) >= touchEvery {
		if err := q.TouchAPIToken(ctx, t.ID, now); err != nil && !errors.Is(err, store.ErrNotFound) {
			return store.APIToken{}, store.User{}, err
		}
		t.LastUsedAt = &now
	}
	return t, u, nil
}

// CLI device logins: a device code the CLI keeps and polls with (256 bits,
// stored as its SHA-256), and a user code a person checks in the editor.
const (
	// userCodeAlphabet has no vowels (no words) and no look-alikes.
	userCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ"
	userCodeLen      = 8
)

// NewUserCode is 8 letters of userCodeAlphabet (about 34 bits).
func NewUserCode() string {
	var b [userCodeLen]byte
	_, _ = rand.Read(b[:])
	out := make([]byte, userCodeLen)
	for i, v := range b {
		// 256 is not a multiple of 20: drop the biased top values by redrawing.
		for v >= 240 {
			var one [1]byte
			_, _ = rand.Read(one[:])
			v = one[0]
		}
		out[i] = userCodeAlphabet[int(v)%len(userCodeAlphabet)]
	}
	return string(out)
}

// NormalizeUserCode accepts a user code in any case, with or without its
// hyphen and spaces; "" when it cannot be one.
func NormalizeUserCode(code string) string {
	var b strings.Builder
	for _, r := range strings.ToUpper(code) {
		switch {
		case r == '-' || r == ' ':
		case strings.ContainsRune(userCodeAlphabet, r):
			b.WriteRune(r)
		default:
			return ""
		}
	}
	if b.Len() != userCodeLen {
		return ""
	}
	return b.String()
}

// FormatUserCode writes a user code as people read it: XXXX-XXXX.
func FormatUserCode(code string) string {
	if len(code) != userCodeLen {
		return code
	}
	return code[:4] + "-" + code[4:]
}

// HashDeviceCode is what the database keeps of a device code.
func HashDeviceCode(code string) []byte {
	sum := sha256.Sum256([]byte("pb-api cli device code\x00" + code))
	return sum[:]
}
