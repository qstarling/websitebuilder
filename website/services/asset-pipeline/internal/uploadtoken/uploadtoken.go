// Package uploadtoken checks the upload tokens pb-api signs for pb-assets:
//
//	pbdt1.<base64url(payload JSON)>.<base64url(Ed25519 signature of "pbdt1." + the encoded payload)>
//
// It is pb-api's internal/tokens verifier, kept here because pb-assets is a
// module of its own; both run the shared vectors in
// website/services/platform/internal/tokens/testdata/vectors.json, so they
// agree on every token. Only public keys are needed.
package uploadtoken

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// Prefix starts every token.
const Prefix = "pbdt1."

// Audience is pb-assets' aud; ActUpload the action an upload needs.
const (
	Audience  = "pb-assets"
	ActUpload = "upload"
	issuer    = "pb-api"
	skew      = 60 // seconds allowed for exp and nbf
	maxLength = 4096
)

// Reasons a token is refused, as in pb-api's verifier and the vectors.
const (
	ReasonMalformed    = "malformed"
	ReasonUnknownKey   = "unknown-key"
	ReasonBadSignature = "bad-signature"
	ReasonWrongIssuer  = "wrong-issuer"
	ReasonWrongAud     = "wrong-audience"
	ReasonExpired      = "expired"
	ReasonNotYetValid  = "not-yet-valid"
	ReasonWrongSite    = "wrong-site"
	ReasonNotAllowed   = "not-allowed"
)

// Error is why a token was refused.
type Error struct{ Reason string }

func (e *Error) Error() string { return "upload token: " + e.Reason }

func fail(reason string) error { return &Error{Reason: reason} }

// ReasonOf is err's Reason, or "".
func ReasonOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Reason
	}
	return ""
}

// Claims are a token's payload.
type Claims struct {
	Kid  string   `json:"kid"`
	Iss  string   `json:"iss"`
	Aud  string   `json:"aud"`
	Sub  string   `json:"sub"`
	Site string   `json:"site,omitempty"`
	Act  []string `json:"act"`
	Iat  int64    `json:"iat"`
	Nbf  int64    `json:"nbf"`
	Exp  int64    `json:"exp"`
	Jti  string   `json:"jti"`
	Rev  string   `json:"rev,omitempty"`
	// QB is the uploader's storage quota in bytes.
	QB int64 `json:"qb,omitempty"`
}

var b64 = base64.RawURLEncoding.Strict()

// Keys are public keys by kid.
type Keys map[string]ed25519.PublicKey

// ParseKeys reads pb-api's key list: [{"kid", "publicKey"}], each key the
// base64url of its 32 bytes.
func ParseKeys(data []byte) (Keys, error) {
	var list []struct {
		Kid       string `json:"kid"`
		PublicKey string `json:"publicKey"`
	}
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("the deploy keys are not a JSON array of {kid, publicKey}: %w", err)
	}
	if len(list) == 0 {
		return nil, errors.New("the deploy key list is empty")
	}
	keys := Keys{}
	for _, k := range list {
		raw, err := b64.DecodeString(k.PublicKey)
		if err != nil || len(raw) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("deploy key %q: publicKey must be 32 bytes in base64url", k.Kid)
		}
		if k.Kid == "" {
			return nil, errors.New("a deploy key has no kid")
		}
		if _, dup := keys[k.Kid]; dup {
			return nil, fmt.Errorf("deploy key %q is listed twice", k.Kid)
		}
		keys[k.Kid] = ed25519.PublicKey(raw)
	}
	return keys, nil
}

// Verify checks a token's format, key, signature, issuer, audience and
// times, in that order, as pb-api's verifier does.
func Verify(keys Keys, token, audience string, now time.Time) (Claims, error) {
	rest, ok := strings.CutPrefix(token, Prefix)
	if !ok || len(token) > maxLength {
		return Claims{}, fail(ReasonMalformed)
	}
	payloadB64, sigB64, ok := strings.Cut(rest, ".")
	if !ok || strings.Contains(sigB64, ".") || payloadB64 == "" {
		return Claims{}, fail(ReasonMalformed)
	}
	payload, err := b64.DecodeString(payloadB64)
	if err != nil {
		return Claims{}, fail(ReasonMalformed)
	}
	sig, err := b64.DecodeString(sigB64)
	if err != nil || len(sig) != ed25519.SignatureSize || !bytes.HasPrefix(bytes.TrimLeft(payload, " \t\r\n"), []byte("{")) {
		return Claims{}, fail(ReasonMalformed)
	}
	var c Claims
	if err := json.Unmarshal(payload, &c); err != nil {
		return Claims{}, fail(ReasonMalformed)
	}
	if c.Kid == "" || c.Iss == "" || c.Aud == "" || c.Sub == "" || c.Jti == "" || len(c.Act) == 0 ||
		c.Iat <= 0 || c.Nbf <= 0 || c.Exp <= 0 || c.QB < 0 {
		return Claims{}, fail(ReasonMalformed)
	}
	key, ok := keys[c.Kid]
	if !ok {
		return Claims{}, fail(ReasonUnknownKey)
	}
	if !ed25519.Verify(key, []byte(Prefix+payloadB64), sig) {
		return Claims{}, fail(ReasonBadSignature)
	}
	if c.Iss != issuer {
		return Claims{}, fail(ReasonWrongIssuer)
	}
	if c.Aud != audience {
		return Claims{}, fail(ReasonWrongAud)
	}
	t := now.Unix()
	if t > c.Exp+skew {
		return Claims{}, fail(ReasonExpired)
	}
	if t+skew < c.Nbf {
		return Claims{}, fail(ReasonNotYetValid)
	}
	return c, nil
}

// Authorize checks verified claims are for site ("" for none) and allow action.
func Authorize(c Claims, site, action string) error {
	if c.Site != site {
		return fail(ReasonWrongSite)
	}
	if !slices.Contains(c.Act, action) {
		return fail(ReasonNotAllowed)
	}
	return nil
}
