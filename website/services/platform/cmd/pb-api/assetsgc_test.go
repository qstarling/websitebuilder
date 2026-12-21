package main

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

func TestAssetsGC(t *testing.T) {
	dir := t.TempDir()
	_, pem, _ := tokens.GenerateKey()
	key := filepath.Join(dir, "signing.pem")
	if err := os.WriteFile(key, pem, 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PB_API_DATABASE_URL": "sqlite:" + filepath.Join(dir, "pb.db")}
	if code, _, _ := runCmd(t, env, "migrate", "up"); code != 0 {
		t.Fatal("migrate")
	}
	st, err := openStore(context.Background(), env["PB_API_DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	u := storetest.User(t, st, "alice")
	_, _, cfg := storetest.Project(t, st, u, "", store.Now())
	if _, err := storetest.Push(st, &cfg, u.ID, []byte(`{"assets":{"img-0123456789abcdef":{"id":"img-0123456789abcdef"}}}`), store.KindCheckpoint, store.Now()); err != nil {
		t.Fatal(err)
	}
	st.Close()

	out := filepath.Join(dir, "live.json")
	if code, stdout, stderr := runCmd(t, env, "assets", "gc", "-out", out); code != 0 || !strings.Contains(stdout, "live: 1 ids, 0 hashes, 0 files") {
		t.Fatalf("-out: %d %s %s", code, stdout, stderr)
	}
	var live assetgc.Live
	if data, _ := os.ReadFile(out); json.Unmarshal(data, &live) != nil || len(live.IDs) != 1 || live.IDs[0] != "img-0123456789abcdef" {
		t.Errorf("live.json %+v", live)
	}

	var marks []assetgc.Mark
	assets := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var m assetgc.Mark
		if zr, err := gzip.NewReader(r.Body); err == nil {
			json.NewDecoder(zr).Decode(&m)
		}
		marks = append(marks, m)
		json.NewEncoder(w).Encode(assetgc.Report{DryRun: m.DryRun, Owned: 4, Quarantined: []string{"img-aaaaaaaaaaaaaaaa"}})
	}))
	defer assets.Close()
	if code, _, stderr := runCmd(t, env, "assets", "gc", "-assets-url", assets.URL); code != 2 || !strings.Contains(stderr, "needs -host-url") {
		t.Errorf("a collecting mark without pb-host: %d %s", code, stderr)
	}
	if code, _, stderr := runCmd(t, env, "assets", "gc", "-dry-run", "-assets-url", "http://assets.example.com"); code != 2 || !strings.Contains(stderr, "use https://") {
		t.Errorf("plain http to a public name: %d %s", code, stderr)
	}
	if code, _, stderr := runCmd(t, env, "assets", "gc", "-assets-url", assets.URL, "-host-url", "none"); code != 1 || !strings.Contains(stderr, "signing key") {
		t.Errorf("without a key: %d %s", code, stderr)
	}
	// pb-host's linked files take a gc token too, even for a live set alone.
	if code, _, stderr := runCmd(t, env, "assets", "gc", "-out", out, "-host-url", "http://127.0.0.1:1"); code != 1 || !strings.Contains(stderr, "signing key") {
		t.Errorf("pb-host without a key: %d %s", code, stderr)
	}
	env["PB_API_SIGNING_KEY_FILE"] = key
	code, stdout, stderr := runCmd(t, env, "assets", "gc", "-dry-run", "-force", "-assets-url", assets.URL)
	if code != 0 || !strings.Contains(stdout, "owned 4") || !strings.Contains(stdout, "would have quarantined [img-aaaaaaaaaaaaaaaa]") {
		t.Fatalf("send: %d %s %s", code, stdout, stderr)
	}
	if len(marks) != 1 || !marks[0].DryRun || !marks[0].Force || len(marks[0].Live.IDs) != 1 {
		t.Errorf("marks %+v", marks)
	}
	for _, args := range [][]string{{"assets"}, {"assets", "gc"}, {"assets", "gc", "-out", out, "x"}} {
		if code, _, _ := runCmd(t, env, args...); code != 2 {
			t.Errorf("%v: %d", args, code)
		}
	}
}
