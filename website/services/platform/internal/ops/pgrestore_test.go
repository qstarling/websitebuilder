package ops

import (
	"bytes"
	"database/sql"
	"maps"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

// Environment variables for the PostgreSQL restore test.
const (
	// EnvPGTools is a command prefix that runs pg_dump and pg_restore of the
	// server's version, such as `docker exec -i <container>`.
	EnvPGTools = "PB_API_TEST_PG_TOOLS"
	// EnvRequirePGTools=1 fails the test, instead of skipping it, when no such tools are found.
	EnvRequirePGTools = "PB_API_REQUIRE_PG_TOOLS"
)

// pgTools is the prefix to run pg_dump and pg_restore with: $PB_API_TEST_PG_TOOLS,
// or nothing when the local tools are of the server's major version.
func pgTools(t *testing.T, base string) []string {
	if prefix := os.Getenv(EnvPGTools); prefix != "" {
		return strings.Fields(prefix)
	}
	local, server := localPGMajor(), serverPGMajor(t, base)
	if local == server {
		return nil
	}
	msg := "the PostgreSQL restore test needs pg_dump and pg_restore of the server's version " + server +
		" (local: " + local + "): set $" + EnvPGTools
	if os.Getenv(EnvRequirePGTools) == "1" {
		t.Fatal(msg)
	}
	t.Skip(msg)
	return nil
}

var majorVersion = regexp.MustCompile(`\(PostgreSQL\) (\d+)`)

// localPGMajor is the major version of the local pg_dump and pg_restore, or "none".
func localPGMajor() string {
	var majors []string
	for _, tool := range []string{"pg_dump", "pg_restore"} {
		out, err := exec.Command(tool, "--version").Output()
		m := majorVersion.FindSubmatch(out)
		if err != nil || m == nil {
			return "none"
		}
		majors = append(majors, string(m[1]))
	}
	if majors[0] != majors[1] {
		return "mixed"
	}
	return majors[0]
}

func serverPGMajor(t *testing.T, base string) string {
	db, err := sql.Open("pgx", base)
	must(t, err)
	defer db.Close()
	var num int
	must(t, db.QueryRowContext(ctx, "SELECT current_setting('server_version_num')::int").Scan(&num))
	return strconv.Itoa(num / 10000)
}

func runTool(t *testing.T, prefix []string, stdin []byte, args ...string) []byte {
	t.Helper()
	argv := append(append([]string{}, prefix...), args...)
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Stdin = bytes.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%s: %v\n%s", args[0], err, stderr.String())
	}
	return out
}

// cleared are the tables AfterRestore empties or writes to.
var cleared = []string{"sessions", "webauthn_ceremonies", "cli_logins", "recovery_codes", "invites", "audit_events"}

func TestPostgresDumpAndRestore(t *testing.T) {
	base := storetest.PostgresURL(t)
	prefix := pgTools(t, base)
	schema := store.NewID("r_")
	st := storetest.OpenPostgresIn(t, schema)
	seed(t, st)
	before := digest(t, st)

	dump := runTool(t, prefix, nil, "pg_dump", "-Fc", "-n", schema, "-d", base)
	_, err := st.DB().ExecContext(ctx, "DROP SCHEMA "+schema+" CASCADE")
	must(t, err)
	runTool(t, prefix, dump, "pg_restore", "--no-owner", "-d", base)

	restored := storetest.OpenPostgresIn(t, schema)
	_, err = AfterRestore(ctx, restored, false)
	must(t, err)
	after := digest(t, restored)
	for _, table := range cleared {
		delete(before, table)
		delete(after, table)
	}
	if !maps.Equal(before, after) {
		t.Fatalf("digests differ:\n%v\n%v", before, after)
	}
	r := checkClean(t, restored)
	if r.Counts["sessions"] != 0 || r.Counts["api_tokens"] != 1 || r.Counts["revisions"] != 4 {
		t.Errorf("counts %v", r.Counts)
	}
}
