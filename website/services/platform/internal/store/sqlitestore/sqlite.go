// Package sqlitestore is the store on SQLite (modernc.org/sqlite, no cgo),
// for a single node.
package sqlitestore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"time"

	"github.com/pressly/goose/v3"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	db "github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore/sqlitedb"
)

// The dialect's types for what adapter.go converts: times are INTEGER
// microseconds since the Unix epoch.
type (
	dbTime          = int64
	dbNullTime      = sql.NullInt64
	dbLimit         = int64
	dbSchemaVersion = int64
)

func toTime(t time.Time) dbTime         { return t.UnixMicro() }
func fromTime(t dbTime) time.Time       { return time.UnixMicro(t).UTC() }
func toNullTime(t time.Time) dbNullTime { return dbNullTime{Int64: toTime(t), Valid: true} }
func nullTimeValue(t dbNullTime) dbTime { return t.Int64 }

// jsonTime reads a time from a JSON aggregate, where it is a number.
func jsonTime(raw json.RawMessage) (time.Time, error) {
	var micros int64
	if err := json.Unmarshal(raw, &micros); err != nil {
		return time.Time{}, fmt.Errorf("configuration time %s: %w", raw, err)
	}
	return fromTime(micros), nil
}

func isUniqueViolation(err error) bool {
	var e *sqlite.Error
	if !errors.As(err, &e) {
		return false
	}
	return e.Code() == sqlite3.SQLITE_CONSTRAINT_UNIQUE || e.Code() == sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY
}

// LockKey does nothing on SQLite: every transaction begins IMMEDIATE,
// taking the database's write lock, so writers are serialized already.
func (queries) LockKey(context.Context, string) error { return nil }

// Store is the SQLite store.
type Store struct {
	queries
	db *sql.DB
	// refsLock is the file RefTx and HoldAssetRefs lock (lockFile).
	refsLock string
}

var _ store.Store = (*Store)(nil)

// Open opens (creating if needed) the database file at path. Every
// connection has foreign keys on, WAL journalling and a busy timeout, and
// starts its transactions with BEGIN IMMEDIATE: a transaction that reads and
// then writes would otherwise fail outright, not wait, when another writer
// got there first.
func Open(path string) (*Store, error) {
	q := url.Values{}
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", fmt.Sprintf("busy_timeout(%d)", busyMillis))
	q.Add("_pragma", "synchronous(NORMAL)")
	q.Add("_pragma", fmt.Sprintf("journal_size_limit(%d)", journalSizeLimit))
	q.Set("_txlock", "immediate")
	path = canonical(path)
	conn, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	if err := conn.Ping(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	// Again, now the file is there: a dangling link resolves only now.
	return &Store{queries: queries{db.New(conn)}, db: conn, refsLock: canonical(path) + "-asset-refs.lock"}, nil
}

// canonical is path with its symbolic links resolved, or its folder's before
// the file is made, so every name of one database locks one refsLock.
func canonical(path string) string {
	if p, err := filepath.EvalSymlinks(path); err == nil {
		return p
	}
	if dir, err := filepath.EvalSymlinks(filepath.Dir(path)); err == nil {
		return filepath.Join(dir, filepath.Base(path))
	}
	return path
}

const (
	// journalSizeLimit is how large a WAL file may stay once a checkpoint
	// has reset it; Checkpoint truncates it to nothing.
	journalSizeLimit = 64 << 20
	// busyMillis is how long a connection waits for a lock before SQLITE_BUSY.
	busyMillis = 10000
	// checkpointBusyMillis is how long Checkpoint waits for the locks it
	// needs: short, so a checkpoint waiting on readers never holds up
	// writers for long.
	checkpointBusyMillis = 250
	// checkpointTries is how long Checkpoint keeps trying, checkpointRetry
	// apart, while another checkpoint holds the lock.
	checkpointTries = 2 * time.Second
	checkpointRetry = 5 * time.Millisecond
)

// Checkpoint copies the WAL into the database and truncates the WAL file to
// zero bytes. Under a steady load SQLite's automatic checkpoints never get a
// moment without readers, and the WAL grows by gigabytes; serve calls this
// every 5 seconds. Committing writers run those automatic checkpoints
// often, holding the checkpoint lock, so it tries again until checkpointTries
// is up. It reports whether the checkpoint completed: false means readers or
// writers were in the way, which the next call retries.
func (s *Store) Checkpoint(ctx context.Context) (bool, error) {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA busy_timeout(%d)", checkpointBusyMillis)); err != nil {
		return false, err
	}
	// The connection goes back to the pool with the pool's timeout.
	defer func() {
		_, _ = conn.ExecContext(context.WithoutCancel(ctx), fmt.Sprintf("PRAGMA busy_timeout(%d)", busyMillis))
	}()
	for end := time.Now().Add(checkpointTries); ; time.Sleep(checkpointRetry) {
		done, err := truncateWAL(ctx, conn)
		if done || err != nil || time.Now().After(end) {
			return done, err
		}
	}
}

// truncateWAL runs one TRUNCATE checkpoint, reporting whether it completed.
func truncateWAL(ctx context.Context, conn *sql.Conn) (bool, error) {
	var busy, logFrames, checkpointed int
	err := conn.QueryRowContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logFrames, &checkpointed)
	if isBusy(err) {
		return false, nil
	}
	return err == nil && busy == 0, err
}

func isBusy(err error) bool {
	var e *sqlite.Error
	return errors.As(err, &e) && e.Code()&0xff == sqlite3.SQLITE_BUSY
}

// Migrations returns the goose provider for this database's migrations.
func (s *Store) Migrations() (*goose.Provider, error) {
	return store.NewMigrations(goose.DialectSQLite3, s.db, "sqlite")
}

// DB is the connection pool, for tests that need to reach past the store.
func (s *Store) DB() *sql.DB { return s.db }

func (s *Store) Tx(ctx context.Context, fn func(store.Queries) error) error {
	return store.RunTx(ctx, s.db, func(tx *sql.Tx) error { return fn(queries{db.New(tx)}) })
}

// RefTx holds the database's asset references lock file shared, so that
// `pb-api assets gc` in another process waits for it too.
func (s *Store) RefTx(ctx context.Context, fn func(store.Queries) error) error {
	unlock, err := lockFile(s.refsLock, false)
	if err != nil {
		return err
	}
	defer unlock()
	return s.Tx(ctx, fn)
}

// HoldAssetRefs holds the lock file alone. Writers are serialized already, so
// fn reads outside a transaction, and other writes go on.
func (s *Store) HoldAssetRefs(ctx context.Context, fn func(store.Queries) error) error {
	unlock, err := lockFile(s.refsLock, true)
	if err != nil {
		return err
	}
	defer unlock()
	return fn(s.queries)
}

func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }
func (s *Store) OpenConnections() int           { return s.db.Stats().OpenConnections }
func (s *Store) Close() error                   { return s.db.Close() }
