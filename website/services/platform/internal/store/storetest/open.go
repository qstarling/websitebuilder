// Package storetest is the conformance suite every store passes, and opens
// a fresh, migrated store of each kind for tests elsewhere.
//
// PostgreSQL tests need $PB_API_TEST_POSTGRES_URL. Without it they are
// skipped, unless $PB_API_REQUIRE_POSTGRES=1 (as in CI), when they fail.
// Each test gets a schema of its own, dropped when it ends.
package storetest

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" driver

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/pgstore"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
)

// Environment variables for the PostgreSQL tests.
const (
	EnvPostgresURL     = "PB_API_TEST_POSTGRES_URL"
	EnvRequirePostgres = "PB_API_REQUIRE_POSTGRES"
)

// TestStore is a migrated store and its connection pool.
type TestStore = store.Migrator

// Dialect opens a fresh store of one kind for a test.
type Dialect struct {
	Name string
	Open func(t testing.TB) TestStore
}

// Dialects are the stores to run a test against.
var Dialects = []Dialect{
	{Name: "sqlite", Open: OpenSQLite},
	{Name: "postgres", Open: OpenPostgres},
}

// Each runs fn as a subtest per dialect.
func Each(t *testing.T, fn func(t *testing.T, open func(testing.TB) TestStore)) {
	for _, d := range Dialects {
		t.Run(d.Name, func(t *testing.T) { fn(t, d.Open) })
	}
}

// OpenSQLite opens a migrated SQLite store in a temporary folder.
func OpenSQLite(t testing.TB) TestStore {
	t.Helper()
	s, err := sqlitestore.Open(filepath.Join(t.TempDir(), "pb-api.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	migrate(t, s)
	return s
}

// OpenPostgres opens a migrated PostgreSQL store in a new schema.
func OpenPostgres(t testing.TB) TestStore {
	t.Helper()
	return OpenPostgresIn(t, store.NewID("t_")) // lowercase letters and digits: safe unquoted
}

// PostgresURL is the test server's URL, or skips (or fails, when PostgreSQL
// is required) the test without one.
func PostgresURL(t testing.TB) string {
	t.Helper()
	base := os.Getenv(EnvPostgresURL)
	if base == "" {
		if os.Getenv(EnvRequirePostgres) == "1" {
			t.Fatalf("$%s=1 but $%s is not set", EnvRequirePostgres, EnvPostgresURL)
		}
		t.Skipf("PostgreSQL tests need $%s", EnvPostgresURL)
	}
	return base
}

// OpenPostgresIn opens a migrated PostgreSQL store in schema, a name safe
// unquoted, creating it when it does not exist and dropping it when the
// test ends. Opened again, it reaches what the earlier store wrote.
func OpenPostgresIn(t testing.TB, schema string) TestStore {
	t.Helper()
	base := PostgresURL(t)
	admin, err := sql.Open("pgx", base)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := admin.ExecContext(ctx, "CREATE SCHEMA IF NOT EXISTS "+schema); err != nil {
		admin.Close()
		t.Fatalf("create schema: %v", err)
	}
	t.Cleanup(func() {
		_, _ = admin.ExecContext(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
		admin.Close()
	})
	s, err := pgstore.Open(ctx, withSearchPath(t, base, schema))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	migrate(t, s)
	return s
}

func withSearchPath(t testing.TB, base, schema string) string {
	u, err := url.Parse(base)
	if err != nil {
		t.Fatalf("$%s is not a URL", EnvPostgresURL)
	}
	q := u.Query()
	q.Set("search_path", schema)
	u.RawQuery = q.Encode()
	return u.String()
}

func migrate(t testing.TB, s store.Migrator) {
	t.Helper()
	if err := store.CheckMigrations(context.Background(), s, true); err != nil {
		t.Fatal(err)
	}
}
