package main

import (
	"context"
	"flag"
	"fmt"
	"io"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// retentionRun applies the retention policy to every project now.
func retentionRun(ctx context.Context, args []string, stdout, stderr io.Writer, getenv func(string) string) int {
	const usage = "Usage: pb-api retention run [-dry-run] [-retention on|off] [-retain-all 14d] [-retain-daily 180d] [-purge-deleted-after 30d]\n"
	if len(args) == 0 || args[0] != "run" {
		fmt.Fprint(stderr, usage)
		return 2
	}
	fs := flag.NewFlagSet("retention run", flag.ContinueOnError)
	dry := fs.Bool("dry-run", false, "print what would be pruned and purged, and change nothing")
	policyFlags := config.RegisterRetentionFlags(fs)
	if !parseFlags(fs, args[1:], usage, stderr, func() bool { return true }) {
		return 2
	}
	policy, err := policyFlags.Policy()
	if err != nil {
		fmt.Fprintln(stderr, err)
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
	s := &retention.Sweeper{Store: st, Policy: policy, DryRun: *dry}
	res, err := s.All(ctx, store.Now())
	writeRetention(stdout, res, *dry)
	if err != nil {
		return fail(stderr, err)
	}
	return 0
}

// writeRetention prints a line per project pruned or purged, then the totals.
func writeRetention(w io.Writer, res retention.Result, dry bool) {
	verb := map[bool]string{false: "pruned", true: "would prune"}[dry]
	var bytes int64
	for _, p := range res.Pruned {
		fmt.Fprintf(w, "%s %s: %d revisions, %d bytes\n", verb, p.ProjectID, p.Revisions, p.Bytes)
		bytes += p.Bytes
	}
	purge := map[bool]string{false: "purged", true: "would purge"}[dry]
	for _, id := range res.Purged {
		fmt.Fprintf(w, "%s %s\n", purge, id)
	}
	fmt.Fprintf(w, "%s %d revisions (%d bytes) in %d projects; %s %d deleted projects\n",
		verb, res.Revisions(), bytes, len(res.Pruned), purge, len(res.Purged))
}
