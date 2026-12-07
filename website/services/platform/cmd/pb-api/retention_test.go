package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

func TestRetentionRun(t *testing.T) {
	env := map[string]string{"PB_API_DATABASE_URL": "sqlite:" + filepath.Join(t.TempDir(), "pb.db")}
	if code, _, _ := runCmd(t, env, "migrate", "up"); code != 0 {
		t.Fatal("migrate")
	}
	st, err := openStore(context.Background(), env["PB_API_DATABASE_URL"])
	if err != nil {
		t.Fatal(err)
	}
	u := storetest.User(t, st, "alice")
	old := store.Now().Add(-300 * retention.Day)
	p, _, cfg := storetest.Project(t, st, u, "", old)
	for _, d := range []string{`{"n":1}`, `{"n":2}`, `{"n":3}`} {
		if _, err := storetest.Push(st, &cfg, u.ID, []byte(d), store.KindAutosave, old); err != nil {
			t.Fatal(err)
		}
	}
	st.Close()

	code, stdout, stderr := runCmd(t, env, "retention", "run", "-dry-run")
	if code != 0 || !strings.Contains(stdout, "would prune "+p.ID+": 2 revisions, 14 bytes") {
		t.Fatalf("dry run: %d %s %s", code, stdout, stderr)
	}
	code, stdout, _ = runCmd(t, env, "retention", "run")
	if code != 0 || !strings.Contains(stdout, "pruned 2 revisions (14 bytes) in 1 projects") {
		t.Fatalf("run: %d %s", code, stdout)
	}
	if code, stdout, _ := runCmd(t, env, "retention", "run"); code != 0 || !strings.Contains(stdout, "pruned 0 revisions") {
		t.Errorf("again: %d %s", code, stdout)
	}
	for _, args := range [][]string{{"retention"}, {"retention", "run", "-retention", "maybe"}, {"retention", "run", "x"}} {
		if code, _, _ := runCmd(t, env, args...); code != 2 {
			t.Errorf("%v: %d", args, code)
		}
	}
}
