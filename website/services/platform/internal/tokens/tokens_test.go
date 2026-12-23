package tokens

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"flag"
	"os"
	"strings"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite testdata/vectors.json")

const vectorsFile = "testdata/vectors.json"

// TestVectorsFile checks that the committed vectors are exactly what
// MakeVectors builds (run with -update after changing it).
func TestVectorsFile(t *testing.T) {
	want := MarshalVectors(MakeVectors())
	if *update {
		if err := os.WriteFile(vectorsFile, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s is out of date: run go test ./internal/tokens -update", vectorsFile)
	}
}

// TestVectors runs the shared vectors through this verifier.
func TestVectors(t *testing.T) {
	data, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatal(err)
	}
	var v Vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	keyJSON, _ := json.Marshal(v.Keys)
	keys, err := ParseKeys(keyJSON)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) < 30 {
		t.Fatalf("only %d vectors", len(v.Cases))
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			ver := &Verifier{Keys: keys, Audience: c.Audience, Now: func() time.Time { return time.Unix(v.Now, 0) }}
			claims, err := ver.Verify(c.Token)
			if err == nil {
				err = Authorize(claims, c.Site, c.Action)
			}
			got := "ok"
			if err != nil {
				got = ReasonOf(err)
			}
			if got != c.Want {
				t.Fatalf("got %q (%v), want %q", got, err, c.Want)
			}
			if got == "ok" && claims.Sub != c.Sub {
				t.Fatalf("sub %q, want %q", claims.Sub, c.Sub)
			}
		})
	}
}

// TestKeyListVectors runs the shared key list vectors through ParseKeys.
func TestKeyListVectors(t *testing.T) {
	v := MakeVectors()
	if len(v.KeyLists) < 6 {
		t.Fatalf("only %d key lists", len(v.KeyLists))
	}
	for _, c := range v.KeyLists {
		t.Run(c.Name, func(t *testing.T) {
			keys, err := ParseKeys([]byte(c.JSON))
			if got := map[bool]string{true: "ok", false: "invalid"}[err == nil]; got != c.Want {
				t.Fatalf("got %s (%v), want %s", got, err, c.Want)
			}
			if err == nil && len(keys) != 2 {
				t.Fatalf("%d keys", len(keys))
			}
		})
	}
}

func TestKeysRoundTrip(t *testing.T) {
	key, pemBytes, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := ParsePrivateKey(pemBytes)
	if err != nil || !parsed.Equal(key) {
		t.Fatalf("parse: %v", err)
	}
	s := NewSigner(parsed)
	list, _ := json.Marshal([]PublicKey{s.PublicKey()})
	keys, err := ParseKeys(list)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().Unix()
	token, err := s.Sign(Claims{Iss: Issuer, Aud: AudienceAssets, Sub: "usr_x", Act: []string{ActUpload}, Iat: now, Nbf: now,
		Exp: now + 900, Jti: NewJTI(), QB: 10})
	if err != nil {
		t.Fatal(err)
	}
	c, err := (&Verifier{Keys: keys, Audience: AudienceAssets}).Verify(token)
	if err != nil || c.QB != 10 || c.Kid != s.Kid() {
		t.Fatalf("verify: %+v %v", c, err)
	}
	if _, err := ParsePrivateKey([]byte("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n")); err == nil {
		t.Error("a broken key was accepted")
	}
	if _, err := ParsePrivateKey([]byte("nothing")); err == nil {
		t.Error("a non-PEM key was accepted")
	}
}

func TestSignRefusesIncompleteClaims(t *testing.T) {
	s := NewSigner(vectorKey("main"))
	if _, err := s.Sign(Claims{Iss: Issuer}); ReasonOf(err) != ReasonMalformed {
		t.Fatalf("got %v", err)
	}
}

func TestSignKeepsGCToPBAPI(t *testing.T) {
	s := NewSigner(vectorKey("main"))
	ok := Claims{Iss: Issuer, Aud: AudienceHost, Sub: Issuer, Act: []string{ActGC}, Iat: 1, Nbf: 1, Exp: 2, Jti: "j"}
	if _, err := s.Sign(ok); err != nil {
		t.Fatal(err)
	}
	for name, edit := range map[string]func(*Claims){
		"a user's":         func(c *Claims) { c.Sub = "usr_alicealicealicealicealice" },
		"for a site":       func(c *Claims) { c.Site = "blog" },
		"with deploy":      func(c *Claims) { c.Act = []string{ActRead, ActDeploy, ActGC} },
		"pb-api deploying": func(c *Claims) { c.Act = []string{ActDeploy} },
	} {
		c := ok
		edit(&c)
		if _, err := s.Sign(c); err == nil {
			t.Errorf("%s gc token was signed", name)
		}
	}
}

func TestParseKeysRefusesBadLists(t *testing.T) {
	good := b64.EncodeToString(make([]byte, ed25519.PublicKeySize))
	for _, list := range []string{
		`{}`, `[]`, `[{"kid":"","publicKey":"` + good + `"}]`, `[{"kid":"a","publicKey":"AAAA"}]`,
		`[{"kid":"a","publicKey":"` + good + `"},{"kid":"a","publicKey":"` + good + `"}]`,
	} {
		if _, err := ParseKeys([]byte(list)); err == nil {
			t.Errorf("accepted %s", list)
		}
	}
	if ReasonOf(nil) != "" || !strings.Contains((&Error{Reason: "x"}).Error(), "x") {
		t.Error("ReasonOf")
	}
}
