// Package ops is pb-api's operations on a whole database: backing up a
// SQLite one, checking either kind after a restore, and ending the
// credentials a restored backup brought back.
package ops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
)

// Tables are pb-api's tables, each with the columns that order its rows.
var Tables = []struct{ Name, Order string }{
	{"users", "id"},
	{"credentials", "id"},
	{"recovery_codes", "id"},
	{"webauthn_ceremonies", "id"},
	{"sessions", "id_hash"},
	{"invites", "code_hash"},
	{"sites", "id"},
	{"site_members", "site_id, user_id"},
	{"projects", "id"},
	{"document_blobs", "project_id, sha256"},
	{"revisions", "id"},
	{"configurations", "id"},
	{"audit_events", "id"},
	{"api_tokens", "id"},
	{"api_token_sites", "token_id, site_id"},
	{"cli_logins", "device_code_hash"},
}

// ErrNewerSchema is returned for a database written by a newer pb-api.
var ErrNewerSchema = errors.New("backup from a newer pb-api")

// ErrInUse is returned by LockSQLite for a database another process has open.
var ErrInUse = errors.New("the database is in use: stop pb-api first")

// LockSQLite takes an exclusive lock on the SQLite database at path, without
// waiting, so nothing else is using it while the lock is held: a running
// pb-api holds a shared lock on its WAL database even while idle. release
// gives the lock back.
func LockSQLite(ctx context.Context, path string) (release func(), err error) {
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(0)")
	q.Add("_pragma", "locking_mode(EXCLUSIVE)")
	db, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	var n int
	if _, err = db.ExecContext(ctx, "BEGIN EXCLUSIVE"); err == nil {
		err = db.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_master").Scan(&n)
	}
	if err != nil {
		db.Close()
		if isBusy(err) {
			return nil, fmt.Errorf("%s: %w", path, ErrInUse)
		}
		return nil, fmt.Errorf("lock %s: %w", path, err)
	}
	return func() {
		_, _ = db.ExecContext(context.Background(), "ROLLBACK")
		db.Close()
	}, nil
}

// isBusy reports whether err is SQLite's SQLITE_BUSY (5), or one of its extended codes.
func isBusy(err error) bool {
	var coded interface{ Code() int }
	return errors.As(err, &coded) && coded.Code()&0xff == 5
}

// BackupSQLite writes a consistent copy of db to out, which must not exist.
// The copy is made by VACUUM INTO in a private folder next to out, checked,
// made readable by its owner only, synced, and only then moved to out, so out
// is never a partial or broken backup.
func BackupSQLite(ctx context.Context, db *sql.DB, out string) error {
	if _, err := os.Lstat(out); !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("%s exists already: a backup never overwrites a file", out)
	}
	dir, err := os.MkdirTemp(filepath.Dir(out), ".pb-api-backup-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	tmp := filepath.Join(dir, "backup.db")
	if _, err := db.ExecContext(ctx, "VACUUM INTO ?", tmp); err != nil {
		return fmt.Errorf("copy the database: %w", err)
	}
	if err := checkSQLiteFile(ctx, tmp); err != nil {
		return err
	}
	if err := syncPrivate(tmp); err != nil {
		return err
	}
	// A link fails when out exists, so a file made since the check above is kept.
	if err := os.Link(tmp, out); err != nil {
		return err
	}
	return SyncDir(filepath.Dir(out))
}

// checkSQLiteFile opens a SQLite file and runs its integrity check.
func checkSQLiteFile(ctx context.Context, path string) error {
	st, err := sqlitestore.Open(path)
	if err != nil {
		return err
	}
	defer st.Close()
	return IntegrityCheck(ctx, st.DB())
}

// IntegrityCheck runs SQLite's integrity check, which must answer "ok".
func IntegrityCheck(ctx context.Context, db *sql.DB) error {
	var result string
	if err := db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&result); err != nil {
		return fmt.Errorf("integrity check: %w", err)
	}
	if result != "ok" {
		return fmt.Errorf("integrity check: %s", result)
	}
	return nil
}

// syncPrivate makes a file readable by its owner only, and syncs it to disk.
func syncPrivate(path string) error {
	if err := os.Chmod(path, 0o600); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	err = f.Sync()
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

// SyncDir syncs a folder, so a file just linked or renamed into it stays there.
func SyncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// CheckSchema refuses a database whose schema is newer than this binary's
// newest migration: its queries would not know the newer tables.
func CheckSchema(ctx context.Context, m store.Migrator) error {
	p, err := m.Migrations()
	if err != nil {
		return err
	}
	current, newest, err := p.GetVersions(ctx)
	if err != nil {
		return fmt.Errorf("read the schema version: %w", err)
	}
	if current > newest {
		return fmt.Errorf("%w: its schema is version %d, and this pb-api knows up to %d", ErrNewerSchema, current, newest)
	}
	return nil
}

// AfterRestore ends what a restored backup brought back that may have been
// revoked since it was taken: every session, WebAuthn ceremony and CLI
// login, and every API token when revokeAPITokens is set. It records the
// restore in the audit log.
func AfterRestore(ctx context.Context, st store.Store, revokeAPITokens bool) error {
	return st.Tx(ctx, func(q store.Queries) error {
		deletes := []func(context.Context) error{q.DeleteAllSessions, q.DeleteAllCeremonies, q.DeleteAllCLILogins}
		target := "database"
		if revokeAPITokens {
			deletes = append(deletes, q.DeleteAllAPITokens)
			target = "database, api-tokens"
		}
		for _, del := range deletes {
			if err := del(ctx); err != nil {
				return err
			}
		}
		return q.CreateAuditEvent(ctx, store.AuditEvent{
			ID: store.NewID(store.PrefixAudit), Kind: "restore", Target: target, CreatedAt: store.Now(),
		})
	})
}

// Digest is, per table, the SHA-256 of its rows in key order: two databases
// of one dialect with equal digests hold the same rows.
func Digest(ctx context.Context, db *sql.DB) (map[string]string, error) {
	out := map[string]string{}
	for _, t := range Tables {
		sum, err := digestTable(ctx, db, t.Name, t.Order)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", t.Name, err)
		}
		out[t.Name] = sum
	}
	return out, nil
}

func digestTable(ctx context.Context, db *sql.DB, table, order string) (string, error) {
	rows, err := db.QueryContext(ctx, "SELECT * FROM "+table+" ORDER BY "+order)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return "", err
	}
	h := sha256.New()
	values := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range values {
		ptrs[i] = &values[i]
	}
	for rows.Next() {
		if err := rows.Scan(ptrs...); err != nil {
			return "", err
		}
		// %q quotes strings and byte slices, so no two rows print the same.
		fmt.Fprintf(h, "%q\n", values)
	}
	return fmt.Sprintf("%x", h.Sum(nil)), rows.Err()
}

// equalHash reports whether a blob's bytes have its SHA-256.
func equalHash(b store.Blob) bool {
	sum := sha256.Sum256(b.Bytes)
	return bytes.Equal(sum[:], b.SHA256)
}
