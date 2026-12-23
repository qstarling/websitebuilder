package tokens

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
)

// Vectors are the shared test cases every verifier runs (testdata/vectors.json):
// pb-api's and pb-assets' Go verifiers, and pb-host's TypeScript one.
type Vectors struct {
	Comment     string      `json:"comment"`
	Now         int64       `json:"now"`
	SkewSeconds int64       `json:"skewSeconds"`
	Keys        []PublicKey `json:"keys"`
	Cases       []Vector    `json:"cases"`
	// KeyLists are key list files, and whether a verifier must accept them.
	KeyLists []KeyListVector `json:"keyLists"`
}

// KeyListVector is a key list file's text, and "ok" or "invalid".
type KeyListVector struct {
	Name string `json:"name"`
	JSON string `json:"json"`
	Want string `json:"want"`
}

// Vector is one token and what verifying it for Audience, then authorizing
// Action on Site, must give: "ok" or a Reason.
type Vector struct {
	Name     string `json:"name"`
	Token    string `json:"token"`
	Audience string `json:"audience"`
	Site     string `json:"site"`
	Action   string `json:"action"`
	Want     string `json:"want"`
	// Sub is the subject an "ok" token carries.
	Sub string `json:"sub,omitempty"`
}

// vectorKey is a fixed key, so the vectors are the same every time they are made.
func vectorKey(name string) ed25519.PrivateKey {
	seed := sha256.Sum256([]byte("pb tokens test vectors\x00" + name))
	return ed25519.NewKeyFromSeed(seed[:])
}

// MakeVectors builds the shared vectors. Ed25519 signatures are
// deterministic, so the result is the same every time.
func MakeVectors() Vectors {
	const now = int64(1_790_000_000)
	key := vectorKey("main")
	signer := NewSigner(key)
	// other has its own key, but signs under main's kid.
	other := &Signer{kid: signer.kid, key: vectorKey("other")}
	stranger := NewSigner(vectorKey("stranger"))
	// next is the key a rotation adds: verifiers hold both.
	next := NewSigner(vectorKey("next"))

	deploy := func() Claims {
		return Claims{Iss: Issuer, Aud: AudienceHost, Sub: "usr_alicealicealicealicealice", Site: "blog",
			Act: []string{ActRead, ActDeploy}, Iat: now - 100, Nbf: now - 100, Exp: now - 100 + 900,
			Jti: "jti-vector-0000000000"}
	}
	upload := func() Claims {
		return Claims{Iss: Issuer, Aud: AudienceAssets, Sub: "usr_alicealicealicealicealice", Act: []string{ActUpload},
			Iat: now - 100, Nbf: now - 100, Exp: now - 100 + 900, Jti: "jti-vector-1111111111", QB: 500 << 20}
	}
	collect := Claims{Iss: Issuer, Aud: AudienceAssets, Sub: Issuer, Act: []string{ActGC},
		Iat: now - 100, Nbf: now - 100, Exp: now - 100 + 300, Jti: "jti-vector-2222222222"}
	// hostCollect is the token pb-api reads and holds pb-host's linked files with.
	hostCollect := collect
	hostCollect.Aud, hostCollect.Jti = AudienceHost, "jti-vector-3333333333"
	sign := func(s *Signer, c Claims) string {
		t, err := s.Sign(c)
		if err != nil {
			panic(err)
		}
		return t
	}
	with := func(edit func(*Claims)) string {
		c := deploy()
		edit(&c)
		return sign(signer, c)
	}
	// raw signs any payload bytes under main's key, for tokens whose payload is malformed.
	raw := func(payload string) string {
		signed := Prefix + b64.EncodeToString([]byte(payload))
		return signed + "." + b64.EncodeToString(ed25519.Sign(key, []byte(signed)))
	}
	// rawEncoded signs an already encoded payload, whatever it holds.
	rawEncoded := func(encoded string) string {
		signed := Prefix + encoded
		return signed + "." + b64.EncodeToString(ed25519.Sign(key, []byte(signed)))
	}
	canonicalJSON := func(c Claims) string {
		c.Kid = signer.kid
		data, err := json.Marshal(c)
		if err != nil {
			panic(err)
		}
		return string(data)
	}
	deployJSON, uploadJSON := canonicalJSON(deploy()), canonicalJSON(upload())
	// edit is the canonical deploy payload with one change.
	edit := func(old, replacement string) string {
		if !strings.Contains(deployJSON, old) {
			panic("the payload has no " + old)
		}
		return strings.Replace(deployJSON, old, replacement, 1)
	}
	exp := fmt.Sprintf(`"exp":%d`, deploy().Exp)
	good := sign(signer, deploy())
	payload, sig, _ := strings.Cut(strings.TrimPrefix(good, Prefix), ".")
	flipped := []byte(sig)
	flipped[3] ^= 1 // 'A' <-> 'B' and so on: still base64url, another signature.
	if flipped[3] == '-' || flipped[3] == '_' {
		flipped[3] = 'A'
	}
	// The signature's last character carries 4 unused bits; setting one makes the encoding non-canonical.
	noncanon := []byte(sig)
	last := strings.IndexByte(b64alphabet, noncanon[len(noncanon)-1])
	noncanon[len(noncanon)-1] = b64alphabet[last|1]

	minimal := func(fields string) string {
		return `{"kid":"` + signer.kid + `","iss":"pb-api","aud":"pb-host","sub":"usr_alicealicealicealicealice","site":"blog",` + fields + `}`
	}
	host := func(name, token, site, action, want string) Vector {
		v := Vector{Name: name, Token: token, Audience: AudienceHost, Site: site, Action: action, Want: want}
		if want == "ok" {
			v.Sub = "usr_alicealicealicealicealice"
		}
		return v
	}
	cases := []Vector{
		host("valid deploy token, deploying", good, "blog", ActDeploy, "ok"),
		host("valid deploy token, reading", good, "blog", ActRead, "ok"),
		host("valid deploy token, promoting without promote", good, "blog", ActPromote, ReasonNotAllowed),
		host("valid production token, promoting", with(func(c *Claims) { c.Act = []string{ActRead, ActDeploy, ActPromote} }), "blog", ActPromote, "ok"),
		host("valid token with a revision", with(func(c *Claims) { c.Rev = "rev_aaaaaaaaaaaaaaaaaaaaaaaaaa" }), "blog", ActDeploy, "ok"),
		host("valid deploy token signed by the second key", sign(next, deploy()), "blog", ActDeploy, "ok"),
		{Name: "valid upload token", Token: sign(signer, upload()), Audience: AudienceAssets, Action: ActUpload, Want: "ok",
			Sub: "usr_alicealicealicealicealice"},
		{Name: "valid gc token", Token: sign(signer, collect), Audience: AudienceAssets, Action: ActGC, Want: "ok", Sub: Issuer},
		{Name: "gc token uploading", Token: sign(signer, collect), Audience: AudienceAssets, Action: ActUpload, Want: ReasonNotAllowed},
		{Name: "upload token collecting", Token: sign(signer, upload()), Audience: AudienceAssets, Action: ActGC, Want: ReasonNotAllowed},
		{Name: "valid gc token at pb-host", Token: sign(signer, hostCollect), Audience: AudienceHost, Action: ActGC, Want: "ok", Sub: Issuer},
		host("gc token deploying", sign(signer, hostCollect), "blog", ActDeploy, ReasonWrongSite),
		{Name: "gc token for pb-assets at pb-host", Token: sign(signer, collect), Audience: AudienceHost, Action: ActGC, Want: ReasonWrongAud},
		{Name: "deploy token collecting", Token: good, Audience: AudienceHost, Action: ActGC, Want: ReasonWrongSite},
		host("deploy token collecting on its site", good, "blog", ActGC, ReasonNotAllowed),
		host("wrong site", good, "other-site", ActDeploy, ReasonWrongSite),
		{Name: "upload token at pb-host", Token: sign(signer, upload()), Audience: AudienceHost, Site: "blog", Action: ActDeploy,
			Want: ReasonWrongAud},
		{Name: "deploy token at pb-assets", Token: good, Audience: AudienceAssets, Action: ActUpload, Want: ReasonWrongAud},
		host("wrong issuer", with(func(c *Claims) { c.Iss = "someone-else" }), "blog", ActDeploy, ReasonWrongIssuer),
		host("expired beyond the skew", with(func(c *Claims) { c.Iat, c.Nbf, c.Exp = now-2000, now-2000, now-61 }), "blog", ActDeploy, ReasonExpired),
		host("expired, but within the skew", with(func(c *Claims) { c.Iat, c.Nbf, c.Exp = now-2000, now-2000, now-60 }), "blog", ActDeploy, "ok"),
		host("not valid yet beyond the skew", with(func(c *Claims) { c.Iat, c.Nbf, c.Exp = now+61, now+61, now+900 }), "blog", ActDeploy, ReasonNotYetValid),
		host("not valid yet, but within the skew", with(func(c *Claims) { c.Iat, c.Nbf, c.Exp = now+60, now+60, now+900 }), "blog", ActDeploy, "ok"),
		host("bad signature", Prefix+payload+"."+string(flipped), "blog", ActDeploy, ReasonBadSignature),
		host("signed by another key under the same kid", sign(other, deploy()), "blog", ActDeploy, ReasonBadSignature),
		host("unknown kid", sign(stranger, deploy()), "blog", ActDeploy, ReasonUnknownKey),
		host("payload changed after signing", Prefix+b64.EncodeToString([]byte(strings.Replace(mustDecode(payload), `"blog"`, `"blag"`, 1)))+"."+sig,
			"blag", ActDeploy, ReasonBadSignature),
		host("malformed: empty", "", "blog", ActDeploy, ReasonMalformed),
		host("malformed: no prefix", strings.TrimPrefix(good, Prefix), "blog", ActDeploy, ReasonMalformed),
		host("malformed: another version", "pbdt2."+strings.TrimPrefix(good, Prefix), "blog", ActDeploy, ReasonMalformed),
		host("malformed: a third part", good+".AAAA", "blog", ActDeploy, ReasonMalformed),
		host("malformed: no signature", Prefix+payload, "blog", ActDeploy, ReasonMalformed),
		host("malformed: padded base64", Prefix+payload+"."+sig+"==", "blog", ActDeploy, ReasonMalformed),
		host("malformed: standard base64 characters", Prefix+strings.NewReplacer("-", "+", "_", "/").Replace(payload)+"+/."+sig, "blog", ActDeploy, ReasonMalformed),
		host("malformed: non-canonical base64", Prefix+payload+"."+string(noncanon), "blog", ActDeploy, ReasonMalformed),
		host("malformed: short signature", Prefix+payload+"."+sig[:40], "blog", ActDeploy, ReasonMalformed),
		host("malformed: payload is not JSON", raw("not json"), "blog", ActDeploy, ReasonMalformed),
		host("malformed: payload is an array", raw(`["kid"]`), "blog", ActDeploy, ReasonMalformed),
		host("malformed: no exp", raw(minimal(`"act":["read","deploy"],"iat":1789999900,"nbf":1789999900,"jti":"x"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: exp is a string", raw(minimal(`"act":["read","deploy"],"iat":1789999900,"nbf":1789999900,"exp":"1790000800","jti":"x"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: exp is a fraction", raw(minimal(`"act":["read","deploy"],"iat":1789999900,"nbf":1789999900,"exp":1790000800.5,"jti":"x"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: act is a string", raw(minimal(`"act":"deploy","iat":1789999900,"nbf":1789999900,"exp":1790000800,"jti":"x"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: act is empty", raw(minimal(`"act":[],"iat":1789999900,"nbf":1789999900,"exp":1790000800,"jti":"x"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: site is a number", raw(`{"kid":"`+signer.kid+`","iss":"pb-api","aud":"pb-host","sub":"usr_a","site":5,"act":["deploy"],"iat":1789999900,"nbf":1789999900,"exp":1790000800,"jti":"x"}`), "blog", ActDeploy, ReasonMalformed),
		host("malformed: too long", Prefix+strings.Repeat("A", MaxLength)+"."+sig, "blog", ActDeploy, ReasonMalformed),

		// Payloads that are not what pb-api's signer writes, though signed with its key: every verifier refuses
		// them, rather than reading them each its own way (Go matches keys case-insensitively, JavaScript does not).
		host("malformed: a second site key in another case", raw(edit(`,"act"`, `,"Site":"evil","act"`)), "evil", ActDeploy, ReasonMalformed),
		host("malformed: a site key with a long s", raw(edit(`"site":"blog"`, `"site":"blog","ſite":"evil"`)), "evil", ActDeploy, ReasonMalformed),
		host("malformed: a site key with an escaped long s", raw(edit(`"site":"blog"`, `"\u017fite":"evil"`)), "evil", ActDeploy, ReasonMalformed),
		host("malformed: a second aud key in capitals", raw(edit(`"aud":"pb-host"`, `"aud":"pb-assets","AUD":"pb-host"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: a second act key in another case", raw(edit(`,"iat"`, `,"Act":["promote"],"iat"`)), "blog", ActPromote, ReasonMalformed),
		host("malformed: exp in exponent form", raw(edit(exp, `"exp":1.7900008e9`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: exp with a fraction of zero", raw(edit(exp, `"exp":1790000800.0`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: exp past 2^53", raw(edit(exp, `"exp":9007199254740993`)), "blog", ActDeploy, ReasonMalformed),
		{Name: "malformed: qb past 2^53", Token: raw(strings.Replace(uploadJSON, `"qb":524288000`, `"qb":9223372036854775807`, 1)),
			Audience: AudienceAssets, Action: ActUpload, Want: ReasonMalformed},
		host("malformed: act holds null", raw(edit(`"act":["read","deploy"]`, `"act":["deploy",null]`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: a newline in the signature", Prefix+payload+"."+sig[:20]+"\n"+sig[20:], "blog", ActDeploy, ReasonMalformed),
		host("malformed: a carriage return in the signature", Prefix+payload+"."+sig[:20]+"\r"+sig[20:], "blog", ActDeploy, ReasonMalformed),
		host("malformed: a newline inside the payload, signed", rawEncoded(payload[:10]+"\n"+payload[10:]), "blog", ActDeploy, ReasonMalformed),
		host("malformed: whitespace in the payload", raw(edit(`"aud":"pb-host"`, `"aud": "pb-host"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: an unknown field", raw(edit(`,"jti"`, `,"extra":1,"jti"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: fields in another order", raw(edit(`"iss":"pb-api","aud":"pb-host"`, `"aud":"pb-host","iss":"pb-api"`)), "blog", ActDeploy, ReasonMalformed),
		host("malformed: an escaped character", raw(edit(`"site":"blog"`, `"site":"bl\u006fg"`)), "blog", ActDeploy, ReasonMalformed),
	}
	return Vectors{
		Comment: "Shared deploy, upload and gc token vectors. Generated by `go test ./internal/tokens -update` in " +
			"website/services/platform; verified by pb-api, pb-assets and pb-host. Verify each token for its audience at " +
			"`now` (allowing skewSeconds for exp and nbf), then authorize `action` on `site`; want is ok or the reason.",
		Now:         now,
		SkewSeconds: int64(Skew.Seconds()),
		Keys:        []PublicKey{signer.PublicKey(), next.PublicKey()},
		Cases:       cases,
		KeyLists:    keyLists(signer, next),
	}
}

// keyLists are the key list files every verifier must accept or refuse alike.
func keyLists(a, b *Signer) []KeyListVector {
	list := func(keys ...PublicKey) string {
		data, err := json.Marshal(keys)
		if err != nil {
			panic(err)
		}
		return string(data)
	}
	ka, kb := a.PublicKey(), b.PublicKey()
	wrongKid := PublicKey{Kid: ka.Kid, PublicKey: kb.PublicKey}
	short := PublicKey{Kid: ka.Kid, PublicKey: b64.EncodeToString(make([]byte, ed25519.PublicKeySize-1))}
	return []KeyListVector{
		{"a bare array", list(ka, kb), "ok"},
		{"the deploy-keys endpoint's items", `{"items":` + list(ka, kb) + `}`, "ok"},
		{"an empty array", "[]", "invalid"},
		{"empty items", `{"items":[]}`, "invalid"},
		{"an object without items", `{}`, "invalid"},
		{"a kid listed twice", list(ka, ka), "invalid"},
		{"a kid that is not its key's", list(wrongKid), "invalid"},
		{"a 31-byte key", list(short), "invalid"},
		{"not JSON", "keys", "invalid"},
	}
}

const b64alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

func mustDecode(s string) string {
	b, err := b64.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// MarshalVectors is the vectors file's content.
func MarshalVectors(v Vectors) []byte {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		panic(err)
	}
	return append(data, '\n')
}
