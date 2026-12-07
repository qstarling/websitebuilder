package loadtest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/docschema"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/httpapi"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// TestLoadSmoke runs a short load on each database: it must answer no 5xx,
// move no head (each user pushes alone), and keep every push.
func TestLoadSmoke(t *testing.T) {
	if testing.Short() {
		t.Skip("load test")
	}
	for _, d := range storetest.Dialects {
		t.Run(d.Name, func(t *testing.T) {
			t.Parallel()
			res := runSmoke(t, d.Open(t))
			report(t, d.Name, res)
			check(t, res)
		})
	}
}

func runSmoke(t *testing.T, st storetest.TestStore) Result {
	ts := httptest.NewUnstartedServer(nil)
	origin := fmt.Sprintf("http://localhost:%d", ts.Listener.Addr().(*net.TCPAddr).Port)
	ts.Config.Handler = smokeServer(t, st, origin)
	ts.Start()
	t.Cleanup(ts.Close)
	res, err := Run(context.Background(), Target{BaseURL: ts.URL, Origin: origin, Client: ts.Client()},
		Scenario{Users: 8, Duration: 15 * time.Second, DocBytes: 8 << 10, DeployTokens: true})
	if err != nil {
		t.Fatal(err)
	}
	return res
}

// smokeServer is pb-api with every rate limit out of the way.
func smokeServer(t *testing.T, st storetest.TestStore, origin string) *httpapi.Server {
	validator, err := docschema.New(docschema.Options{})
	if err != nil {
		t.Fatal(err)
	}
	passkeys, err := auth.NewPasskeys(auth.PasskeyConfig{RPID: "localhost", RPName: "Load", Origins: []string{origin}})
	if err != nil {
		t.Fatal(err)
	}
	limits := config.DefaultLimits()
	for _, rate := range limits.Buckets() {
		*rate = config.Rate{N: 1_000_000, Per: time.Second}
	}
	srv, err := httpapi.New(httpapi.Config{
		Store: st, Validator: validator, Passkeys: passkeys, Secret: bytes.Repeat([]byte{7}, 32),
		PublicURL: origin, AllowedOrigins: []string{origin}, Signup: config.SignupOpen, Limits: limits,
		Signer:  tokens.NewSigner(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{9}, ed25519.SeedSize))),
		HostURL: "https://host.example.com", Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	return srv
}

func check(t *testing.T, res Result) {
	if n := res.Count(between(500, 599)); n > 0 {
		t.Errorf("%d answers were 5xx", n)
	}
	for i, u := range res.Users {
		switch {
		case u.Err != nil:
			t.Errorf("user %d stopped: %v", i, u.Err)
		case u.HeadMoved > 0:
			t.Errorf("user %d: %d heads moved", i, u.HeadMoved)
		case u.Pushes == 0 || u.Revisions != u.Pushes+1:
			t.Errorf("user %d: %d pushes made %d revisions, want %d", i, u.Pushes, u.Revisions, u.Pushes+1)
		}
	}
}

// report logs the table and adds it to the GitHub Actions job summary.
func report(t *testing.T, name string, res Result) {
	var b strings.Builder
	res.Write(&b)
	t.Logf("\n%s", b.String())
	path := os.Getenv("GITHUB_STEP_SUMMARY")
	if path == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Error(err)
		return
	}
	defer f.Close()
	fmt.Fprintf(f, "### pb-api load smoke (%s)\n\n```\n%s```\n\n", name, b.String())
}
