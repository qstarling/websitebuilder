// Command pb-assets is the asset pipeline: it turns uploaded images into
// responsive, content-hashed AVIF, WebP and JPEG/PNG variants.
//
//	pb-assets serve [flags]          run the upload API the editor talks to
//	pb-assets add [flags] <image>... process images into the store and print their AssetRefs
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/server"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

const usage = `Usage:
  pb-assets serve [flags]           Run the upload API for the editor
  pb-assets add [flags] <image>...  Process images into the store and print their AssetRefs as JSON

Run "pb-assets <command> -h" for the flags of a command.
`

// TokenEnv names the environment variable holding the upload token. It is not a
// flag, so it does not show up in process listings.
const TokenEnv = "PB_ASSETS_TOKEN"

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
	case "add":
		return add(args[1:], stdout, stderr)
	}
	fmt.Fprintf(stderr, "Unknown command %q.\n\n%s", args[0], usage)
	return 2
}

// pipelineFlags registers the flags shared by both commands.
func pipelineFlags(fs *flag.FlagSet) (storeDir *string, build func() (pipeline.Options, error)) {
	storeDir = fs.String("store", "asset-store", "folder the processed images are kept in")
	widths := fs.String("widths", joinInts(pipeline.DefaultWidths), "comma-separated widths to produce, in pixels")
	formats := fs.String("formats", "avif,webp", "modern formats written next to the JPEG/PNG fallback (avif, webp, or none)")
	maxPixels := fs.Int("max-pixels", imaging.DefaultLimits.MaxPixels, "largest image accepted, in pixels (width x height)")
	return storeDir, func() (pipeline.Options, error) {
		opts := pipeline.DefaultOptions()
		opts.Limits.MaxPixels = *maxPixels
		opts.Widths = nil
		for _, part := range strings.Split(*widths, ",") {
			w, err := strconv.Atoi(strings.TrimSpace(part))
			if err != nil {
				return opts, fmt.Errorf("-widths: %q is not a number", part)
			}
			opts.Widths = append(opts.Widths, w)
		}
		opts.Modern = nil
		if *formats != "none" && *formats != "" {
			for _, part := range strings.Split(*formats, ",") {
				opts.Modern = append(opts.Modern, imaging.Output(strings.ToLower(strings.TrimSpace(part))))
			}
		}
		return opts, opts.Validate()
	}
}

func serve(ctx context.Context, args []string, stderr io.Writer, getenv func(string) string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", "127.0.0.1:8787", "address to listen on")
	publicURL := fs.String("public-url", "", "address the server is reached at, used in file URLs (default http://<addr>)")
	origins := fs.String("allow-origin", "http://localhost:5173,http://127.0.0.1:5173",
		"comma-separated browser origins allowed to call the API (the editor's), or *")
	hosts := fs.String("allow-host", "",
		"comma-separated extra Host names the server answers to, besides loopback names and -public-url's host, or *")
	maxMB := fs.Int("max-upload-mb", 25, "largest upload accepted, in MB")
	concurrent := fs.Int("concurrency", 2, "uploads read and processed at once")
	budgetMB := fs.Int("memory-budget-mb", server.DefaultMemoryBudget>>20,
		"memory the images being processed may take together, in MB, by estimate; larger images wait their turn")
	insecure := fs.Bool("allow-no-token", false, "allow uploads without a token on a non-loopback address")
	storeDir, build := pipelineFlags(fs)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: pb-assets serve [flags]\n\nUploads need the token in $%s when it is set.\n\n", TokenEnv)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return usageCode(err)
	}
	opts, err := build()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	token := getenv(TokenEnv)
	if token == "" && !isLoopback(*addr) && !*insecure {
		fmt.Fprintf(stderr, "Refusing to accept uploads from the network without a token: set $%s, listen on 127.0.0.1, or pass -allow-no-token.\n", TokenEnv)
		return 2
	}
	allowedOrigins := splitList(*origins)
	if token == "" && slices.Contains(allowedOrigins, "*") && !*insecure {
		fmt.Fprintf(stderr, "Refusing -allow-origin * without a token: it lets every website you visit upload. Set $%s, list the editor's origin, or pass -allow-no-token.\n", TokenEnv)
		return 2
	}
	if *budgetMB <= 0 {
		fmt.Fprintln(stderr, "-memory-budget-mb must be positive")
		return 2
	}
	budget := int64(*budgetMB) << 20
	if getenv("GOMEMLIMIT") == "" {
		// Collect garbage harder near the budget instead of letting the heap
		// grow to twice what is live. Past it, the process slows; it does not stop.
		debug.SetMemoryLimit(budget + 512<<20)
	}
	public := *publicURL
	if public == "" {
		public = "http://" + *addr
	}
	if !strings.HasPrefix(public, "http://") && !strings.HasPrefix(public, "https://") {
		fmt.Fprintln(stderr, "-public-url must start with http:// or https://")
		return 2
	}
	st, err := store.Open(*storeDir)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	logger := slog.New(slog.NewTextHandler(stderr, nil))
	srv, err := server.New(server.Config{
		Store:          st,
		Options:        opts,
		PublicURL:      public,
		AllowedOrigins: allowedOrigins,
		AllowedHosts:   splitList(*hosts),
		Token:          token,
		MaxUploadBytes: int64(*maxMB) << 20,
		MaxConcurrent:  *concurrent,
		MemoryBudget:   budget,
		Logger:         logger,
	})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	logger.Info("asset pipeline listening", "addr", *addr, "public", public, "store", *storeDir, "token", token != "")
	if err := server.Run(ctx, *addr, srv); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

func add(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("add", flag.ContinueOnError)
	fs.SetOutput(stderr)
	baseURL := fs.String("base-url", "http://127.0.0.1:8787", "address the store will be served from, used in file URLs")
	storeDir, build := pipelineFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: pb-assets add [flags] <image>...\n\nPrints a JSON object of AssetRefs by id, ready to merge into a document's \"assets\".")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return usageCode(err)
	}
	if fs.NArg() == 0 {
		fs.Usage()
		return 2
	}
	opts, err := build()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	st, err := store.Open(*storeDir)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	refs := map[string]pipeline.Ref{}
	failed := false
	for _, file := range fs.Args() {
		data, err := os.ReadFile(file)
		if err != nil {
			fmt.Fprintln(stderr, err)
			failed = true
			continue
		}
		asset, _, err := server.Ingest(st, data, file, opts)
		if err != nil {
			fmt.Fprintf(stderr, "%s: %v\n", file, err)
			failed = true
			continue
		}
		refs[asset.ID] = asset.Ref(strings.TrimRight(*baseURL, "/") + "/files")
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(refs); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if failed {
		return 1
	}
	return 0
}

func usageCode(err error) int {
	if errors.Is(err, flag.ErrHelp) {
		return 0
	}
	return 2
}

func isLoopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

func joinInts(values []int) string {
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = strconv.Itoa(v)
	}
	return strings.Join(parts, ",")
}
