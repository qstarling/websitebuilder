package server

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/uploadtoken"
)

// keyList is the key file pb-api writes for keys.
func keyList(keys ...ed25519.PrivateKey) []byte {
	type entry struct {
		Kid       string `json:"kid"`
		PublicKey string `json:"publicKey"`
	}
	var list []entry
	for _, k := range keys {
		pub := k.Public().(ed25519.PublicKey)
		list = append(list, entry{uploadtoken.KeyID(pub), base64.RawURLEncoding.EncodeToString(pub)})
	}
	data, _ := json.Marshal(list)
	return data
}

// eventually waits up to five seconds for ok.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !ok(); {
		if time.Now().After(deadline) {
			t.Fatalf("never: %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestKeyFileIsReadAgainWhenItChanges(t *testing.T) {
	path := filepath.Join(t.TempDir(), "keys.json")
	write := func(data []byte) {
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(keyList(testKey))
	keys, err := OpenKeyFile(path, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go keys.Watch(ctx, 5*time.Millisecond)
	s := newServer(t, func(c *Config) {
		c.DeployKeys, c.DeployKeyFailures, c.MetricsToken = keys.Current, keys.Failures, "m"
	})
	next := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{4}, ed25519.SeedSize))
	token := uploadTokenWith(t, next, nil)
	if rec := uploadWith(t, s, "x.jpg", testJPEG(t, 20, 20), token); rec.Code != http.StatusUnauthorized || errorCode(t, rec) != "token-expired" {
		t.Fatalf("a key not listed yet: %d %s", rec.Code, rec.Body)
	}

	write(keyList(testKey, next))
	eventually(t, "the second key is read", func() bool { return len(keys.Current()) == 2 })
	if rec := uploadWith(t, s, "x.jpg", testJPEG(t, 20, 20), token); rec.Code != http.StatusCreated {
		t.Fatalf("the second key: %d %s", rec.Code, rec.Body)
	}

	// A broken file keeps the keys, and counts the failure until it is mended.
	write([]byte("not json"))
	eventually(t, "a failure is counted", func() bool { return keys.Failures() > 0 })
	if len(keys.Current()) != 2 {
		t.Fatal("the keys were dropped")
	}
	metrics := do(s, withToken(httpGet("/metrics"), "m")).Body.String()
	if !strings.Contains(metrics, "pb_assets_deploy_keys 2") || strings.Contains(metrics, "pb_assets_deploy_keys_reload_failures_total 0") {
		t.Errorf("metrics:\n%s", metrics)
	}
	write(keyList(next))
	eventually(t, "the mended file is read", func() bool { return len(keys.Current()) == 1 })

	write([]byte("[]"))
	if _, err := OpenKeyFile(path, slog.Default()); err == nil {
		t.Error("an empty key list was opened")
	}
}

// A swap that keeps the size and modification time is seen, and a file left
// broken is counted once, however many checks see it.
func TestKeyFileComparesContent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "keys.json")
	next := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{5}, ed25519.SeedSize))
	if err := os.WriteFile(path, keyList(testKey), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	keys, err := OpenKeyFile(path, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	replace := func(data []byte) {
		t.Helper()
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
			t.Fatal(err)
		}
	}
	replace(keyList(next))
	keys.check()
	if _, ok := keys.Current()[uploadtoken.KeyID(next.Public().(ed25519.PublicKey))]; !ok {
		t.Fatal("a same-size, same-time swap was missed")
	}
	replace([]byte("broken"))
	for range 3 {
		keys.check()
	}
	replace([]byte("broken, differently"))
	keys.check()
	keys.check()
	if got := keys.Failures(); got != 2 {
		t.Fatalf("%d failures for two broken contents", got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	keys.check()
	keys.check()
	if got := keys.Failures(); got != 3 || len(keys.Current()) != 1 {
		t.Fatalf("a missing file: %d failures, %d keys", got, len(keys.Current()))
	}
}
