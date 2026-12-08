package tokens

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

// fuzzVectors reads the shared vectors: their tokens seed FuzzVerify, and
// their keys and clock let the seeds be accepted.
func fuzzVectors(f *testing.F) Vectors {
	data, err := os.ReadFile(vectorsFile)
	if err != nil {
		f.Fatal(err)
	}
	var v Vectors
	if err := json.Unmarshal(data, &v); err != nil {
		f.Fatal(err)
	}
	return v
}

// FuzzVerify checks that no token makes Verify panic, that an accepted
// token's payload is exactly the canonical encoding of its claims, and that
// changing any one byte of an accepted token makes it refused.
func FuzzVerify(f *testing.F) {
	v := fuzzVectors(f)
	keyJSON, _ := json.Marshal(v.Keys)
	keys, err := ParseKeys(keyJSON)
	if err != nil {
		f.Fatal(err)
	}
	for _, c := range v.Cases {
		f.Add(c.Token)
	}
	now := func() time.Time { return time.Unix(v.Now, 0) }
	verifiers := []*Verifier{
		{Keys: keys, Audience: AudienceHost, Now: now},
		{Keys: keys, Audience: AudienceAssets, Now: now},
	}
	f.Fuzz(func(t *testing.T, token string) {
		for _, ver := range verifiers {
			c, err := ver.Verify(token)
			if err != nil {
				continue
			}
			checkCanonical(t, token, c)
			for i := range len(token) {
				flipped := token[:i] + string(token[i]^1) + token[i+1:]
				if _, err := ver.Verify(flipped); err == nil {
					t.Fatalf("accepted %q with byte %d changed", flipped, i)
				}
			}
		}
	})
}

// checkCanonical checks that an accepted token's payload is what canonical writes for its claims.
func checkCanonical(t *testing.T, token string, c Claims) {
	t.Helper()
	payloadB64, _, _ := strings.Cut(strings.TrimPrefix(token, Prefix), ".")
	payload, err := b64.DecodeString(payloadB64)
	if err != nil {
		t.Fatalf("accepted a payload that is not base64url: %q", token)
	}
	want, err := c.canonical()
	if err != nil || !bytes.Equal(want, payload) {
		t.Fatalf("accepted payload %q, whose claims encode as %q (%v)", payload, want, err)
	}
}

// FuzzParseKeys checks that no key list makes ParseKeys panic, and that
// every key it accepts is under its own kid.
func FuzzParseKeys(f *testing.F) {
	v := fuzzVectors(f)
	for _, l := range v.KeyLists {
		f.Add([]byte(l.JSON))
	}
	keyJSON, _ := json.Marshal(v.Keys)
	f.Add(keyJSON)
	f.Fuzz(func(t *testing.T, data []byte) {
		keys, err := ParseKeys(data)
		if err != nil {
			return
		}
		if len(keys) == 0 {
			t.Fatal("accepted an empty key list")
		}
		for kid, key := range keys {
			if KeyID(key) != kid {
				t.Fatalf("key under kid %q has kid %q", kid, KeyID(key))
			}
		}
	})
}
