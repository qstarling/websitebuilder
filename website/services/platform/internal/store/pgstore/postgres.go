// Package pgstore is the store on PostgreSQL, through pgx's database/sql
// driver, for when pb-api runs on more than one node.
package pgstore

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" driver
	"github.com/pressly/goose/v3"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	db "github.com/qstarling/websitebuilder/website/services/platform/internal/store/pgstore/pgdb"
)

// The dialect's types for what adapter_gen.go converts.
type (
	dbTime          = time.Time
	dbNullTime      = sql.NullTime
	dbLimit         = int32
	dbSchemaVersion = int32
)

func toTime(t time.Time) dbTime         { return t }
func fromTime(t dbTime) time.Time       { return store.Time(t) }
func toNullTime(t time.Time) dbNullTime { return dbNullTime{Time: t, Valid: true} }
func nullTimeValue(t dbNullTime) dbTime { return t.Time }

// jsonTime reads a time from a JSON aggregate, where it is an ISO 8601 string.
func jsonTime(raw json.RawMessage) (time.Time, error) {
	var t time.Time
	if err := json.Unmarshal(raw, &t); err != nil {
		return time.Time{}, fmt.Errorf("configuration time %s: %w", raw, err)
	}
	return store.Time(t), nil
}

func isUniqueViolation(err error) bool {
	var e *pgconn.PgError
	return errors.As(err, &e) && e.Code == "23505"
}

// LockKey takes a transaction-scoped advisory lock. Outside a transaction
// it is released at once, so it only serializes inside Tx.
func (q queries) LockKey(ctx context.Context, key string) error { return mapErr(q.q.LockKey(ctx, key)) }

// Store is the PostgreSQL store.
type Store struct {
	queries
	db *sql.DB
}

var _ store.Store = (*Store)(nil)

// Open connects to the database at url (postgres://…). The schema used is the
// first in the connection's search_path, so tests can give each test its own.
func Open(ctx context.Context, url string) (*Store, error) {
	conn, err := sql.Open("pgx", url)
	if err != nil {
		return nil, err
	}
	conn.SetMaxOpenConns(20)
	conn.SetMaxIdleConns(5)
	conn.SetConnMaxIdleTime(5 * time.Minute)
	if err := conn.PingContext(ctx); err != nil {
		conn.Close()
		// pgconn redacts the password from the errors it builds from a URL.
		return nil, fmt.Errorf("connect to PostgreSQL: %w", err)
	}
	return &Store{queries: queries{db.New(conn)}, db: conn}, nil
}

// Migrations returns the goose provider for this database's migrations.
func (s *Store) Migrations() (*goose.Provider, error) {
	return store.NewMigrations(goose.DialectPostgres, s.db, "postgres")
}

// DB is the connection pool, for tests that need to reach past the store.
func (s *Store) DB() *sql.DB { return s.db }

func (s *Store) Tx(ctx context.Context, fn func(store.Queries) error) error {
	return store.RunTx(ctx, s.db, func(tx *sql.Tx) error { return fn(queries{db.New(tx)}) })
}

func (s *Store) RefTx(ctx context.Context, fn func(store.Queries) error) error {
	return store.RunTx(ctx, s.db, func(tx *sql.Tx) error {
		q := queries{db.New(tx)}
		if err := q.q.LockSchemaKeyShared(ctx, store.LockAssetRefs); err != nil {
			return mapErr(err)
		}
		return fn(q)
	})
}

// HoldAssetRefs holds the lock alone on a connection of its own, across
// transactions, so that what fn writes with q is committed at once, while it
// holds.
func (s *Store) HoldAssetRefs(ctx context.Context, fn func(store.Queries) error) (err error) {
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	q := queries{db.New(conn)}
	if err := q.q.LockSchemaKeySession(ctx, store.LockAssetRefs); err != nil {
		return mapErr(err)
	}
	defer func() {
		if uerr := q.q.UnlockSchemaKeySession(context.WithoutCancel(ctx), store.LockAssetRefs); uerr != nil {
			// A connection that may still hold the lock does not go back to the pool.
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			err = errors.Join(err, uerr)
		}
	}()
	return fn(q)
}

func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }
func (s *Store) OpenConnections() int           { return s.db.Stats().OpenConnections }
func (s *Store) Close() error                   { return s.db.Close() }
