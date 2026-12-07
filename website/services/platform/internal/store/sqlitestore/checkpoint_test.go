package sqlitestore_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
)

func TestCheckpointTruncatesTheWAL(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "pb-api.db")
	s, err := sqlitestore.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	db := s.DB()
	if _, err := db.ExecContext(ctx, "CREATE TABLE t (b BLOB)"); err != nil {
		t.Fatal(err)
	}
	for range 50 {
		if _, err := db.ExecContext(ctx, "INSERT INTO t VALUES (randomblob(65536))"); err != nil {
			t.Fatal(err)
		}
	}
	if walSize(t, path) == 0 {
		t.Fatal("the writes left an empty WAL")
	}
	done, err := s.Checkpoint(ctx)
	if err != nil || !done {
		t.Fatalf("checkpoint: %v %v", done, err)
	}
	if n := walSize(t, path); n != 0 {
		t.Errorf("WAL is %d bytes after the checkpoint", n)
	}
	// The pool's connections keep their own busy timeout.
	var timeout int
	if err := db.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&timeout); err != nil || timeout != 10000 {
		t.Errorf("busy_timeout %d %v", timeout, err)
	}
}

func walSize(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path + "-wal")
	if err != nil {
		t.Fatal(err)
	}
	return info.Size()
}
