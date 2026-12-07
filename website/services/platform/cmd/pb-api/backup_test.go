package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

func TestBackupRestoreCheck(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "pb.db")
	env := map[string]string{"PB_API_DATABASE_URL": "sqlite:" + db, "PB_API_SECRET": testSecret}
	out := filepath.Join(dir, "backup.db")

	// Nothing to back up or check yet: no database is created for it.
	for _, args := range [][]string{{"backup", "-out", out}, {"check"}} {
		if code, _, stderr := runCmd(t, env, args...); code != 1 || !strings.Contains(stderr, "no database") {
			t.Errorf("%v: %d %s", args, code, stderr)
		}
	}
	if _, err := os.Stat(db); err == nil {
		t.Fatal("a database was created")
	}
	if code, _, _ := runCmd(t, env, "migrate", "up"); code != 0 {
		t.Fatal("migrate")
	}
	seedCommandDB(t, env["PB_API_DATABASE_URL"])

	code, stdout, stderr := runCmd(t, env, "backup", "-out", out)
	if code != 0 || !strings.Contains(stdout, "backed up") || !strings.Contains(stdout, out) {
		t.Fatalf("backup: %d %s %s", code, stdout, stderr)
	}
	if info, err := os.Stat(out); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("backup file: %v %v", info, err)
	}
	if code, _, _ := runCmd(t, env, "backup", "-out", out); code != 1 {
		t.Errorf("backup over a file: %d", code)
	}
	if code, stdout, _ := runCmd(t, env, "check"); code != 0 || !strings.Contains(stdout, "no problems") {
		t.Errorf("check: %d %s", code, stdout)
	}

	// The database is there: restoring needs -force.
	if code, _, stderr := runCmd(t, env, "restore", "-from", out); code != 1 || !strings.Contains(stderr, "-force") {
		t.Errorf("restore without -force: %d %s", code, stderr)
	}
	code, stdout, stderr = runCmd(t, env, "restore", "-from", out, "-force")
	if code != 0 || !strings.Contains(stdout, "restored") || !strings.Contains(stdout, "API tokens are kept") ||
		!strings.Contains(stdout, "no problems") {
		t.Fatalf("restore: %d %s %s", code, stdout, stderr)
	}
	if _, err := os.Stat(db + ".restore-tmp"); err == nil {
		t.Error("the restore copy is left")
	}
	code, stdout, _ = runCmd(t, env, "check", "-after-restore", "-revoke-api-tokens")
	if code != 0 || !strings.Contains(stdout, "deleted every API token") || !strings.Contains(stdout, "api_tokens           0 rows") {
		t.Errorf("check -after-restore: %d %s", code, stdout)
	}
	// Into a place with no database, no -force is needed.
	fresh := map[string]string{"PB_API_DATABASE_URL": "sqlite:" + filepath.Join(dir, "fresh.db")}
	if code, stdout, stderr := runCmd(t, fresh, "restore", "-from", out); code != 0 {
		t.Errorf("restore into a new place: %d %s %s", code, stdout, stderr)
	}
}

func TestBackupRefusals(t *testing.T) {
	dir := t.TempDir()
	env := map[string]string{"PB_API_DATABASE_URL": "sqlite:" + filepath.Join(dir, "pb.db")}
	pg := map[string]string{"PB_API_DATABASE_URL": "postgres://u:secretpw@localhost/db"}
	code, _, stderr := runCmd(t, pg, "backup", "-out", filepath.Join(dir, "b.db"))
	if code != 2 || !strings.Contains(stderr, `use: pg_dump -Fc --no-owner -f <file> "$PB_API_DATABASE_URL"`) ||
		strings.Contains(stderr, "secretpw") {
		t.Errorf("backup of PostgreSQL: %d %s", code, stderr)
	}
	if code, _, stderr := runCmd(t, pg, "restore", "-from", "x"); code != 2 || !strings.Contains(stderr, "pg_restore") {
		t.Errorf("restore to PostgreSQL: %d %s", code, stderr)
	}
	for _, args := range [][]string{{"backup"}, {"restore"}, {"check", "-revoke-api-tokens"}, {"check", "extra"}} {
		if code, _, _ := runCmd(t, env, args...); code != 2 {
			t.Errorf("%v: %d", args, code)
		}
	}
	junk := filepath.Join(dir, "junk.db")
	_ = os.WriteFile(junk, []byte("not a database, not at all, no"), 0o600)
	if code, _, stderr := runCmd(t, env, "restore", "-from", junk); code != 1 || !strings.Contains(stderr, "junk.db") {
		t.Errorf("restore of junk: %d %s", code, stderr)
	}
	if _, err := os.Stat(filepath.Join(dir, "pb.db")); err == nil {
		t.Error("junk was restored")
	}
}

// seedCommandDB writes a user with a session and an API token, and a project.
func seedCommandDB(t *testing.T, url string) {
	st, err := openStore(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	u := storetest.User(t, st, "alice")
	p, rev, _ := storetest.Project(t, st, u, "", store.Now())
	if err := st.AddProjectBytes(context.Background(), p.ID, rev.Size); err != nil {
		t.Fatal(err)
	}
	storetest.Credentials(t, st, u)
}
