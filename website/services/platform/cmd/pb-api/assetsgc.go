package main

import (
	"cmp"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// collectAssets sends pb-assets the live set a few minutes after the
// server starts, then every period, so restarts never starve it.
func collectAssets(ctx context.Context, r *assetgc.Runner, gc config.AssetsGC, log *slog.Logger) {
	mark := func() {
		report, err := r.Run(ctx, store.Now(), gc.Mode == assetgc.ModeDryRun)
		if err != nil {
			log.Warn("asset garbage collection failed", "error", err.Error())
			return
		}
		log.Info("asset garbage collection", "dryRun", report.DryRun, "owned", report.Owned, "live", report.Live,
			"candidates", report.Candidates, "quarantined", report.Quarantined, "deleted", report.Deleted, "restored", report.Restored)
	}
	select {
	case <-ctx.Done():
		return
	case <-time.After(5 * time.Minute):
		mark()
	}
	every(ctx, gc.Every, mark)
}

// assetsGC computes the live set now, writes it with -out, and sends it to pb-assets with -assets-url.
func assetsGC(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	const usage = "Usage: pb-api assets gc [-dry-run] [-force] [-out live.json] [-assets-url <pb-assets>] [-host-url <pb-host>|none]\n"
	if len(args) == 0 || args[0] != "gc" {
		fmt.Fprint(stderr, usage)
		return 2
	}
	fs := flag.NewFlagSet("assets gc", flag.ContinueOnError)
	dry := fs.Bool("dry-run", false, "have pb-assets report what it would quarantine and delete, changing nothing")
	force := fs.Bool("force", false, "let this mark quarantine more than pb-assets' -gc-max-fraction")
	out := fs.String("out", "", "write the live set to this file")
	assetsURL := fs.String("assets-url", "", "pb-assets' address, to send the mark to")
	hostURL := fs.String("host-url", "", "pb-host's address, for the files its deploys link (read with a token the signing key signs), or none without a pb-host")
	if !parseFlags(fs, args[1:], usage, stderr, func() bool { return *out != "" || *assetsURL != "" }) {
		return 2
	}
	if *assetsURL != "" && !*dry && *hostURL == "" {
		// Without pb-host's files, the assets only published sites use would be collected.
		fmt.Fprint(stderr, "A mark that collects needs -host-url, pb-host's address, or -host-url none when there is no pb-host.\n")
		return 2
	}
	if *hostURL == "none" {
		*hostURL = ""
	}
	for flag, raw := range map[string]string{"-assets-url": *assetsURL, "-host-url": *hostURL} {
		if raw == "" {
			continue
		}
		if err := config.CheckServiceURL(flag, raw); err != nil {
			fmt.Fprintln(stderr, err)
			return 2
		}
	}
	st, err := openExisting(ctx, databaseURL(getenv))
	if err != nil {
		return fail(stderr, err)
	}
	defer st.Close()
	if err := store.CheckMigrations(ctx, st, false); err != nil {
		return fail(stderr, err)
	}
	r := &assetgc.Runner{Store: st, AssetsURL: *assetsURL, HostURL: *hostURL}
	if *assetsURL != "" || *hostURL != "" {
		// pb-assets' marks and pb-host's linked files both take a gc token pb-api signs.
		data, err := os.ReadFile(getenv(config.EnvSigningKeyFile))
		key, parseErr := tokens.ParsePrivateKey(data)
		if err = cmp.Or(err, parseErr); err != nil {
			return fail(stderr, fmt.Errorf("the signing key ($%s): %w", config.EnvSigningKeyFile, err))
		}
		r.Signer = tokens.NewSigner(key)
	}
	now := store.Now()
	got := func(live assetgc.Live) error {
		fmt.Fprintf(stdout, "live: %d ids, %d hashes, %d files\n", len(live.IDs), len(live.Hashes), len(live.Files))
		if *out == "" {
			return nil
		}
		data, _ := json.MarshalIndent(live, "", "  ")
		return os.WriteFile(*out, append(data, '\n'), 0o644)
	}
	if *assetsURL == "" {
		live, err := r.Live(ctx, now)
		if err == nil {
			err = got(live)
		}
		if err != nil {
			return fail(stderr, err)
		}
		return 0
	}
	report, err := r.Mark(ctx, now, *dry, *force, got)
	if err != nil {
		return fail(stderr, err)
	}
	verb := map[bool]string{false: "", true: "would have "}[*dry]
	fmt.Fprintf(stdout, "%s\n%squarantined %v\n%sdeleted %v\n", report, verb, report.Quarantined, verb, report.Deleted)
	return 0
}
