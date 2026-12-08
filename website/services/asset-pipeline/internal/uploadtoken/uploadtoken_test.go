package uploadtoken

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// The vectors pb-api's tests write; pb-api, pb-host and this verifier all run them.
const vectorsFile = "../../../platform/internal/tokens/testdata/vectors.json"

func TestSharedVectors(t *testing.T) {
	data, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Now   int64           `json:"now"`
		Keys  json.RawMessage `json:"keys"`
		Cases []struct {
			Name, Token, Audience, Site, Action, Want, Sub string
		} `json:"cases"`
		KeyLists []struct {
			Name, JSON, Want string
		} `json:"keyLists"`
	}
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	keys, err := ParseKeys(v.Keys)
	if err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) < 30 {
		t.Fatalf("only %d vectors", len(v.Cases))
	}
	if len(v.KeyLists) < 6 {
		t.Fatalf("only %d key lists", len(v.KeyLists))
	}
	for _, c := range v.KeyLists {
		t.Run("key list: "+c.Name, func(t *testing.T) {
			_, err := ParseKeys([]byte(c.JSON))
			if got := map[bool]string{true: "ok", false: "invalid"}[err == nil]; got != c.Want {
				t.Fatalf("got %s (%v), want %s", got, err, c.Want)
			}
		})
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			claims, err := Verify(keys, c.Token, c.Audience, time.Unix(v.Now, 0))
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

func TestParseKeysRefusesBadLists(t *testing.T) {
	good := b64.EncodeToString(make([]byte, 32))
	for _, list := range []string{`{}`, `[]`, `[{"kid":"","publicKey":"` + good + `"}]`, `[{"kid":"a","publicKey":"AAAA"}]`,
		`[{"kid":"a","publicKey":"` + good + `"},{"kid":"a","publicKey":"` + good + `"}]`} {
		if _, err := ParseKeys([]byte(list)); err == nil {
			t.Errorf("accepted %s", list)
		}
	}
	if ReasonOf(nil) != "" || (&Error{Reason: "x"}).Error() != "upload token: x" {
		t.Error("errors")
	}
}
