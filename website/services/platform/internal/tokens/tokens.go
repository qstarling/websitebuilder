// Package tokens signs and verifies deploy and upload tokens: the short-lived
// credentials pb-api hands out for pb-host (deploys) and pb-assets (uploads).
//
// A token is
//
//	pbdt1.<base64url(payload JSON)>.<base64url(Ed25519 signature)>
//
// where the signature covers the ASCII bytes "pbdt1." followed by the encoded
// payload. The algorithm is fixed by the prefix: there is no header to choose
// another, so no token can talk a verifier into a weaker one. base64url is
// unpadded and must be canonical.
//
// Verifiers hold only public keys, named by kid. pb-host (TypeScript) and
// pb-assets (a separate Go module) verify with their own code, and every
// implementation runs the shared vectors in testdata/vectors.json, so they
// agree on every token.
package tokens

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// Prefix starts every token, and names its format and algorithm.
const Prefix = "pbdt1."

// Issuer is the iss of every token.
const Issuer = "pb-api"

// Audiences.
const (
	AudienceHost   = "pb-host"
	AudienceAssets = "pb-assets"
)

// Actions a token may allow.
const (
	ActRead    = "read"
	ActDeploy  = "deploy"
	ActPromote = "promote"
	ActUpload  = "upload"
	// ActGC is pb-api's own garbage collection: at pb-assets, sending a mark;
	// at pb-host, reading and holding the linked files. Only a token whose sub
	// is the Issuer, for no site, with no other action carries it (Sign
	// refuses any other), so no user's deploy or upload token can.
	ActGC = "gc"
)

// Lifetime is how long a token lasts after it is issued.
const Lifetime = 15 * time.Minute

// Skew is the clock difference verifiers allow for exp and nbf.
const Skew = 60 * time.Second

// MaxLength bounds a token, so a verifier never decodes a huge one.
const MaxLength = 4096

// Reasons a token is refused: the Reason of an *Error, stable across the
// implementations (and the vectors' "want"), and safe as a metric label.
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

func (e *Error) Error() string { return "tokens: " + e.Reason }

func fail(reason string) error { return &Error{Reason: reason} }

// ReasonOf is err's Reason, or "" when err is not an *Error.
func ReasonOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Reason
	}
	return ""
}

// Claims are a token's payload.
type Claims struct {
	Kid string `json:"kid"`
	Iss string `json:"iss"`
	Aud string `json:"aud"`
	// Sub is the user the token acts for (usr_…).
	Sub string `json:"sub"`
	// Site is the pb-host site a deploy token is for; upload tokens have none.
	Site string   `json:"site,omitempty"`
	Act  []string `json:"act"`
	Iat  int64    `json:"iat"`
	Nbf  int64    `json:"nbf"`
	Exp  int64    `json:"exp"`
	Jti  string   `json:"jti"`
	// Rev is the project revision a deploy was made from, when the client named one.
	Rev string `json:"rev,omitempty"`
	// QB is the uploader's storage quota in bytes (upload tokens).
	QB int64 `json:"qb,omitempty"`
}

// Allows reports whether the claims allow action.
func (c Claims) Allows(action string) bool { return slices.Contains(c.Act, action) }

var b64 = base64.RawURLEncoding.Strict()

// KeyID is the kid of a public key: the first 16 hex digits of its SHA-256.
func KeyID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:8])
}

// Signer signs tokens with one private key.
type Signer struct {
	kid string
	key ed25519.PrivateKey
}

// NewSigner signs with key, under the kid KeyID derives from its public half.
func NewSigner(key ed25519.PrivateKey) *Signer {
	return &Signer{kid: KeyID(key.Public().(ed25519.PublicKey)), key: key}
}

// Kid is the signer's key ID.
func (s *Signer) Kid() string { return s.kid }

// PublicKey is the signer's public key, as verifiers are given it.
func (s *Signer) PublicKey() PublicKey {
	return PublicKey{Kid: s.kid, PublicKey: b64.EncodeToString(s.key.Public().(ed25519.PublicKey))}
}

// Sign sets c.Kid and returns the token.
func (s *Signer) Sign(c Claims) (string, error) {
	c.Kid = s.kid
	if err := c.complete(); err != nil {
		return "", err
	}
	if (c.Allows(ActGC) || c.Sub == Issuer) && (c.Sub != Issuer || c.Site != "" || len(c.Act) != 1 || c.Act[0] != ActGC) {
		return "", errors.New("tokens: the gc action is pb-api's alone, for no site, and with no other")
	}
	payload, err := c.canonical()
	if err != nil {
		return "", err
	}
	signed := Prefix + b64.EncodeToString(payload)
	return signed + "." + b64.EncodeToString(ed25519.Sign(s.key, []byte(signed))), nil
}

// NewJTI is a token ID: 128 random bits, base64url.
func NewJTI() string {
	var b [16]byte
	_, _ = rand.Read(b[:]) // crypto/rand.Read never fails.
	return b64.EncodeToString(b[:])
}

// complete checks that every required claim is there.
func (c Claims) complete() error {
	if c.Kid == "" || c.Iss == "" || c.Aud == "" || c.Sub == "" || c.Jti == "" || len(c.Act) == 0 ||
		c.Iat <= 0 || c.Nbf <= 0 || c.Exp <= 0 || c.QB < 0 {
		return fail(ReasonMalformed)
	}
	return nil
}

// PublicKey is one entry of a verifier's key list: [{"kid", "publicKey"}],
// the public key as the base64url of its 32 raw bytes.
type PublicKey struct {
	Kid       string `json:"kid"`
	PublicKey string `json:"publicKey"`
}

// ParseKeys reads a JSON key list, as ParseKeyList does, into a map by kid.
func ParseKeys(data []byte) (map[string]ed25519.PublicKey, error) {
	list, err := ParseKeyList(data)
	if err != nil {
		return nil, err
	}
	keys := make(map[string]ed25519.PublicKey, len(list))
	for _, k := range list {
		keys[k.Kid], _ = b64.DecodeString(k.PublicKey)
	}
	return keys, nil
}

// ParseKeyList reads a JSON key list: an array of {kid, publicKey}, or
// GET /api/v1/deploy-keys' {"items": [...]}. It refuses an empty list, a kid
// listed twice, and a kid that is not KeyID of its key, so a key pasted
// under the wrong kid is caught when the list is read.
func ParseKeyList(data []byte) ([]PublicKey, error) {
	var list []PublicKey
	if err := json.Unmarshal(data, &list); err != nil {
		var wrapped struct {
			Items []PublicKey `json:"items"`
		}
		if json.Unmarshal(data, &wrapped) != nil || wrapped.Items == nil {
			return nil, errors.New(`the key list is not a JSON array of {kid, publicKey}, nor {"items": [...]}`)
		}
		list = wrapped.Items
	}
	if len(list) == 0 {
		return nil, errors.New("the key list is empty")
	}
	seen := map[string]bool{}
	for _, k := range list {
		if err := k.check(); err != nil {
			return nil, err
		}
		if seen[k.Kid] {
			return nil, fmt.Errorf("key %q is listed twice", k.Kid)
		}
		seen[k.Kid] = true
	}
	return list, nil
}

// check refuses a key that is not 32 bytes of base64url, or not under its own kid.
func (k PublicKey) check() error {
	raw, err := b64.DecodeString(k.PublicKey)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return fmt.Errorf("key %q: publicKey must be 32 bytes in base64url", k.Kid)
	}
	if want := KeyID(raw); k.Kid != want {
		return fmt.Errorf("key %q: the kid of this publicKey is %q", k.Kid, want)
	}
	return nil
}

// Verifier checks tokens for one audience.
type Verifier struct {
	Keys     map[string]ed25519.PublicKey
	Audience string
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

// Verify checks a token's format, key, signature, issuer, audience and
// times, in that order, and returns its claims.
func (v *Verifier) Verify(token string) (Claims, error) {
	c, signed, sig, err := parse(token)
	if err != nil {
		return Claims{}, err
	}
	key, ok := v.Keys[c.Kid]
	if !ok {
		return Claims{}, fail(ReasonUnknownKey)
	}
	if !ed25519.Verify(key, []byte(signed), sig) {
		return Claims{}, fail(ReasonBadSignature)
	}
	if c.Iss != Issuer {
		return Claims{}, fail(ReasonWrongIssuer)
	}
	if c.Aud != v.Audience {
		return Claims{}, fail(ReasonWrongAud)
	}
	now := time.Now
	if v.Now != nil {
		now = v.Now
	}
	t := now().Unix()
	skew := int64(Skew / time.Second)
	if t > c.Exp+skew {
		return Claims{}, fail(ReasonExpired)
	}
	if t+skew < c.Nbf {
		return Claims{}, fail(ReasonNotYetValid)
	}
	return c, nil
}

// Authorize checks that verified claims are for site ("" when the audience
// has no sites) and allow action.
func Authorize(c Claims, site, action string) error {
	if c.Site != site {
		return fail(ReasonWrongSite)
	}
	if !c.Allows(action) {
		return fail(ReasonNotAllowed)
	}
	return nil
}

// MaxNumber is the largest iat, nbf, exp or qb: 2^53-1, the largest integer
// every verifier (pb-host's JavaScript too) reads exactly.
const MaxNumber = 1<<53 - 1

// tokenChar reports whether c may appear in a token at all: base64url and the
// dots. Checked before any decoding, since Go's base64 decoder skips \r and \n.
func tokenChar(c byte) bool {
	return c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.'
}

// payloadChar reports whether c may appear in a payload: printable ASCII but
// for the backslash and the characters Go's encoder escapes (<, >, &), so a
// canonical payload is the same bytes in every language.
func payloadChar(c byte) bool {
	return c >= 0x20 && c <= 0x7e && c != '\\' && c != '<' && c != '>' && c != '&'
}

// canonical returns the payload pb-api writes for c: json.Marshal of Claims,
// and refuses claims no verifier could read the same way.
func (c Claims) canonical() ([]byte, error) {
	if c.Iat > MaxNumber || c.Nbf > MaxNumber || c.Exp > MaxNumber || c.QB > MaxNumber {
		return nil, fail(ReasonMalformed)
	}
	payload, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	for _, b := range payload {
		if !payloadChar(b) {
			return nil, fail(ReasonMalformed)
		}
	}
	return payload, nil
}

// parse splits and decodes a token without checking its signature. The
// payload must be exactly what pb-api's signer writes (canonical): no other
// field order, key spelling, number form, whitespace, null or unknown field,
// so every verifier reads the same claims from it.
func parse(token string) (Claims, string, []byte, error) {
	malformed := fail(ReasonMalformed)
	if len(token) > MaxLength {
		return Claims{}, "", nil, malformed
	}
	for i := 0; i < len(token); i++ {
		if !tokenChar(token[i]) {
			return Claims{}, "", nil, malformed
		}
	}
	rest, ok := strings.CutPrefix(token, Prefix)
	if !ok {
		return Claims{}, "", nil, malformed
	}
	payloadB64, sigB64, ok := strings.Cut(rest, ".")
	if !ok || strings.Contains(sigB64, ".") {
		return Claims{}, "", nil, malformed
	}
	payload, err := b64.DecodeString(payloadB64)
	if err != nil || len(payloadB64) == 0 {
		return Claims{}, "", nil, malformed
	}
	sig, err := b64.DecodeString(sigB64)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return Claims{}, "", nil, malformed
	}
	var c Claims
	if err := json.Unmarshal(payload, &c); err != nil {
		return Claims{}, "", nil, malformed
	}
	if err := c.complete(); err != nil {
		return Claims{}, "", nil, err
	}
	if canonical, err := c.canonical(); err != nil || !bytes.Equal(canonical, payload) {
		return Claims{}, "", nil, malformed
	}
	return c, Prefix + payloadB64, sig, nil
}

// GenerateKey makes a new signing key and returns it as PKCS #8 PEM.
func GenerateKey() (ed25519.PrivateKey, []byte, error) {
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, nil, err
	}
	return key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// ParsePrivateKey reads an Ed25519 key in PKCS #8 PEM.
func ParsePrivateKey(data []byte) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("not a PKCS #8 PEM private key (-----BEGIN PRIVATE KEY-----)")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, errors.New("not a PKCS #8 private key")
	}
	ed, ok := key.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("the signing key must be Ed25519")
	}
	return ed, nil
}
