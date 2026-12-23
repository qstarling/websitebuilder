// Command pb-api is the platform's API: accounts with passkeys, sessions,
// sites, projects and their append-only revisions.
//
//	pb-api serve [flags]                 run the API
//	pb-api migrate up|status             apply or list database migrations
//	pb-api invite create [-days n]       print a new invite code
//	pb-api user disable <username>       disable an account and end its sessions
//	pb-api user recovery-codes <username>
//	                                     print a new set of an account's recovery codes
//	pb-api keys generate -out <file>     write a new token signing key, print its public key
//	pb-api keys public <pem>...          print the public key list of signing keys
//	pb-api version [-json]               print the build's version, commit and Go version
//	pb-api health [-addr host:port]      exit 0 if the pb-api at that address is healthy
//	pb-api backup -out <file>            copy the SQLite database
//	pb-api restore -from <file>          put a SQLite backup in the database's place
//	pb-api check [-after-restore]        check the database, after ending restored credentials
//	pb-api retention run [-dry-run]      prune old autosaves' documents and purge deleted projects now
//	pb-api assets gc [-dry-run] [-out f] send pb-assets the assets in use now, or write them to a file
//	pb-api site claim -name <site> -owner <username>
//	                                     give an existing pb-host site an owner
//
// Secrets come from the environment: PB_API_DATABASE_URL, PB_API_SECRET (or
// PB_API_SECRET_FILE), PB_API_METRICS_TOKEN, PB_API_HOST_TOKEN and
// PB_API_SIGNING_KEY_FILE.
package main

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/buildinfo"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/docschema"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/httpapi"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/observe"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ops"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/pgstore"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

const usage = `Usage:
  pb-api serve [flags]             Run the API
  pb-api migrate up|status         Apply pending database migrations, or list them
  pb-api invite create [-days n]   Print a new invite code (for -signup invite)
  pb-api user disable <username>   Disable an account and end its sessions
  pb-api user recovery-codes <username>
                                   Replace an account's recovery codes and print the new ones once
                                   (the way back in for an account with no passkey)
  pb-api keys generate -out <file> [-if-missing]
                                   Write a new deploy-token signing key (PKCS #8 PEM, mode 0600)
                                   and print its public key list for pb-host and pb-assets
                                   (-if-missing: keep a key already there)
  pb-api keys public [-out <file>] <pem>...
                                   Print the public key list of signing keys (for verifiers and -publish-keys)
  pb-api site claim -name <site> -owner <username>
                                   Give a site that already exists on pb-host an owner here
  pb-api retention run [-dry-run] [retention flags]
                                   Prune old autosaves' documents and purge deleted projects now, printing
                                   each project's counts (serve does this in the background)
  pb-api assets gc [-dry-run] [-force] [-out live.json] [-assets-url <url>] [-host-url <url>|none]
                                   Compute the assets every kept document and pb-host deploy uses, write them
                                   with -out, and send them to pb-assets with -assets-url (serve does this daily)
  pb-api backup -out <file>        Copy the SQLite database to a new file, readable only by its owner
  pb-api restore -from <file> [-force] [-revoke-api-tokens] [-review-verbose]
                                   Put a SQLite backup in the database's place (with pb-api stopped),
                                   end the credentials it brought back, list users to review, and check it
  pb-api check [-after-restore [-revoke-api-tokens] [-review-verbose]]
                                   Check the database (SQLite or PostgreSQL); exit 1 on any problem.
                                   -after-restore first ends restored credentials (after pg_restore)
  pb-api version [-json]           Print the build's version, commit, date and Go version
  pb-api health [-addr host:port]  Exit 0 if the pb-api listening there answers /healthz (for containers)

Run "pb-api serve -h" for the server's flags. The database is $PB_API_DATABASE_URL
(default sqlite:./pb-api.db, or postgres://...).
`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr, os.Getenv))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Fprint(stderr, usage)
		if len(args) == 0 {
			return 2
		}
		return 0
	}
	switch args[0] {
	case "serve":
		return serve(ctx, args[1:], stderr, getenv)
	case "migrate":
		return migrate(ctx, args[1:], stdout, stderr, getenv)
	case "invite":
		return invite(ctx, args[1:], stdout, stderr, getenv)
	case "user":
		return user(ctx, args[1:], stdout, stderr, getenv)
	case "keys":
		return keys(args[1:], stdout, stderr)
	case "site":
		return site(ctx, args[1:], stdout, stderr, getenv)
	case "backup":
		return backup(ctx, args[1:], stdout, stderr, getenv)
	case "restore":
		return restore(ctx, args[1:], stdout, stderr, getenv)
	case "check":
		return check(ctx, args[1:], stdout, stderr, getenv)
	case "retention":
		return retentionRun(ctx, args[1:], stdout, stderr, getenv)
	case "assets":
		return assetsGC(ctx, args[1:], stdout, stderr, getenv)
	case "version":
		return buildinfo.Command("pb-api", args[1:], stdout, stderr)
	case "health":
		return health(ctx, args[1:], stderr)
	}
	fmt.Fprintf(stderr, "Unknown command %q.\n\n%s", args[0], usage)
	return 2
}

// health asks a running pb-api for /healthz: the container image's health check, as it has no shell or curl.
func health(ctx context.Context, args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("health", flag.ContinueOnError)
	addr := fs.String("addr", config.DefaultAddr, "the address pb-api listens on (its -addr)")
	if !parseFlags(fs, args, "Usage: pb-api health [-addr host:port]\n", stderr, func() bool { return true }) {
		return 2
	}
	if err := observe.CheckHealth(ctx, *addr); err != nil {
		return fail(stderr, err)
	}
	return 0
}

// openStore opens the database a URL names: sqlite:<path> or postgres://...
func openStore(ctx context.Context, url string) (store.Migrator, error) {
	switch {
	case strings.HasPrefix(url, "sqlite:"):
		return sqlitestore.Open(strings.TrimPrefix(url, "sqlite:"))
	case strings.HasPrefix(url, "postgres://"), strings.HasPrefix(url, "postgresql://"):
		return pgstore.Open(ctx, url)
	}
	// The URL may hold a password, so it is not repeated.
	return nil, fmt.Errorf("$%s must start with sqlite: or postgres://", config.EnvDatabaseURL)
}

func databaseURL(getenv func(string) string) string {
	if url := getenv(config.EnvDatabaseURL); url != "" {
		return url
	}
	return config.DefaultDatabaseURL
}

func newLogger(w io.Writer, format, level string) *slog.Logger {
	var lvl slog.Level
	_ = lvl.UnmarshalText([]byte(level))
	opts := &slog.HandlerOptions{Level: lvl}
	if format == "text" {
		return slog.New(slog.NewTextHandler(w, opts))
	}
	return slog.New(slog.NewJSONHandler(w, opts))
}

func serve(ctx context.Context, args []string, stderr io.Writer, getenv func(string) string) int {
	cfg, err := config.Parse(args, getenv, stderr)
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	log := newLogger(stderr, cfg.LogFormat, cfg.LogLevel)
	st, err := openStore(ctx, cfg.DatabaseURL)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()
	if _, ok := st.(*pgstore.Store); ok {
		st.DB().SetMaxOpenConns(cfg.DBMaxConns)
	}
	if err := store.CheckMigrations(ctx, st, cfg.Migrate); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	srv, err := newServer(cfg, st, log)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if cfg.MetricsToken == "" {
		log.Info("metrics are off: set " + config.EnvMetricsToken + " to serve /metrics")
	}
	logSigningKeys(log, cfg)
	// A mark pb-api lost in a crash may still be under way at pb-assets, and
	// its hold on pushes died with it: pushes are refused until its deadline.
	lostEnded, err := assetgc.AbandonLostMarks(ctx, st, store.Now, log)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { <-lostEnded }()
	log.Info("pb-api listening", "version", buildinfo.Get().String(), "addr", cfg.Addr, "public", cfg.PublicURL.String(), "signup", cfg.Signup, "dev", cfg.Dev)
	go sweep(ctx, st, &retention.Sweeper{Store: st, Policy: cfg.Retention}, srv, log)
	// Waited for before the store closes: a real mark pb-assets did not answer
	// holds pushes until its deadline, so stopping can take up to
	// assetgc.MarkWindow (OPERATIONS.md, Asset garbage collection).
	gcCtx, stopGC := context.WithCancel(ctx)
	collected := make(chan struct{})
	defer func() { stopGC(); <-collected }()
	switch gc := cfg.AssetsGC; {
	case gc.Mode == assetgc.ModeOff:
		close(collected)
	case gc.Missing != "":
		log.Info("asset garbage collection is off: " + gc.Missing)
		close(collected)
	default:
		go func() {
			defer close(collected)
			collectAssets(gcCtx, &assetgc.Runner{Store: st, Signer: tokens.NewSigner(cfg.SigningKey), AssetsURL: gc.AssetsURL,
				HostURL: gc.HostURL, Log: log}, gc, log)
		}()
	}
	if sq, ok := st.(*sqlitestore.Store); ok {
		go checkpoint(ctx, sq, 5*time.Second, log)
	}
	if err := httpapi.Run(ctx, cfg.Addr, srv, log); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func newServer(cfg *config.Config, st store.Store, log *slog.Logger) (*httpapi.Server, error) {
	validator, err := docschema.New(docschema.Options{})
	if err != nil {
		return nil, err
	}
	passkeys, err := auth.NewPasskeys(auth.PasskeyConfig{RPID: cfg.RPID, RPName: cfg.RPName, Origins: cfg.AllowedOrigins})
	if err != nil {
		return nil, err
	}
	var signer *tokens.Signer
	if cfg.SigningKey != nil {
		signer = tokens.NewSigner(cfg.SigningKey)
	}
	target := httpapi.DomainTarget{CNAME: cfg.DomainCNAME}
	for _, addr := range cfg.DomainAddresses {
		target.Addresses = append(target.Addresses, addr.String())
	}
	return httpapi.New(httpapi.Config{
		Store: st, Validator: validator, Passkeys: passkeys, Secret: cfg.Secret,
		PublicURL: cfg.PublicURL.String(), AllowedOrigins: cfg.AllowedOrigins, CookieSecure: cfg.CookieSecure(),
		Signup: cfg.Signup, Limits: cfg.Limits, TrustedProxies: cfg.TrustedProxies, MetricsToken: cfg.MetricsToken,
		Editor: httpapi.EditorConfig{Dir: cfg.EditorDir, AssetsURL: cfg.AssetsURL, HostURL: cfg.HostURL, Dev: cfg.Dev},
		Signer: signer, PublishKeys: cfg.PublishKeys, HostURL: cfg.HostURL, AssetsURL: cfg.AssetsURL,
		DomainPolicy: cfg.DomainPolicy(), DomainTarget: target, Resolver: resolver(cfg), HostToken: cfg.HostToken,
		Retention: cfg.Retention, Logger: log,
	})
}

// resolver is where domain checks look up TXT records: -dns-resolver, or the system's resolver.
func resolver(cfg *config.Config) domains.Resolver {
	if cfg.DNSResolver == "" {
		return net.DefaultResolver
	}
	return domains.NewResolver(cfg.DNSResolver)
}

// sweep, every few minutes, deletes expired sessions, ceremonies, API
// tokens and CLI logins, so abandoned ones do not pile up, applies the
// retention policy to the next batch of projects, and rechecks the next
// verified custom domains.
func sweep(ctx context.Context, st store.Store, r *retention.Sweeper, srv *httpapi.Server, log *slog.Logger) {
	every(ctx, 5*time.Minute, func() {
		now := store.Now()
		sweepExpired(ctx, st, now, log)
		res, err := r.Step(ctx, now)
		srv.CountRetention(res)
		if err != nil {
			log.Warn("retention failed", "error", err.Error())
		}
		if len(res.Pruned) > 0 || len(res.Purged) > 0 {
			log.Info("retention", "revisionsPruned", res.Revisions(), "projectsPurged", res.Purged)
		}
		recheckDomains(ctx, srv, now, log)
	})
}

func recheckDomains(ctx context.Context, srv *httpapi.Server, now time.Time, log *slog.Logger) {
	if _, err := srv.RecheckDomains(ctx, now); err != nil {
		log.Warn("domain recheck failed", "error", err.Error())
	}
}

// checkpoint truncates SQLite's WAL every period: under steady load its own
// checkpoints never finish and the WAL grows by gigabytes. A checkpoint that
// readers keep from finishing is tried again next time.
func checkpoint(ctx context.Context, st *sqlitestore.Store, period time.Duration, log *slog.Logger) {
	every(ctx, period, func() {
		if _, err := st.Checkpoint(ctx); err != nil && ctx.Err() == nil {
			log.Warn("WAL checkpoint failed", "error", err.Error())
		}
	})
}

// every runs f each period until ctx ends.
func every(ctx context.Context, period time.Duration, f func()) {
	tick := time.NewTicker(period)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			f()
		}
	}
}

func sweepExpired(ctx context.Context, st store.Store, now time.Time, log *slog.Logger) {
	for what, del := range map[string]func(context.Context, time.Time) error{
		"sessions": st.DeleteExpiredSessions, "ceremonies": st.DeleteExpiredCeremonies,
		"API tokens": st.DeleteExpiredAPITokens, "CLI logins": st.DeleteExpiredCLILogins,
	} {
		if err := del(ctx, now); err != nil {
			log.Warn("sweeping "+what+" failed", "error", err.Error())
		}
	}
}

func migrate(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	if len(args) != 1 || (args[0] != "up" && args[0] != "status") {
		fmt.Fprint(stderr, "Usage: pb-api migrate up|status\n")
		return 2
	}
	st, err := openStore(ctx, databaseURL(getenv))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()
	p, err := st.Migrations()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if args[0] == "up" {
		results, err := p.Up(ctx)
		if err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		for _, r := range results {
			fmt.Fprintf(stdout, "applied %s\n", r.Source.Path)
		}
		if len(results) == 0 {
			fmt.Fprintln(stdout, "no pending migrations")
		}
		return 0
	}
	statuses, err := p.Status(ctx)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	for _, s := range statuses {
		fmt.Fprintf(stdout, "%-8s %s\n", s.State, s.Source.Path)
	}
	return 0
}

func invite(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	if len(args) == 0 || args[0] != "create" {
		fmt.Fprint(stderr, "Usage: pb-api invite create [-days n]\n")
		return 2
	}
	fs := flag.NewFlagSet("invite create", flag.ContinueOnError)
	fs.SetOutput(stderr)
	days := fs.Int("days", 7, "days the invite stays valid")
	if err := fs.Parse(args[1:]); err != nil || *days < 1 || *days > 365 || fs.NArg() > 0 {
		fmt.Fprint(stderr, "Usage: pb-api invite create [-days n], n from 1 to 365\n")
		return 2
	}
	st, err := openStore(ctx, databaseURL(getenv))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()
	if err := store.CheckMigrations(ctx, st, false); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	var b [16]byte
	_, _ = rand.Read(b[:])
	code := store.Base32(b[:])
	err = st.CreateInvite(ctx, store.Invite{CodeHash: httpapi.HashInvite(code), ExpiresAt: store.Now().Add(time.Duration(*days) * 24 * time.Hour)})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintln(stdout, code)
	return 0
}

func user(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	if len(args) != 2 || (args[0] != "disable" && args[0] != "recovery-codes") {
		fmt.Fprint(stderr, "Usage: pb-api user disable|recovery-codes <username>\n")
		return 2
	}
	st, err := openExisting(ctx, databaseURL(getenv))
	if err != nil {
		return fail(stderr, err)
	}
	defer st.Close()
	if err := store.CheckMigrations(ctx, st, false); err != nil {
		return fail(stderr, err)
	}
	if args[0] == "recovery-codes" {
		err = recoveryCodes(ctx, st, args[1], stdout, stderr)
	} else {
		err = disableUser(ctx, st, args[1], stdout)
	}
	switch {
	case errors.Is(err, store.ErrNotFound):
		fmt.Fprintf(stderr, "No user %q.\n", args[1])
	case errors.Is(err, ops.ErrUserDisabled):
		fmt.Fprintf(stderr, "User %s is disabled, so recovery codes would not let them in; no codes were issued.\n", args[1])
	case err != nil:
		fmt.Fprintln(stderr, err)
	default:
		return 0
	}
	return 1
}

// recoveryCodes prints a new set of a user's recovery codes.
func recoveryCodes(ctx context.Context, st store.Store, username string, stdout, stderr io.Writer) error {
	codes, err := ops.IssueRecoveryCodes(ctx, st, username)
	if err != nil {
		return err
	}
	fmt.Fprintf(stderr, "New recovery codes for %s; their earlier ones no longer work. Give them over a trusted channel:\n", username)
	fmt.Fprintln(stdout, strings.Join(codes, "\n"))
	return nil
}

func disableUser(ctx context.Context, st store.Store, username string, stdout io.Writer) error {
	err := st.Tx(ctx, func(q store.Queries) error {
		u, err := q.GetUserByUsername(ctx, username)
		if err != nil {
			return err
		}
		if err := q.DisableUser(ctx, u.ID, store.Now()); err != nil {
			return err
		}
		if err := q.DeleteUserSessions(ctx, u.ID); err != nil {
			return err
		}
		return q.CreateAuditEvent(ctx, store.AuditEvent{
			ID: store.NewID(store.PrefixAudit), UserID: u.ID, Kind: "user-disable", Target: u.ID, CreatedAt: store.Now(),
		})
	})
	if err == nil {
		fmt.Fprintf(stdout, "disabled %s and ended its sessions\n", username)
	}
	return err
}

// site claim records a site that already exists on pb-host, with its owner,
// so its deploys can go through pb-api's tokens.
func site(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	const siteUsage = "Usage: pb-api site claim -name <site> -owner <username>\n"
	if len(args) == 0 || args[0] != "claim" {
		fmt.Fprint(stderr, siteUsage)
		return 2
	}
	fs := flag.NewFlagSet("site claim", flag.ContinueOnError)
	fs.SetOutput(stderr)
	name := fs.String("name", "", "the site's name on pb-host")
	owner := fs.String("owner", "", "the username of its owner")
	if err := fs.Parse(args[1:]); err != nil || *name == "" || *owner == "" || fs.NArg() > 0 {
		fmt.Fprint(stderr, siteUsage)
		return 2
	}
	if !httpapi.IsSiteName(*name) {
		fmt.Fprintf(stderr, "%q is not a site name: 1 to 49 lowercase letters, digits and single hyphens.\n", *name)
		return 2
	}
	st, err := openStore(ctx, databaseURL(getenv))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer st.Close()
	if err := store.CheckMigrations(ctx, st, false); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	// RefTx: the claimed name scopes pb-host's deploys of it to its owner, so
	// it waits while a garbage collection mark is being sent, and is refused
	// while one pb-api lost track of may still be under way.
	err = st.RefTx(ctx, func(q store.Queries) error {
		now := store.Now()
		if _, until, err := assetgc.LostMarks(ctx, q, now); err != nil {
			return err
		} else if !until.IsZero() {
			return fmt.Errorf("an asset garbage collection mark pb-api lost track of may still be under way; try again after %s", until.Format(time.RFC3339))
		}
		u, err := q.GetUserByUsername(ctx, *owner)
		if err != nil {
			return err
		}
		s := store.Site{ID: store.NewID(store.PrefixSite), Name: *name, CreatedBy: u.ID, CreatedAt: now}
		if err := q.CreateSite(ctx, s); err != nil {
			return err
		}
		if err := q.PutSiteMember(ctx, s.ID, u.ID, store.RoleOwner); err != nil {
			return err
		}
		return q.CreateAuditEvent(ctx, store.AuditEvent{
			ID: store.NewID(store.PrefixAudit), UserID: u.ID, Kind: "site-claim", Target: s.ID, CreatedAt: now,
		})
	})
	switch {
	case errors.Is(err, store.ErrNotFound):
		fmt.Fprintf(stderr, "No user %q.\n", *owner)
		return 1
	case errors.Is(err, store.ErrConflict):
		fmt.Fprintf(stderr, "A site called %q is already in pb-api.\n", *name)
		return 1
	case err != nil:
		fmt.Fprintln(stderr, err)
		return 1
	}
	fmt.Fprintf(stdout, "claimed %s for %s\n", *name, *owner)
	return 0
}
