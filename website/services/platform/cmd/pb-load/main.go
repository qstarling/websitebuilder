// Command pb-load puts an editor-like load on a running pb-api and prints
// each route's latency and statuses.
//
//	pb-load -url https://builder.example.com -users 20 -duration 2m
//	pb-load version [-json]
//
// Each user signs up with a software passkey, so the server must take
// sign-ups (-signup open, or -invite for one user) at the rate asked:
// raise its -limit register=…, and project-push for pushes closer than
// 10 s. Users and projects stay behind; run it against a staging copy.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/buildinfo"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/loadtest"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "version" {
		return buildinfo.Command("pb-load", args[1:], stdout, stderr)
	}
	t, sc, err := parse(args, stderr)
	if err != nil {
		return 2
	}
	res, err := loadtest.Run(ctx, t, sc)
	if err != nil {
		fmt.Fprintln(stderr, "pb-load:", err)
		return 1
	}
	res.Write(stdout)
	code := 0
	for i, u := range res.Users {
		if u.Err != nil {
			fmt.Fprintf(stderr, "user %d stopped: %v\n", i, u.Err)
			code = 1
		}
	}
	return code
}

func parse(args []string, stderr io.Writer) (loadtest.Target, loadtest.Scenario, error) {
	fs := flag.NewFlagSet("pb-load", flag.ContinueOnError)
	fs.SetOutput(stderr)
	base := fs.String("url", "", "pb-api's public URL (its -public-url), e.g. https://builder.example.com")
	var sc loadtest.Scenario
	fs.IntVar(&sc.Users, "users", 20, "virtual users, each with its own account and project")
	fs.DurationVar(&sc.Duration, "duration", 2*time.Minute, "how long the users push")
	fs.DurationVar(&sc.PushEvery, "push-every", 10*time.Second, "pause between a user's pushes (the editor's is 10s)")
	fs.IntVar(&sc.DocBytes, "doc-bytes", 32<<10, "about the size of each pushed document")
	fs.StringVar(&sc.Invite, "invite", "", "invite code, for a server with -signup invite (one user)")
	fs.BoolVar(&sc.DeployTokens, "deploy-tokens", false, "also create a site per user and get deploy tokens")
	if err := fs.Parse(args); err != nil {
		return loadtest.Target{}, sc, err
	}
	u, err := url.Parse(*base)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || fs.NArg() > 0 {
		fmt.Fprintln(stderr, "pb-load: -url must be the server's http(s) origin, and there are no arguments")
		return loadtest.Target{}, sc, fmt.Errorf("bad -url")
	}
	if sc.Invite != "" && sc.Users != 1 {
		fmt.Fprintln(stderr, "pb-load: an invite signs up one user: use -users 1")
		return loadtest.Target{}, sc, fmt.Errorf("invite with users")
	}
	origin := u.Scheme + "://" + u.Host
	return loadtest.Target{BaseURL: origin, Origin: origin, Client: &http.Client{Timeout: 30 * time.Second}}, sc, nil
}
