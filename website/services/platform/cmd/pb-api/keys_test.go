package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

func TestKeysAndSiteClaim(t *testing.T) {
	dir := t.TempDir()
	env := map[string]string{
		"PB_API_DATABASE_URL": "sqlite:" + filepath.Join(dir, "pb.db"),
		"PB_API_SECRET":       testSecret,
	}
	key := filepath.Join(dir, "signing.pem")
	code, stdout, stderr := runCmd(t, env, "keys", "generate", "-out", key)
	if code != 0 || !strings.Contains(stderr, "PB_API_SIGNING_KEY_FILE") {
		t.Fatalf("keys generate: %d %s", code, stderr)
	}
	var list []tokens.PublicKey
	if err := json.Unmarshal([]byte(stdout), &list); err != nil || len(list) != 1 {
		t.Fatalf("public keys %q: %v", stdout, err)
	}
	info, err := os.Stat(key)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", info, err)
	}
	data, _ := os.ReadFile(key)
	parsed, err := tokens.ParsePrivateKey(data)
	if err != nil || tokens.NewSigner(parsed).PublicKey() != list[0] {
		t.Fatalf("the key does not match its public key: %v", err)
	}
	// keys public merges keys' public halves, and needs keys only their owner reads.
	second := filepath.Join(dir, "second.pem")
	if code, _, _ := runCmd(t, env, "keys", "generate", "-out", second); code != 0 {
		t.Fatal("generate a second key")
	}
	code, stdout, stderr = runCmd(t, env, "keys", "public", key, second)
	var merged []tokens.PublicKey
	if err := json.Unmarshal([]byte(stdout), &merged); code != 0 || err != nil || len(merged) != 2 || merged[0] != list[0] {
		t.Fatalf("keys public: %d %s %s", code, stdout, stderr)
	}
	if code, _, stderr := runCmd(t, env, "keys", "public", key, key); code != 1 || !strings.Contains(stderr, "twice") {
		t.Errorf("a key twice: %d %s", code, stderr)
	}
	_ = os.Chmod(second, 0o644)
	if code, _, stderr := runCmd(t, env, "keys", "public", second); code != 1 || !strings.Contains(stderr, "chmod 600") {
		t.Errorf("a readable key: %d %s", code, stderr)
	}
	// It never overwrites a key; with -if-missing it keeps it, and prints its public key.
	if code, _, _ := runCmd(t, env, "keys", "generate", "-out", key); code != 1 {
		t.Errorf("overwrote a key: %d", code)
	}
	if code, stdout, stderr := runCmd(t, env, "keys", "generate", "-out", key, "-if-missing"); code != 0 ||
		!strings.Contains(stderr, "kept") || stdout != mustJSON(t, list) {
		t.Errorf("-if-missing: %d %s %s", code, stdout, stderr)
	}
	if after, _ := os.ReadFile(key); string(after) != string(data) {
		t.Error("-if-missing replaced the key")
	}
	fresh := filepath.Join(dir, "fresh.pem")
	if code, _, _ := runCmd(t, env, "keys", "generate", "-out", fresh, "-if-missing"); code != 0 {
		t.Error("-if-missing without a key")
	}
	// keys public -out replaces the list, readable by the verifiers.
	listFile := filepath.Join(dir, "deploy-keys.json")
	_ = os.WriteFile(listFile, []byte("old"), 0o600)
	if code, stdout, _ := runCmd(t, env, "keys", "public", "-out", listFile, key); code != 0 || stdout != "" {
		t.Errorf("keys public -out: %d %q", code, stdout)
	}
	if got, _ := os.ReadFile(listFile); string(got) != mustJSON(t, list) {
		t.Errorf("list file %q", got)
	}
	if info, err := os.Stat(listFile); err != nil || info.Mode().Perm() != 0o644 {
		t.Errorf("list file mode: %v %v", info, err)
	}
	if code, _, _ := runCmd(t, env, "keys", "public", "-out", filepath.Join(dir, "none", "keys.json"), key); code != 1 {
		t.Errorf("keys public -out to a missing folder: %d", code)
	}
	for _, args := range [][]string{{"keys"}, {"keys", "generate"}, {"keys", "public"}, {"keys", "public", "-out", "x"}, {"site"}, {"site", "claim", "-name", "blog"},
		{"site", "claim", "-name", "Bad Name", "-owner", "a"}} {
		if code, _, _ := runCmd(t, env, args...); code != 2 {
			t.Errorf("%v: %d", args, code)
		}
	}

	// serve reads the key from the environment, and refuses a broken one.
	broken := filepath.Join(dir, "broken.pem")
	_ = os.WriteFile(broken, []byte("nope"), 0o600)
	withKey := map[string]string{"PB_API_SECRET": testSecret, "PB_API_SIGNING_KEY_FILE": broken}
	if code, _, stderr := runCmd(t, withKey, "serve", "-dev"); code != 2 || !strings.Contains(stderr, "PB_API_SIGNING_KEY_FILE") {
		t.Errorf("a broken key: %d %s", code, stderr)
	}

	if code, _, _ := runCmd(t, env, "migrate", "up"); code != 0 {
		t.Fatal("migrate")
	}
	if code, _, stderr := runCmd(t, env, "site", "claim", "-name", "blog", "-owner", "alice"); code != 1 || !strings.Contains(stderr, "No user") {
		t.Errorf("claim for nobody: %d %s", code, stderr)
	}
	ctx := context.Background()
	st, err := openStore(ctx, env["PB_API_DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	alice := store.User{ID: store.NewID(store.PrefixUser), Username: "alice", DisplayName: "A", WebAuthnHandle: []byte("a"),
		QuotaBytes: 1, CreatedAt: store.Now()}
	if err := st.CreateUser(ctx, alice); err != nil {
		t.Fatal(err)
	}
	if code, stdout, stderr := runCmd(t, env, "site", "claim", "-name", "blog", "-owner", "alice"); code != 0 || !strings.Contains(stdout, "claimed blog") {
		t.Errorf("claim: %d %s %s", code, stdout, stderr)
	}
	if code, _, stderr := runCmd(t, env, "site", "claim", "-name", "blog", "-owner", "alice"); code != 1 || !strings.Contains(stderr, "already") {
		t.Errorf("claim twice: %d %s", code, stderr)
	}
	site, err := st.GetSiteByName(ctx, "blog")
	if err != nil {
		t.Fatal(err)
	}
	if role, err := st.GetSiteRole(ctx, site.ID, alice.ID); err != nil || role != store.RoleOwner {
		t.Errorf("role %q %v", role, err)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(data) + "\n"
}
