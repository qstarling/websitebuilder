package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/server"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// storeFlag registers -store for the commands that read a store without processing anything.
func storeFlag(fs *flag.FlagSet) *string {
	return fs.String("store", "asset-store", "the asset store's folder")
}

// check reads a store, or a backup of one, changing nothing, and exits 1 on any problem.
func check(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("check", flag.ContinueOnError)
	fs.SetOutput(stderr)
	root := storeFlag(fs)
	verify := fs.Bool("verify", false, "also read every file and compare it with its SHA-256")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		fmt.Fprint(stderr, "Usage: pb-assets check [-store dir] [-verify]\n")
		return 2
	}
	report, err := store.Check(*root, *verify, time.Now())
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	checkLedger(report, filepath.Join(*root, "ledger.jsonl"))
	for _, line := range report.Problems {
		fmt.Fprintln(stdout, "problem:", line)
	}
	for _, line := range report.Warnings {
		fmt.Fprintln(stdout, "warning:", line)
	}
	for _, line := range report.Notes {
		fmt.Fprintln(stdout, "note:", line)
	}
	fmt.Fprintf(stdout, "checked %d assets and %d files: %d problems\n", report.Assets, report.Files, len(report.Problems))
	if len(report.Problems) > 0 {
		return 1
	}
	return 0
}

// checkLedger adds what is wrong with the upload ledger to report. A torn last
// line is a warning: the server cuts it off when it starts.
func checkLedger(report *store.Report, path string) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		checkLegacyLedger(report, filepath.Join(filepath.Dir(path), "ledger.json"))
		return
	}
	if err != nil {
		report.Problems = append(report.Problems, err.Error())
		return
	}
	entries, whole, err := server.ParseLedger(data)
	if err != nil {
		report.Problems = append(report.Problems, "ledger.jsonl: "+err.Error())
		return
	}
	if whole < len(data) {
		report.Warnings = append(report.Warnings, "ledger.jsonl: the last line is incomplete; pb-assets serve cuts it off")
	}
	// Replayed in order, as the server does: a freed line takes its upload out.
	held := map[[2]string]bool{}
	for _, e := range entries {
		if key := [2]string{e.Sub, e.SHA256}; held[key] == e.Freed {
			held[key] = !e.Freed
		}
	}
	orphans, uploads := 0, 0
	for key, ok := range held {
		if ok {
			uploads++
			if !report.Hashes[key[1]] {
				orphans++
			}
		}
	}
	if orphans > 0 {
		report.Notes = append(report.Notes, fmt.Sprintf("%d of the ledger's %d uploads have no asset record", orphans, uploads))
	}
}

// checkLegacyLedger adds what is wrong with M3's ledger.json, which the server
// converts into ledger.jsonl when it starts, to report; it converts nothing.
// A store with neither ledger has nobody's uploads counted yet.
func checkLegacyLedger(report *store.Report, path string) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	if err == nil {
		_, err = server.LegacyLedgerLines(data)
	}
	if err != nil {
		report.Problems = append(report.Problems, "ledger.json: "+err.Error())
		return
	}
	report.Notes = append(report.Notes, "ledger.json is the ledger of an older release; pb-assets serve converts it to ledger.jsonl when it starts")
}
