package store

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io/fs"

	"github.com/pressly/goose/v3"
)

// migrations holds each dialect's goose migrations, in migrations/<dialect>.
//
//go:embed migrations
var migrations embed.FS

// NewMigrations is the goose provider for a dialect's migrations on db.
func NewMigrations(dialect goose.Dialect, db *sql.DB, dir string) (*goose.Provider, error) {
	fsys, err := fs.Sub(migrations, "migrations/"+dir)
	if err != nil {
		return nil, err
	}
	return goose.NewProvider(dialect, db, fsys)
}

// Migrator is a store with migrations, and its connection pool for the
// operations that reach past the queries (checking and digesting tables).
type Migrator interface {
	Store
	Migrations() (*goose.Provider, error)
	DB() *sql.DB
}

// ErrPendingMigrations is returned by CheckMigrations when the database is
// behind the migrations this binary carries.
var ErrPendingMigrations = errors.New("the database has pending migrations: run `pb-api migrate up`, or serve with -migrate")

// CheckMigrations applies pending migrations when apply is set, and otherwise
// refuses to go on while any are pending: the queries assume the schema is current.
func CheckMigrations(ctx context.Context, m Migrator, apply bool) error {
	p, err := m.Migrations()
	if err != nil {
		return err
	}
	if apply {
		if _, err := p.Up(ctx); err != nil {
			return fmt.Errorf("migrate: %w", err)
		}
		return nil
	}
	pending, err := p.HasPending(ctx)
	if err != nil {
		return fmt.Errorf("check migrations: %w", err)
	}
	if pending {
		return ErrPendingMigrations
	}
	return nil
}

// RunTx runs fn in a transaction on db, rolling back unless fn returns nil.
func RunTx(ctx context.Context, db *sql.DB, fn func(*sql.Tx) error) (err error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback()
			panic(p)
		}
		if err != nil {
			_ = tx.Rollback()
		}
	}()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}
