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
	q.Add("_pragma", "busy_timeout(10000)")
	q.Add("_pragma", "synchronous(NORMAL)")
	q.Set("_txlock", "immediate")
	conn, err := sql.Open("sqlite", "file:"+path+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	if err := conn.Ping(); err != nil {
		conn.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return &Store{queries: queries{db.New(conn)}, db: conn}, nil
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

func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }
func (s *Store) OpenConnections() int           { return s.db.Stats().OpenConnections }
func (s *Store) Close() error                   { return s.db.Close() }
