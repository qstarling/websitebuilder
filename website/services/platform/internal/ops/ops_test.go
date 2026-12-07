package ops

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

var ctx = context.Background()

func must(t testing.TB, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// seeded is a store with a user, their credentials and a project with a few revisions.
type seeded struct {
	user    store.User
	project store.Project
	cfg     store.Configuration
}

func seed(t *testing.T, st store.Store) seeded {
	t.Helper()
	u := storetest.User(t, st, "alice")
	p, rev, cfg := storetest.Project(t, st, u, "", store.Now())
	must(t, st.AddProjectBytes(ctx, p.ID, rev.Size))
	storetest.Credentials(t, st, u)
	s := seeded{user: u, project: p, cfg: cfg}
	for i := range 3 {
		must(t, s.push(st, i))
	}
	return s
}

// doc is the nth document push stores.
func doc(n int) []byte { return []byte(fmt.Sprintf(`{"schemaVersion":9,"n":%d}`, n)) }

// push stores a new document and advances the head to it, charging its size
// as pb-api does.
func (s *seeded) push(st store.Store, n int) error {
	doc := doc(n)
	rev := store.Revision{
		ID: store.NewID(store.PrefixRevision), ProjectID: s.project.ID, ParentID: s.cfg.RevisionID, ConfigurationID: s.cfg.ID,
		BlobSHA256: storetest.Sum(doc), Size: int64(len(doc)), SchemaVersion: 9, AuthorID: s.user.ID,
		Kind: store.KindAutosave, CreatedAt: store.Now(),
	}
	err := st.Tx(ctx, func(q store.Queries) error {
		if _, err := q.PutBlob(ctx, store.Blob{ProjectID: s.project.ID, SHA256: rev.BlobSHA256, Bytes: doc, Size: rev.Size}); err != nil {
			return err
		}
		if err := q.AddProjectBytes(ctx, s.project.ID, rev.Size); err != nil {
			return err
		}
		if err := q.CreateRevision(ctx, rev); err != nil {
			return err
		}
		return q.AdvanceConfiguration(ctx, s.cfg.ID, s.cfg.RevisionID, rev.ID, s.user.ID, rev.CreatedAt)
	})
	if err == nil {
		s.cfg.RevisionID = rev.ID
	}
	return err
}

func checkClean(t *testing.T, m store.Migrator) *Report {
	t.Helper()
	r, err := Check(ctx, m)
	must(t, err)
	if !r.OK() {
		t.Fatalf("problems: %v", r.Problems)
	}
	return r
}

func digest(t testing.TB, m store.Migrator) map[string]string {
	t.Helper()
	d, err := Digest(ctx, m.DB())
	must(t, err)
	return d
}

func TestBackupRestoresTheSameRows(t *testing.T) {
	st := storetest.OpenSQLite(t)
	seed(t, st)
	out := filepath.Join(t.TempDir(), "backup.db")
	must(t, BackupSQLite(ctx, st.DB(), out))
	info, err := os.Stat(out)
	must(t, err)
	if info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", info.Mode())
	}
	if err := BackupSQLite(ctx, st.DB(), out); err == nil || !strings.Contains(err.Error(), "exists") {
		t.Errorf("overwrote a backup: %v", err)
	}
	entries, _ := os.ReadDir(filepath.Dir(out))
	if len(entries) != 1 {
		t.Errorf("left behind: %v", entries)
	}
	restored, err := sqlitestore.Open(out)
	must(t, err)
	defer restored.Close()
	if want, got := digest(t, st), digest(t, restored); !maps.Equal(want, got) {
		t.Fatalf("digests differ:\n%v\n%v", want, got)
	}
	r := checkClean(t, restored)
	if r.Counts["revisions"] != 4 || r.Counts["document_blobs"] != 4 {
		t.Errorf("counts %v", r.Counts)
	}
}

func TestBackupWhileWriting(t *testing.T) {
	st := storetest.OpenSQLite(t)
	s := seed(t, st)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var pushErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		for n := 100; pushErr == nil; n++ {
			select {
			case <-stop:
				return
			default:
				pushErr = s.push(st, n)
			}
		}
	}()
	dir := t.TempDir()
	for i := range 3 {
		out := filepath.Join(dir, fmt.Sprintf("b%d.db", i))
		must(t, BackupSQLite(ctx, st.DB(), out))
		copy, err := sqlitestore.Open(out)
		must(t, err)
		checkClean(t, copy)
		copy.Close()
	}
	close(stop)
	wg.Wait()
	must(t, pushErr)
}

func TestCheckFindsProblems(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		a := seed(t, st)
		other, _, _ := storetest.Project(t, st, a.user, "", store.Now())
		// A changed byte in a document, and a head moved to another project's revision.
		_, err := st.DB().ExecContext(ctx, "UPDATE document_blobs SET bytes = $1 WHERE sha256 = $2",
			[]byte(`{"schemaVersion":9,"n":X}`), storetest.Sum(doc(0)))
		must(t, err)
		_, err = st.DB().ExecContext(ctx, "UPDATE configurations SET revision_id = $1 WHERE project_id = $2", a.cfg.RevisionID, other.ID)
		must(t, err)
		r, err := Check(ctx, st)
		must(t, err)
		text := strings.Join(r.Problems, "\n")
		for _, want := range []string{"does not match its hash", "is not one of its revisions", "records 0 bytes used"} {
			if !strings.Contains(text, want) {
				t.Errorf("no %q in:\n%s", want, text)
			}
		}
	})
}

func TestNewerSchemaIsRefused(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		_, err := st.DB().ExecContext(ctx, "INSERT INTO goose_db_version (version_id, is_applied) VALUES (9999, true)")
		must(t, err)
		if err := CheckSchema(ctx, st); !errors.Is(err, ErrNewerSchema) {
			t.Fatalf("got %v", err)
		}
		r, err := Check(ctx, st)
		if err != nil || r.OK() || !strings.Contains(r.Problems[0], "newer pb-api") {
			t.Fatalf("got %+v %v", r, err)
		}
	})
}

func TestAfterRestore(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		seed(t, st)
		count := func(table string) int64 {
			var n int64
			must(t, st.DB().QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(&n))
			return n
		}
		_, err := AfterRestore(ctx, st, false)
		must(t, err)
		for _, table := range []string{"sessions", "webauthn_ceremonies", "cli_logins", "recovery_codes", "invites"} {
			if n := count(table); n != 0 {
				t.Errorf("%s: %d rows", table, n)
			}
		}
		if count("api_tokens") != 1 || count("audit_events") != 1 {
			t.Errorf("tokens %d, audit %d", count("api_tokens"), count("audit_events"))
		}
		_, err = AfterRestore(ctx, st, true)
		must(t, err)
		if count("api_tokens") != 0 || count("audit_events") != 2 {
			t.Errorf("tokens %d, audit %d", count("api_tokens"), count("audit_events"))
		}
		checkClean(t, st)
	})
}

// TestBackupWithoutHardLinks backs up where links fail as on vfat: the
// backup is copied into place, and a file at out is still never replaced.
func TestBackupWithoutHardLinks(t *testing.T) {
	link = func(string, string) error { return &os.LinkError{Op: "link", Err: syscall.EPERM} }
	t.Cleanup(func() { link = os.Link })
	st := storetest.OpenSQLite(t)
	seed(t, st)
	dir := t.TempDir()
	out := filepath.Join(dir, "backup.db")
	must(t, BackupSQLite(ctx, st.DB(), out))
	if info, err := os.Stat(out); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("backup %v, %v", info, err)
	}
	restored, err := sqlitestore.Open(out)
	must(t, err)
	defer restored.Close()
	if want, got := digest(t, st), digest(t, restored); !maps.Equal(want, got) {
		t.Fatalf("restored rows differ")
	}

	// A file that appears after BackupSQLite's first check is kept.
	other := filepath.Join(dir, "other.db")
	link = func(string, string) error {
		must(t, os.WriteFile(other, []byte("mine"), 0o600))
		return &os.LinkError{Op: "link", Err: syscall.EPERM}
	}
	if err := BackupSQLite(ctx, st.DB(), other); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("backup over a new file: %v", err)
	}
	if data, _ := os.ReadFile(other); string(data) != "mine" {
		t.Fatalf("the new file was replaced: %q", data)
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".pb-api-backup-*")); len(left) != 0 {
		t.Errorf("left behind: %v", left)
	}
}
