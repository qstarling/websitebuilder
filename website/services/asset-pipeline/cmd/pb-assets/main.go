// Command pb-assets is the asset pipeline: it turns uploaded images into
// responsive, content-hashed AVIF, WebP and JPEG/PNG variants, and glTF/GLB
// models into one optimised GLB.
//
//	pb-assets serve [flags]         run the upload API the editor talks to
//	pb-assets add [flags] <file>... process images and models into the store and print their AssetRefs
//	pb-assets check [-verify]       check a store, or a backup of one; exit 1 on any problem
//	pb-assets backup -out <dir>     copy a store, while the server runs
//	pb-assets gc status|restore <id>|reset-instance
//	                                 the garbage collector's state; put a quarantined asset back; take a new pb-api
//	pb-assets version [-json]       print the build's version
//	pb-assets health [-addr a]      exit 0 if the server listening there is healthy
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"os"
	"os/signal"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/buildinfo"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/gc"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/gltfpack"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/observe"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/server"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/uploadtoken"
)

const usage = `Usage:
  pb-assets serve [flags]          Run the upload API for the editor
  pb-assets add [flags] <file>...  Process images and glTF/GLB models into the store and print their AssetRefs as JSON
  pb-assets check [-store dir] [-verify]
                                   Check a store, or a backup of one, changing nothing; exit 1 on any problem
                                   (-verify also reads every file and compares it with its SHA-256)
  pb-assets backup [-store dir] -out <dir>
                                   Copy the store to a new folder, safe while the server runs
  pb-assets gc status [-store dir] Print the garbage collector's state and quarantine
  pb-assets gc restore [-store dir] <id>
                                   Put a quarantined asset back in the store
  pb-assets gc reset-instance [-store dir]
                                   Take marks from a new pb-api (one whose database was restored), and
                                   start every grace period again
  pb-assets version [-json]        Print the build's version, commit, date and Go version
  pb-assets health [-addr host:port]
                                   Exit 0 if the server listening there answers /healthz (for containers)

Run "pb-assets <command> -h" for the flags of a command.
`

// TokenEnv names the environment variable holding the upload token. It is not a
// flag, so it does not show up in process listings.
const TokenEnv = "PB_ASSETS_TOKEN"

// DeployKeysEnv names the file of pb-api's public keys, when -deploy-keys is not given;
// MetricsTokenEnv a token that reads /metrics alone.
const (
	DeployKeysEnv   = "PB_ASSETS_DEPLOY_KEYS"
	MetricsTokenEnv = "PB_ASSETS_METRICS_TOKEN"
)

// defaultAddr is where serve listens unless -addr says otherwise.
const defaultAddr = "127.0.0.1:8787"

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
		return add(ctx, args[1:], stdout, stderr)
	case "check":
		return check(args[1:], stdout, stderr)
	case "backup":
		return backup(args[1:], stdout, stderr)
	case "gc":
		return gcCommand(args[1:], stdout, stderr)
	case "version":
		return buildinfo.Command("pb-assets", args[1:], stdout, stderr)
	case "health":
		return health(ctx, args[1:], stderr)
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

// modelFlags registers the 3D model flags shared by both commands.
func modelFlags(fs *flag.FlagSet) func() (model.Options, error) {
	opts := model.DefaultOptions()
	maxMB := fs.Int("max-model-mb", opts.Limits.MaxBytes>>20, "largest glTF/GLB model accepted, in MB")
	webp := fs.Bool("model-webp", false, "write model textures as WebP (EXT_texture_webp) instead of JPEG/PNG")
	simplify := fs.Float64("model-simplify", 1, "share of each model's triangles to keep, above 0 and at most 1 (1 keeps every one)")
	timeout := fs.Duration("model-timeout", opts.Pack.Timeout, "longest one model's optimisation may take")
	memoryMB := fs.Int("model-memory-mb", int(opts.Pack.MemoryBytes()>>20), "memory one model's optimisation may use, in MB")
	return func() (model.Options, error) {
		opts.Limits.MaxBytes = *maxMB << 20
		opts.WebP = *webp
		opts.Simplify = *simplify
		opts.Pack.Timeout = *timeout
		if *memoryMB <= 0 || *memoryMB > 4096 || *timeout <= 0 {
			return opts, fmt.Errorf("-model-memory-mb must be 1 to 4096, and -model-timeout positive")
		}
		opts.Pack.MemoryPages = uint32(*memoryMB * (1 << 20) / gltfpack.PageSize)
		return opts, opts.Validate()
	}
}

func serve(ctx context.Context, args []string, stderr io.Writer, getenv func(string) string) int {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", defaultAddr, "address to listen on")
	publicURL := fs.String("public-url", "", "address the server is reached at, used in file URLs (default http://<addr>)")
	origins := fs.String("allow-origin", "http://localhost:5173,http://127.0.0.1:5173",
		"comma-separated browser origins allowed to call the API (the editor's), or *")
	hosts := fs.String("allow-host", "",
		"comma-separated extra Host names the server answers to, besides loopback names and -public-url's host, or *")
	maxMB := fs.Int("max-upload-mb", 25, "largest upload accepted, in MB")
	concurrent := fs.Int("concurrency", 2, "uploads read and processed at once")
	uploadsPerHour := fs.Int("uploads-per-hour", server.DefaultUploadsPerHour, "uploads a user may make an hour with upload tokens")
	budgetMB := fs.Int("memory-budget-mb", server.DefaultMemoryBudget>>20,
		"memory the images being processed may take together, in MB, by estimate; larger images wait their turn")
	insecure := fs.Bool("allow-no-token", false, "allow uploads without a token or deploy keys on a non-loopback address")
	keysFile := fs.String("deploy-keys", "", "pb-api's public keys (pb-api keys generate): accept its upload tokens, with a quota per user (default $"+DeployKeysEnv+")")
	logFormat := fs.String("log-format", "text", "log lines as text (key=value) or json, one object a line")
	gcOpts := gc.DefaultOptions()
	fs.Var((*days)(&gcOpts.Grace), "gc-grace", "how long an owned asset no site uses is kept before quarantine, e.g. 30d")
	fs.Var((*days)(&gcOpts.MaxGap), "gc-max-gap", "a longer time between pb-api's marks starts every grace period again")
	fs.Var((*days)(&gcOpts.Quarantine), "gc-quarantine", "how long a quarantined asset is kept before it is deleted")
	fs.Float64Var(&gcOpts.MaxFraction, "gc-max-fraction", gcOpts.MaxFraction, "largest share of owned assets one mark may quarantine, unless forced")
	storeDir, build := pipelineFlags(fs)
	buildModels := modelFlags(fs)
	fs.Usage = func() {
		fmt.Fprintf(stderr, "Usage: pb-assets serve [flags]\n\nUploads need an upload token from pb-api (with -deploy-keys), or the legacy token in $%s when it is set.\n\n", TokenEnv)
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
	logger, err := newLogger(*logFormat, stderr)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	models, code := newModels(ctx, buildModels, stderr)
	if models == nil {
		return code
	}
	defer models.Close(context.WithoutCancel(ctx))
	token := getenv(TokenEnv)
	if *keysFile == "" {
		*keysFile = getenv(DeployKeysEnv)
	}
	var deployKeys func() uploadtoken.Keys
	var keyFailures func() int64
	if *keysFile != "" {
		keys, err := server.OpenKeyFile(*keysFile, logger)
		if err != nil {
			fmt.Fprintf(stderr, "Cannot use the deploy keys %s: %v\n", *keysFile, err)
			return 2
		}
		go keys.Watch(ctx, server.KeyPollInterval)
		deployKeys, keyFailures = keys.Current, keys.Failures
	}
	guarded := token != "" || deployKeys != nil
	if !guarded && !isLoopback(*addr) && !*insecure {
		fmt.Fprintf(stderr, "Refusing to accept uploads from the network without a token: pass -deploy-keys (pb-api's keys), set $%s, listen on 127.0.0.1, or pass -allow-no-token.\n", TokenEnv)
		return 2
	}
	allowedOrigins := splitList(*origins)
	if !guarded && slices.Contains(allowedOrigins, "*") && !*insecure {
		fmt.Fprintf(stderr, "Refusing -allow-origin * without a token: it lets every website you visit upload. Pass -deploy-keys, set $%s, list the editor's origin, or pass -allow-no-token.\n", TokenEnv)
		return 2
	}
	if *budgetMB <= 0 || *uploadsPerHour <= 0 {
		fmt.Fprintln(stderr, "-memory-budget-mb and -uploads-per-hour must be positive")
		return 2
	}
	if gcOpts.Grace <= 0 || gcOpts.MaxGap <= 0 || gcOpts.Quarantine <= 0 || gcOpts.MaxFraction <= 0 || gcOpts.MaxFraction > 1 {
		fmt.Fprintln(stderr, "-gc-grace, -gc-max-gap and -gc-quarantine must be positive, and -gc-max-fraction above 0 and at most 1")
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
	srv, err := server.New(server.Config{
		Store:             st,
		Options:           opts,
		Models:            models,
		PublicURL:         public,
		AllowedOrigins:    allowedOrigins,
		AllowedHosts:      splitList(*hosts),
		Token:             token,
		DeployKeys:        deployKeys,
		DeployKeyFailures: keyFailures,
		MetricsToken:      getenv(MetricsTokenEnv),
		MaxUploadBytes:    int64(*maxMB) << 20,
		MaxConcurrent:     *concurrent,
		UploadsPerHour:    *uploadsPerHour,
		GC:                gcOpts,
		MemoryBudget:      budget,
		Logger:            logger,
	})
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	logger.Info("asset pipeline listening", "version", buildinfo.Get().String(), "addr", *addr, "public", public, "store", *storeDir, "token", token != "", "deployKeys", deployKeys != nil)
	if token != "" {
		logger.Warn("$" + TokenEnv + " is the legacy upload token: it uploads without any quota. Prefer -deploy-keys with pb-api's upload tokens.")
	}
	if err := server.Run(ctx, *addr, srv); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

// health asks a running server for /healthz: the container image's health check, as it has no shell or curl.
func health(ctx context.Context, args []string, stderr io.Writer) int {
	fs := flag.NewFlagSet("health", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", defaultAddr, "the address the server listens on (its -addr)")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		fmt.Fprint(stderr, "Usage: pb-assets health [-addr host:port]\n")
		return 2
	}
	if err := observe.CheckHealth(ctx, *addr); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

// newLogger is a logger writing format ("text" or "json") to w.
func newLogger(format string, w io.Writer) (*slog.Logger, error) {
	switch format {
	case "text":
		return slog.New(slog.NewTextHandler(w, nil)), nil
	case "json":
		return slog.New(slog.NewJSONHandler(w, nil)), nil
	}
	return nil, fmt.Errorf("-log-format must be text or json, not %q", format)
}

// newModels builds the model processor from its flags, or returns the exit code.
func newModels(ctx context.Context, build func() (model.Options, error), stderr io.Writer) (*model.Processor, int) {
	opts, err := build()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, 2
	}
	models, err := model.NewProcessor(ctx, opts)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return nil, 1
	}
	return models, 0
}

func add(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("add", flag.ContinueOnError)
	fs.SetOutput(stderr)
	baseURL := fs.String("base-url", "http://127.0.0.1:8787", "address the store will be served from, used in file URLs")
	storeDir, build := pipelineFlags(fs)
	buildModels := modelFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: pb-assets add [flags] <file>...\n\nPrints a JSON object of AssetRefs by id, ready to merge into a document's \"assets\".")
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
	models, code := newModels(ctx, buildModels, stderr)
	if models == nil {
		return code
	}
	defer models.Close(context.WithoutCancel(ctx))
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
		asset, err := ingestFile(ctx, st, opts, models, data, file)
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

// ingestFile processes an image or a model into the store.
func ingestFile(ctx context.Context, st *store.Store, opts pipeline.Options, models *model.Processor, data []byte, name string) (
	pipeline.Asset, error) {
	if _, ok := model.Sniff(data); !ok {
		asset, _, err := server.Ingest(st, data, name, opts)
		return asset, err
	}
	parsed, err := model.Check(data, models.Options().Limits)
	if err != nil {
		return pipeline.Asset{}, err
	}
	asset, _, err := server.IngestModel(ctx, st, models, parsed, data, name)
	return asset, err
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

// days is a duration flag that also takes whole days, as 30d.
type days time.Duration

func (d *days) String() string {
	if *d > 0 && *d%days(gc.Day) == 0 {
		return strconv.FormatInt(int64(*d/days(gc.Day)), 10) + "d"
	}
	return time.Duration(*d).String()
}

func (d *days) Set(s string) error {
	if n, ok := strings.CutSuffix(s, "d"); ok {
		count, err := strconv.Atoi(n)
		if err != nil {
			return fmt.Errorf("%q is not a number of days", s)
		}
		*d = days(time.Duration(count) * gc.Day)
		return nil
	}
	v, err := time.ParseDuration(s)
	*d = days(v)
	return err
}

// gcCommand prints the garbage collector's state, or restores a quarantined asset.
func gcCommand(args []string, stdout, stderr io.Writer) int {
	const gcUsage = "Usage: pb-assets gc status [-store dir]\n       pb-assets gc restore [-store dir] <id>\n       pb-assets gc reset-instance [-store dir]\n"
	operands, known := -1, false
	if len(args) > 0 {
		operands, known = map[string]int{"status": 0, "restore": 1, "reset-instance": 0}[args[0]]
	}
	if !known {
		fmt.Fprint(stderr, gcUsage)
		return 2
	}
	fs := flag.NewFlagSet("gc "+args[0], flag.ContinueOnError)
	fs.SetOutput(stderr)
	root := storeFlag(fs)
	if err := fs.Parse(args[1:]); err != nil || fs.NArg() != operands {
		fmt.Fprint(stderr, gcUsage)
		return 2
	}
	if err := store.CheckFormat(*root); err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	switch args[0] {
	case "restore":
		if err := gc.Restore(*root, fs.Arg(0), time.Now()); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		fmt.Fprintf(stdout, "restored %s\n", fs.Arg(0))
		return 0
	case "reset-instance":
		if err := gc.ResetInstance(*root, time.Now()); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		fmt.Fprintln(stdout, "the next mark's pb-api is this store's, and every grace period starts again")
		return 0
	}
	st, err := gc.ReadStatus(*root)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	if st.Instance == "" {
		fmt.Fprintln(stdout, "no mark yet")
	} else {
		fmt.Fprintf(stdout, "pb-api instance %s, last mark %s\n", st.Instance, st.LastMarkAt.Format(time.RFC3339))
	}
	fmt.Fprintf(stdout, "%d candidates\n", st.Candidates)
	for _, day := range slices.Sorted(maps.Keys(st.Quarantined)) {
		fmt.Fprintf(stdout, "quarantined %s: %s\n", day, strings.Join(st.Quarantined[day], " "))
	}
	return 0
}
