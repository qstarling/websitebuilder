package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ops"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
)

// The PostgreSQL tools' commands, which pb-api names instead of running them.
const (
	pgDumpHint    = `use: pg_dump -Fc --no-owner -f <file> "$` + config.EnvDatabaseURL + `"`
	pgRestoreHint = `use: pg_restore --no-owner --clean --if-exists -d "$` + config.EnvDatabaseURL + `" <file>, then pb-api check -after-restore`
)

// sqlitePath is the file a sqlite: URL names.
func sqlitePath(url string) (string, bool) { return strings.CutPrefix(url, "sqlite:") }

// openExisting opens the database, refusing to create a SQLite file that is not there.
func openExisting(ctx context.Context, url string) (store.Migrator, error) {
	if path, ok := sqlitePath(url); ok {
		if _, err := os.Stat(path); err != nil {
			return nil, fmt.Errorf("no database at %s: %w", path, err)
		}
	}
	return openStore(ctx, url)
}

// parseFlags parses a command's flags, or prints its usage and returns false.
func parseFlags(fs *flag.FlagSet, args []string, usage string, stderr io.Writer, ok func() bool) bool {
	fs.SetOutput(stderr)
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 || !ok() {
		fmt.Fprint(stderr, usage)
		return false
	}
	return true
}

// backup copies the SQLite database to a new file.
func backup(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	const usage = "Usage: pb-api backup -out <file>\n"
	fs := flag.NewFlagSet("backup", flag.ContinueOnError)
	out := fs.String("out", "", "the file to write the backup to (it must not exist)")
	if !parseFlags(fs, args, usage, stderr, func() bool { return *out != "" }) {
		return 2
	}
	url := databaseURL(getenv)
	if _, ok := sqlitePath(url); !ok {
		fmt.Fprintf(stderr, "pb-api backup copies SQLite databases; back up PostgreSQL with its own tools.\n%s\n", pgDumpHint)
		return 2
	}
	st, err := openExisting(ctx, url)
	if err != nil {
		return fail(stderr, err)
	}
	defer st.Close()
	if err := ops.BackupSQLite(ctx, st.DB(), *out); err != nil {
		return fail(stderr, err)
	}
	info, err := os.Stat(*out)
	if err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintf(stdout, "backed up %d bytes to %s\n", info.Size(), *out)
	return 0
}

// restore puts a backup in the SQLite database's place, then checks it. pb-api
// must be stopped: restore refuses a database something has open.
func restore(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	const usage = "Usage: pb-api restore -from <file> [-force] [-revoke-api-tokens]   (with pb-api stopped)\n"
	fs := flag.NewFlagSet("restore", flag.ContinueOnError)
	from := fs.String("from", "", "the backup to restore")
	force := fs.Bool("force", false, "replace the database that is there")
	revoke := fs.Bool("revoke-api-tokens", false, "also delete every API token (after a suspected compromise)")
	if !parseFlags(fs, args, usage, stderr, func() bool { return *from != "" }) {
		return 2
	}
	url := databaseURL(getenv)
	path, ok := sqlitePath(url)
	if !ok {
		fmt.Fprintf(stderr, "pb-api restore restores SQLite databases; restore PostgreSQL with its own tools.\n%s\n", pgRestoreHint)
		return 2
	}
	if err := replaceDatabase(ctx, *from, path, *force, *revoke); err != nil {
		return fail(stderr, err)
	}
	fmt.Fprintf(stdout, "restored %s to %s\n%s\n", *from, path, endedMessage(*revoke))
	st, err := openStore(ctx, url)
	if err != nil {
		return fail(stderr, err)
	}
	defer st.Close()
	return checkDatabase(ctx, st, false, false, stdout, stderr)
}

// replaceDatabase copies the backup next to the database and readies the
// copy (prepareBackup), then moves it into the database's place while
// holding the database's lock, so the database in place never holds the
// backup's credentials live, and never changes under a running pb-api.
func replaceDatabase(ctx context.Context, from, path string, force, revoke bool) error {
	tmp := path + ".restore-tmp"
	if err := os.Remove(tmp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	defer os.Remove(tmp) // fails harmlessly once renamed
	if err := copyPrivate(from, tmp); err != nil {
		return err
	}
	if err := prepareBackup(ctx, tmp, revoke); err != nil {
		return fmt.Errorf("%s: %w", from, err)
	}
	if _, err := os.Stat(path); err == nil {
		if !force {
			return fmt.Errorf("%s exists: pass -force to replace it", path)
		}
		release, err := ops.LockSQLite(ctx, path)
		if err != nil {
			return err
		}
		defer release()
	}
	for _, stale := range []string{path + "-wal", path + "-shm"} {
		if err := os.Remove(stale); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return ops.SyncDir(filepath.Dir(path))
}

// prepareBackup readies a copy of a backup: it runs the integrity check,
// refuses one from a newer pb-api, applies pending migrations (restoring is
// a deliberate act on one node, like serve -migrate), ends the credentials
// it brought back (ops.AfterRestore), and leaves it as one file.
func prepareBackup(ctx context.Context, path string, revoke bool) error {
	st, err := sqlitestore.Open(path)
	if err != nil {
		return err
	}
	defer st.Close()
	// One connection, so the journal mode can be changed at the end.
	st.DB().SetMaxOpenConns(1)
	if err := ops.IntegrityCheck(ctx, st.DB()); err != nil {
		return err
	}
	if err := ops.CheckSchema(ctx, st); err != nil {
		return err
	}
	if err := store.CheckMigrations(ctx, st, true); err != nil {
		return err
	}
	if err := ops.AfterRestore(ctx, st, revoke); err != nil {
		return err
	}
	// Out of WAL mode, the copy is wholly in its one file, which is what is moved.
	_, err = st.DB().ExecContext(ctx, "PRAGMA journal_mode=DELETE")
	return err
}

// copyPrivate copies a file to a new one only its owner can read, synced to disk.
func copyPrivate(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	return writePrivate(to, src)
}

// writePrivate writes r to a new file only its owner can read, synced to disk.
func writePrivate(path string, r io.Reader) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(f, r)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

// fail prints err and returns 1, a failed command's exit code.
func fail(stderr io.Writer, err error) int {
	fmt.Fprintln(stderr, err)
	return 1
}

// check prints the database's report, after ending restored credentials when asked.
func check(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	const usage = "Usage: pb-api check [-after-restore [-revoke-api-tokens]]\n"
	fs := flag.NewFlagSet("check", flag.ContinueOnError)
	after := fs.Bool("after-restore", false, "first end every session, WebAuthn ceremony and CLI login a restored backup brought back")
	revoke := fs.Bool("revoke-api-tokens", false, "with -after-restore, also delete every API token")
	if !parseFlags(fs, args, usage, stderr, func() bool { return *after || !*revoke }) {
		return 2
	}
	st, err := openExisting(ctx, databaseURL(getenv))
	if err != nil {
		return fail(stderr, err)
	}
	defer st.Close()
	return checkDatabase(ctx, st, *after, *revoke, stdout, stderr)
}

// checkDatabase refuses a schema that is not this binary's, runs
// AfterRestore when asked, and prints Check's report: 1 on any problem.
func checkDatabase(ctx context.Context, st store.Migrator, afterRestore, revoke bool, stdout, stderr io.Writer) int {
	if err := ops.CheckSchema(ctx, st); err != nil {
		return fail(stderr, err)
	}
	if err := store.CheckMigrations(ctx, st, false); err != nil {
		fmt.Fprintln(stderr, err)
		if afterRestore {
			fmt.Fprintln(stderr, "Once migrated, run pb-api check -after-restore: the restored sessions are not ended yet.")
		}
		return 1
	}
	if afterRestore {
		if err := ops.AfterRestore(ctx, st, revoke); err != nil {
			return fail(stderr, err)
		}
		fmt.Fprintln(stdout, endedMessage(revoke))
	}
	r, err := ops.Check(ctx, st)
	if err != nil {
		return fail(stderr, err)
	}
	r.Write(stdout)
	if !r.OK() {
		return 1
	}
	return 0
}

func endedMessage(revoke bool) string {
	if revoke {
		return "ended every session, WebAuthn ceremony and CLI login, and deleted every API token"
	}
	return "ended every session, WebAuthn ceremony and CLI login; API tokens are kept (-revoke-api-tokens deletes them)"
}
