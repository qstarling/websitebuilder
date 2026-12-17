package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/buildinfo"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains/dnstest"
)

const testSecret = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

func runCmd(t *testing.T, env map[string]string, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), args, &stdout, &stderr, func(k string) string { return env[k] })
	return code, stdout.String(), stderr.String()
}

func TestCommands(t *testing.T) {
	env := map[string]string{
		"PB_API_DATABASE_URL": "sqlite:" + filepath.Join(t.TempDir(), "pb.db"),
		"PB_API_SECRET":       testSecret,
	}
	if code, _, stderr := runCmd(t, env); code != 2 || !strings.Contains(stderr, "Usage") {
		t.Errorf("no command: %d %s", code, stderr)
	}
	if code, _, _ := runCmd(t, env, "nonsense"); code != 2 {
		t.Errorf("unknown command: %d", code)
	}
	// serve refuses while migrations are pending.
	if code, _, stderr := runCmd(t, env, "serve", "-dev", "-addr", "127.0.0.1:0"); code != 1 || !strings.Contains(stderr, "pending migrations") {
		t.Errorf("serve with pending migrations: %d %s", code, stderr)
	}
	if code, _, stderr := runCmd(t, env, "invite", "create"); code != 1 || !strings.Contains(stderr, "pending migrations") {
		t.Errorf("invite before migrating: %d %s", code, stderr)
	}
	code, stdout, stderr := runCmd(t, env, "migrate", "status")
	if code != 0 || !strings.Contains(stdout, "pending") {
		t.Errorf("status: %d %s %s", code, stdout, stderr)
	}
	if code, stdout, stderr := runCmd(t, env, "migrate", "up"); code != 0 || !strings.Contains(stdout, "applied") {
		t.Errorf("up: %d %s %s", code, stdout, stderr)
	}
	if code, stdout, _ := runCmd(t, env, "migrate", "up"); code != 0 || !strings.Contains(stdout, "no pending") {
		t.Errorf("up again: %d %s", code, stdout)
	}
	code, stdout, _ = runCmd(t, env, "invite", "create", "-days", "3")
	if code != 0 || !regexp.MustCompile(`^[a-z2-7]{26}\n$`).MatchString(stdout) {
		t.Errorf("invite: %d %q", code, stdout)
	}
	if code, _, stderr := runCmd(t, env, "user", "disable", "nobody"); code != 1 || !strings.Contains(stderr, "No user") {
		t.Errorf("disable nobody: %d %s", code, stderr)
	}
	if code, _, stderr := runCmd(t, env, "serve", "-public-url", "https://a.example.com", "-sites-url", "https://b.example.com"); code != 2 ||
		!strings.Contains(stderr, "same site") {
		t.Errorf("same-site guard: %d %s", code, stderr)
	}
	if code, _, stderr := runCmd(t, env, "serve", "-dev", "-dns-resolver", "nonsense"); code != 2 || !strings.Contains(stderr, "-dns-resolver") {
		t.Errorf("bad resolver: %d %s", code, stderr)
	}
	bad := map[string]string{"PB_API_DATABASE_URL": "mysql://u:secretpw@x/db", "PB_API_SECRET": testSecret}
	if code, _, stderr := runCmd(t, bad, "migrate", "up"); code != 1 || strings.Contains(stderr, "secretpw") {
		t.Errorf("bad URL: %d %s", code, stderr)
	}
}

// -dns-resolver sends domain checks to that server; without it they use the system's.
func TestResolver(t *testing.T) {
	dns := dnstest.Start(t)
	dns.SetTXT("_pb-verify.www.example.org", "pb-verify=abc")
	if resolver(&config.Config{}) != net.DefaultResolver {
		t.Error("no -dns-resolver should be the system's resolver")
	}
	got, err := resolver(&config.Config{DNSResolver: dns.Addr}).LookupTXT(context.Background(), "_pb-verify.www.example.org")
	if err != nil || !slices.Equal(got, []string{"pb-verify=abc"}) {
		t.Errorf("records %v %v", got, err)
	}
}

func TestVersionAndHealth(t *testing.T) {
	if code, stdout, _ := runCmd(t, nil, "version"); code != 0 || !strings.HasPrefix(stdout, "pb-api dev") {
		t.Errorf("version: %d %q", code, stdout)
	}
	var info buildinfo.Info
	if code, stdout, _ := runCmd(t, nil, "version", "-json"); code != 0 || json.Unmarshal([]byte(stdout), &info) != nil || info.Go != runtime.Version() {
		t.Errorf("version -json: %d %q", code, stdout)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	addr := srv.Listener.Addr().String()
	if code, _, stderr := runCmd(t, nil, "health", "-addr", addr); code != 0 {
		t.Errorf("health: %d %s", code, stderr)
	}
	srv.Close()
	if code, _, _ := runCmd(t, nil, "health", "-addr", addr); code != 1 {
		t.Errorf("health of nothing: %d", code)
	}
	if code, _, stderr := runCmd(t, nil, "health", "extra"); code != 2 || !strings.Contains(stderr, "Usage: pb-api health") {
		t.Errorf("health usage: %d %s", code, stderr)
	}
}

// A release build says what the linker was given.
func TestVersionLdflags(t *testing.T) {
	if testing.Short() {
		t.Skip("builds pb-api")
	}
	bin := filepath.Join(t.TempDir(), "pb-api")
	const pkg = "github.com/qstarling/websitebuilder/website/services/platform/internal/buildinfo"
	// -buildvcs=false: the checkout's state (vcs.modified) is no part of what the linker was given.
	build := exec.Command("go", "build", "-trimpath", "-buildvcs=false", "-o", bin,
		"-ldflags", "-X "+pkg+".Version=v9.8.7 -X "+pkg+".Commit=0123abc -X "+pkg+".Date=2026-12-01T00:00:00Z", ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	out, err := exec.Command(bin, "version", "-json").Output()
	var info buildinfo.Info
	if err != nil || json.Unmarshal(out, &info) != nil {
		t.Fatalf("version -json: %v %s", err, out)
	}
	if want := (buildinfo.Info{Version: "v9.8.7", Commit: "0123abc", Date: "2026-12-01T00:00:00Z", Go: runtime.Version()}); info != want {
		t.Errorf("got %+v, want %+v", info, want)
	}
}
