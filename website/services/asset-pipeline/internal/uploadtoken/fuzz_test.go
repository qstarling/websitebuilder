package uploadtoken

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// FuzzVerify checks, as pb-api's FuzzVerify does, that no token makes Verify
// panic, that an accepted token's payload is exactly json.Marshal of its
// claims, and that changing any one byte of an accepted token makes it refused.
func FuzzVerify(f *testing.F) {
	data, err := os.ReadFile(vectorsFile)
	if err != nil {
		f.Fatal(err)
	}
	var v struct {
		Now   int64           `json:"now"`
		Keys  json.RawMessage `json:"keys"`
		Cases []struct{ Token string }
	}
	if err := json.Unmarshal(data, &v); err != nil {
		f.Fatal(err)
	}
	keys, err := ParseKeys(v.Keys)
	if err != nil {
		f.Fatal(err)
	}
	for _, c := range v.Cases {
		f.Add(c.Token)
	}
	now := time.Unix(v.Now, 0)
	f.Fuzz(func(t *testing.T, token string) {
		for _, aud := range []string{Audience, "pb-host"} {
			c, err := Verify(keys, token, aud, now)
			if err != nil {
				continue
			}
			checkCanonical(t, token, c)
			for i := range len(token) {
				flipped := token[:i] + string(token[i]^1) + token[i+1:]
				if _, err := Verify(keys, flipped, aud, now); err == nil {
					t.Fatalf("accepted %q with byte %d changed", flipped, i)
				}
			}
		}
	})
}

// checkCanonical checks that an accepted token's payload is json.Marshal of its claims.
func checkCanonical(t *testing.T, token string, c Claims) {
	t.Helper()
	payloadB64, _, _ := strings.Cut(strings.TrimPrefix(token, Prefix), ".")
	payload, err := b64.DecodeString(payloadB64)
	if err != nil {
		t.Fatalf("accepted a payload that is not base64url: %q", token)
	}
	want, err := json.Marshal(c)
	if err != nil || !bytes.Equal(want, payload) {
		t.Fatalf("accepted payload %q, whose claims encode as %q (%v)", payload, want, err)
	}
}
