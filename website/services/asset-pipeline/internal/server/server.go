// Package server is the asset pipeline's HTTP API: upload an image or a 3D
// model, read an asset's reference, and fetch its files.
//
//	POST /v1/assets         upload (multipart field "file", or a raw body, with `X-PB-Upload: 1`); returns the AssetRef
//	GET  /v1/assets/{id}    the AssetRef of an uploaded image or model
//	GET  /files/{name}      an image variant or model file, cacheable forever
//	GET  /healthz           liveness
//	GET  /metrics           Prometheus metrics (with the token, when one is set)
//	POST /v1/admin/gc       pb-api's mark for the garbage collector (gzipped JSON, a gc token; only with deploy keys)
//
// Every answer carries an X-Request-ID (the client's, when it sent a plausible
// one) and is logged once, with it.
package server

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/gc"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/uploadtoken"
)

// DefaultUploadsPerHour is how many uploads a user may make an hour: enough
// to import a site with a few hundred images at once.
const DefaultUploadsPerHour = 600

// Config sets up a Server.
type Config struct {
	Store   *store.Store
	Options pipeline.Options
	// Models optimises uploaded glTF and GLB models; nil refuses them. Its
	// Limits.MaxBytes caps a model upload.
	Models *model.Processor
	// PublicURL is the address the server is reached at, e.g. `https://assets.example.com`.
	// File URLs in asset references are `<PublicURL>/files/<name>`.
	PublicURL string
	// AllowedOrigins may call the API from a browser (the editor's origin). `*` allows any.
	// An upload from a browser page on any other origin is refused.
	AllowedOrigins []string
	// AllowedHosts are Host header values accepted besides loopback names
	// (localhost, 127.0.0.1, ::1) and PublicURL's host, which always are. An
	// entry without a port matches any port; `*` turns the check off. The check
	// stops DNS rebinding: a page on another site whose name has been pointed at
	// this machine.
	AllowedHosts []string
	// Token, when set, is the legacy single upload token: sent as
	// `Authorization: Bearer <token>`, it may upload without a quota. Reading
	// assets and files never needs a token: they end up on public sites, and
	// their names are content hashes.
	Token string
	// DeployKeys reads pb-api's public keys, at each upload (a KeyFile's
	// Current: they change in a rotation). When set, upload tokens pb-api
	// signed are accepted, each counted against its user's quota (the qb
	// claim) in Ledger and limited to UploadsPerHour.
	DeployKeys func() uploadtoken.Keys
	// DeployKeyFailures counts the key file's failed reloads, for the metrics; nil is none.
	DeployKeyFailures func() int64
	// Ledger counts each user's uploads; nil opens <store>/ledger.jsonl.
	Ledger *Ledger
	// UploadsPerHour caps a user's uploads with upload tokens (default DefaultUploadsPerHour).
	UploadsPerHour int
	// GC sets up the garbage collector pb-api drives with POST /v1/admin/gc,
	// which needs DeployKeys; zero is gc.DefaultOptions.
	GC gc.Options
	// MetricsToken, when set, also reads /metrics; with DeployKeys and no
	// Token, it is the only way to.
	MetricsToken string
	// Now is the clock; nil is time.Now.
	Now func() time.Time
	// MaxUploadBytes caps an image upload's size.
	MaxUploadBytes int64
	// MaxConcurrent caps how many uploads are read and processed at once; more
	// wait before their bodies are read.
	MaxConcurrent int
	// MemoryBudget caps the memory, in bytes, that uploads being processed may
	// take together, by Options.MemoryEstimate (and model.Options.MemoryEstimate).
	// An upload larger than the whole budget runs alone. 0 means DefaultMemoryBudget.
	MemoryBudget int64
	// Logger receives one line per request and per upload. Nil uses slog.Default().
	Logger *slog.Logger
}

// DefaultMemoryBudget fits the largest image the default limits accept, about
// 1.7 GB by MemoryEstimate, so such images are processed one at a time.
const DefaultMemoryBudget = 2 << 30

// UploadHeader must be sent with every upload, as `X-PB-Upload: 1`. A plain
// HTML form cannot send it, and a page's script can only after the browser has
// asked this server (a CORS preflight), which allows only AllowedOrigins.
const UploadHeader = "X-PB-Upload"

// Server handles the API. Create it with New.
type Server struct {
	cfg     Config
	uploads chan struct{}
	// waiting counts uploads waiting for a place in uploads.
	waiting atomic.Int64
	memory  *budget
	metrics *metrics
	// uploadRate limits each upload token user's uploads.
	uploadRate *rateLimit
	hosts      []string
	// gc is the garbage collector; nil without DeployKeys.
	gc   *gc.Collector
	mux  *http.ServeMux
	log  *slog.Logger
	base string
}

// New checks cfg and builds the handler.
func New(cfg Config) (*Server, error) {
	if cfg.Store == nil {
		return nil, errors.New("a store is needed")
	}
	if err := cfg.Options.Validate(); err != nil {
		return nil, err
	}
	if cfg.MaxUploadBytes <= 0 {
		cfg.MaxUploadBytes = 25 << 20
	}
	if cfg.MaxConcurrent <= 0 {
		cfg.MaxConcurrent = 2
	}
	if cfg.MemoryBudget <= 0 {
		cfg.MemoryBudget = DefaultMemoryBudget
	}
	public, err := url.Parse(cfg.PublicURL)
	if err != nil {
		return nil, fmt.Errorf("public URL: %w", err)
	}
	var hosts []string
	for _, host := range append([]string{public.Host}, cfg.AllowedHosts...) {
		if host != "" {
			hosts = append(hosts, host)
		}
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.UploadsPerHour <= 0 {
		cfg.UploadsPerHour = DefaultUploadsPerHour
	}
	if cfg.DeployKeys != nil && cfg.Ledger == nil {
		ledger, err := openLedger(filepath.Join(cfg.Store.Root(), "ledger.jsonl"), logger)
		if err != nil {
			return nil, err
		}
		cfg.Ledger = ledger
	}
	s := &Server{
		cfg:     cfg,
		uploads: make(chan struct{}, cfg.MaxConcurrent),
		memory:  newBudget(cfg.MemoryBudget),
		hosts:   hosts,
		mux:     http.NewServeMux(),
		log:     logger,
		base:    strings.TrimRight(cfg.PublicURL, "/") + "/files",
		// The window is an hour: UploadsPerHour.
		uploadRate: newRateLimit(cfg.UploadsPerHour, time.Hour),
	}
	if cfg.DeployKeys != nil {
		if cfg.GC == (gc.Options{}) {
			cfg.GC = gc.DefaultOptions()
		}
		if s.gc, err = gc.Open(cfg.Store, cfg.Ledger, cfg.GC, cfg.Now, logger); err != nil {
			return nil, err
		}
		s.mux.HandleFunc("POST /v1/admin/gc", s.collect)
	}
	s.mux.HandleFunc("POST /v1/assets", s.upload)
	s.mux.HandleFunc("GET /v1/assets/{id}", s.getAsset)
	s.mux.HandleFunc("GET /files/{name}", s.getFile)
	s.metrics = newMetrics(s)
	s.mux.HandleFunc("GET /metrics", s.serveMetrics)
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ok\n")
	})
	return s, nil
}

// ServeHTTP answers a request through route, with a request ID, a log line and metrics.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.instrument(w, r, s.route)
}

// route checks the Host header, adds CORS and security headers, answers
// preflight requests, and routes everything else.
func (s *Server) route(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	if !s.hostAllowed(r.Host) {
		writeError(w, http.StatusMisdirectedRequest, "bad-host",
			"This server does not answer to "+strconv.Quote(r.Host)+". Start it with -allow-host to add the name.")
		return
	}
	// Variant files are embedded by sites on other origins.
	h.Set("Cross-Origin-Resource-Policy", "cross-origin")
	wildcard := slices.Contains(s.cfg.AllowedOrigins, "*")
	if !wildcard {
		// The answer depends on Origin even when there is none: a copy cached for a plain <img> (no CORS headers)
		// must not be reused for the editor's fetch of the same file.
		h.Add("Vary", "Origin")
	}
	if origin := r.Header.Get("Origin"); origin != "" && s.originAllowed(origin) {
		if wildcard {
			h.Set("Access-Control-Allow-Origin", "*")
		} else {
			h.Set("Access-Control-Allow-Origin", origin)
		}
		h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, "+UploadHeader)
		h.Set("Access-Control-Max-Age", "600")
	}
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) originAllowed(origin string) bool {
	for _, allowed := range s.cfg.AllowedOrigins {
		if allowed == "*" || strings.EqualFold(allowed, origin) {
			return true
		}
	}
	return false
}

// hostAllowed reports whether a request's Host is a loopback name, PublicURL's
// host, or one of AllowedHosts.
func (s *Server) hostAllowed(hostport string) bool {
	host, port, err := net.SplitHostPort(hostport)
	if err != nil {
		host, port = hostport, ""
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	if host == "localhost" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	for _, allowed := range s.hosts {
		if allowed == "*" {
			return true
		}
		aHost, aPort, err := net.SplitHostPort(allowed)
		if err != nil {
			aHost, aPort = allowed, ""
		}
		if strings.EqualFold(strings.TrimSuffix(aHost, "."), host) && (aPort == "" || aPort == port) {
			return true
		}
	}
	return false
}

type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(body)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]apiError{"error": {Code: code, Message: message}})
}

func bearer(r *http.Request) string {
	got, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return got
}

func sameToken(got, want string) bool {
	return want != "" && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// metricsAllowed reports whether a request may read /metrics: with the
// metrics token or the legacy token, or on a server that has neither and no
// deploy keys.
func (s *Server) metricsAllowed(r *http.Request) bool {
	got := bearer(r)
	if sameToken(got, s.cfg.MetricsToken) || sameToken(got, s.cfg.Token) {
		return true
	}
	return s.cfg.Token == "" && s.cfg.MetricsToken == "" && s.cfg.DeployKeys == nil
}

// authorise decides whether a request may upload: with an upload token from
// pb-api (its claims are returned), the legacy token, or on a server that
// has neither. It answers the request itself when it may not.
func (s *Server) authorise(w http.ResponseWriter, r *http.Request) (*uploadtoken.Claims, bool) {
	got := bearer(r)
	refuse := func(status int, code, message string) (*uploadtoken.Claims, bool) {
		if status == http.StatusUnauthorized {
			w.Header().Set("WWW-Authenticate", `Bearer realm="assets"`)
		}
		writeError(w, status, code, message)
		return nil, false
	}
	if s.cfg.DeployKeys != nil && strings.HasPrefix(got, uploadtoken.Prefix) {
		c, err := uploadtoken.Verify(s.cfg.DeployKeys(), got, uploadtoken.Audience, s.cfg.Now())
		if err == nil {
			err = uploadtoken.Authorize(c, "", uploadtoken.ActUpload)
		}
		reason := uploadtoken.ReasonOf(err)
		if err != nil {
			s.logger(r).Info("upload token refused", "reason", reason)
		}
		switch reason {
		case "":
		// A token of a key no longer listed (after a rotation) is answered as an
		// expired one, so the client asks pb-api for a new token once.
		case uploadtoken.ReasonExpired, uploadtoken.ReasonUnknownKey:
			return refuse(http.StatusUnauthorized, "token-expired", "The upload token has expired; get a new one from the account server.")
		case uploadtoken.ReasonWrongSite, uploadtoken.ReasonNotAllowed:
			return refuse(http.StatusForbidden, "not-allowed", "This token does not allow uploads.")
		default:
			return refuse(http.StatusUnauthorized, "token-invalid", "The upload token is not valid here.")
		}
		if ok, wait := s.uploadRate.allow(c.Sub, s.cfg.Now()); !ok {
			seconds := int(math.Ceil(wait.Seconds()))
			w.Header().Set("Retry-After", strconv.Itoa(max(seconds, 1)))
			return refuse(http.StatusTooManyRequests, "rate-limited", "Too many uploads in the last hour; try again later.")
		}
		return &c, true
	}
	if sameToken(got, s.cfg.Token) || (s.cfg.Token == "" && s.cfg.DeployKeys == nil) {
		return nil, true
	}
	return refuse(http.StatusUnauthorized, "unauthorized", "Uploading needs an upload token, or the asset server's token.")
}

// maxMarkBytes caps a mark's JSON, once unzipped: a few hundred bytes for
// each of hundreds of thousands of assets.
const maxMarkBytes = 256 << 20

// collect takes pb-api's mark for the garbage collector. It needs a token
// pb-api signed for pb-assets with the gc action: an upload token, or the
// legacy token, cannot.
func (s *Server) collect(w http.ResponseWriter, r *http.Request) {
	got := bearer(r)
	if !strings.HasPrefix(got, uploadtoken.Prefix) {
		status, code := http.StatusUnauthorized, "unauthorized"
		if sameToken(got, s.cfg.Token) {
			status, code = http.StatusForbidden, "not-allowed"
		}
		writeError(w, status, code, "The garbage collector takes marks only from pb-api, with a gc token.")
		return
	}
	c, err := uploadtoken.Verify(s.cfg.DeployKeys(), got, uploadtoken.Audience, s.cfg.Now())
	if err != nil {
		s.logger(r).Info("gc token refused", "reason", uploadtoken.ReasonOf(err))
		writeError(w, http.StatusUnauthorized, "token-invalid", "The gc token is not valid here.")
		return
	}
	// pb-api's own token, for the gc action alone.
	if uploadtoken.Authorize(c, "", uploadtoken.ActGC) != nil || len(c.Act) != 1 || c.Sub != uploadtoken.Issuer {
		writeError(w, http.StatusForbidden, "not-allowed", "This token does not allow collecting garbage.")
		return
	}
	var body io.Reader = http.MaxBytesReader(w, r.Body, maxMarkBytes)
	if r.Header.Get("Content-Encoding") == "gzip" {
		zr, err := gzip.NewReader(body)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad-request", "The mark is not gzip.")
			return
		}
		body = io.LimitReader(zr, maxMarkBytes)
	}
	var mark gc.Mark
	if err := json.NewDecoder(body).Decode(&mark); err != nil || mark.Instance == "" {
		writeError(w, http.StatusBadRequest, "bad-request", "The mark must be JSON with an instance and a live set.")
		return
	}
	// The token's expiry is the mark's deadline: pb-api holds new references
	// back until then (and no longer), so a real mark stops there, and when
	// pb-api gives up on the request.
	report, err := s.gc.Mark(r.Context(), mark, time.Unix(c.Exp, 0))
	// pb-api's audit event for the mark names its jti too.
	log := s.logger(r).With("jti", c.Jti, "dryRun", report.DryRun, "owned", report.Owned, "live", report.Live,
		"candidates", report.Candidates, "quarantined", len(report.Quarantined), "deleted", len(report.Deleted), "restored", len(report.Restored))
	if errors.Is(err, gc.ErrLate) {
		log.Warn("gc mark stopped at its deadline", "error", err)
		writeError(w, http.StatusConflict, "too-late", fmt.Sprintf("%v; it quarantined %d assets and deleted %d before it stopped.",
			err, len(report.Quarantined), len(report.Deleted)))
		return
	}
	for code, refusal := range map[string]error{"empty-live-set": gc.ErrEmpty, "foreign-instance": gc.ErrInstance, "too-many": gc.ErrTooMany} {
		if errors.Is(err, refusal) {
			log.Warn("gc mark refused", "error", err)
			writeError(w, http.StatusConflict, code, err.Error())
			return
		}
	}
	if err != nil {
		log.Error("gc mark failed", "error", err)
		writeError(w, http.StatusInternalServerError, "internal", "The mark failed part way; the log has the details.")
		return
	}
	log.Info("gc mark")
	writeJSON(w, http.StatusOK, report)
}

// maxUploadBytes is the largest upload of any kind.
func (s *Server) maxUploadBytes() int64 {
	if s.cfg.Models == nil {
		return s.cfg.MaxUploadBytes
	}
	return max(s.cfg.MaxUploadBytes, int64(s.cfg.Models.Options().Limits.MaxBytes))
}

// uploadLimit is the largest upload accepted of data's kind.
func (s *Server) uploadLimit(data []byte) int64 {
	if _, ok := model.Sniff(data); ok && s.cfg.Models != nil {
		return int64(s.cfg.Models.Options().Limits.MaxBytes)
	}
	return s.cfg.MaxUploadBytes
}

// readUpload returns the uploaded bytes and file name from a multipart form
// (field "file") or a raw body (name from the `name` query parameter).
func (s *Server) readUpload(w http.ResponseWriter, r *http.Request) ([]byte, string, error) {
	// The form has some overhead beyond the file itself.
	r.Body = http.MaxBytesReader(w, r.Body, s.maxUploadBytes()+64<<10)
	mediaType, params, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if mediaType != "multipart/form-data" {
		data, err := io.ReadAll(r.Body)
		return data, r.URL.Query().Get("name"), err
	}
	if params["boundary"] == "" {
		return nil, "", errBadForm
	}
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, "", errBadForm
	}
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			return nil, "", errNoFile
		}
		if err != nil {
			return nil, "", err
		}
		if part.FormName() != "file" {
			_ = part.Close()
			continue
		}
		data, err := io.ReadAll(part)
		return data, part.FileName(), err
	}
}

var (
	errBadForm = errors.New("bad multipart form")
	errNoFile  = errors.New(`the form has no "file" field`)
)

func (s *Server) upload(w http.ResponseWriter, r *http.Request) {
	// Browsers send Origin with every cross-origin POST, forms included; tools
	// such as curl send none.
	if origin := r.Header.Get("Origin"); origin != "" && !s.originAllowed(origin) {
		s.logger(r).Info("upload refused", "origin", origin)
		writeError(w, http.StatusForbidden, "forbidden-origin",
			"Uploads from "+origin+" are not allowed. Start the server with -allow-origin "+origin+" to allow them.")
		return
	}
	if r.Header.Get(UploadHeader) != "1" {
		writeError(w, http.StatusForbidden, "missing-upload-header",
			"Send the header "+UploadHeader+": 1 with an upload.")
		return
	}
	claims, ok := s.authorise(w, r)
	if !ok {
		return
	}

	// Wait for a turn before reading the body, so waiting uploads hold no more
	// than their connection; give up if the client does.
	s.waiting.Add(1)
	select {
	case s.uploads <- struct{}{}:
		s.waiting.Add(-1)
		defer func() { <-s.uploads }()
	case <-r.Context().Done():
		s.waiting.Add(-1)
		return
	}

	data, name, err := s.readUpload(w, r)
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig):
		writeError(w, http.StatusRequestEntityTooLarge, "too-large",
			"The file is larger than the "+formatMB(s.maxUploadBytes())+" upload limit.")
		return
	case err == nil && int64(len(data)) > s.uploadLimit(data):
		writeError(w, http.StatusRequestEntityTooLarge, "too-large",
			"The file is larger than the "+formatMB(s.uploadLimit(data))+" upload limit.")
		return
	case errors.Is(err, errBadForm), errors.Is(err, errNoFile):
		writeError(w, http.StatusBadRequest, "bad-request", "Send the image as the \"file\" field of a multipart form, or as the request body.")
		return
	case err != nil:
		writeError(w, http.StatusBadRequest, "bad-request", "The upload could not be read.")
		return
	case len(data) == 0:
		writeError(w, http.StatusBadRequest, "empty", "The upload is empty.")
		return
	}

	log := s.logger(r)
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])
	if s.gc != nil {
		// A mark under way leaves this upload's asset where it is; once stored, ingest renews its record.
		s.gc.Touch(hash)
	}
	if claims != nil {
		log = log.With("sub", claims.Sub, "jti", claims.Jti)
		// The quota counts each distinct file once per user, by the upload's hash, before any work is done.
		record, err := s.cfg.Ledger.Reserve(claims.Sub, hash, int64(len(data)), claims.QB)
		if errors.Is(err, ErrQuota) {
			log.Info("upload refused: over quota", "bytes", len(data), "quota", claims.QB)
			writeError(w, http.StatusForbidden, "quota-exceeded",
				"This upload would take your account past its "+formatMB(claims.QB)+" storage quota.")
			return
		}
		stored := false
		defer func() {
			if err := record(stored); err != nil {
				log.Error("recording an upload in the ledger", "error", err)
			}
		}()
		w = &storedWriter{ResponseWriter: w, stored: &stored}
	}

	if _, ok := model.Sniff(data); ok {
		s.uploadModel(w, r, log, data, name)
		return
	}
	// The header says how large the image is; refuse it or wait for enough of
	// the memory budget before decoding any pixels.
	_, cfg, err := imaging.Probe(data, s.cfg.Options.Limits)
	if err != nil {
		s.reject(w, log, name, data, err)
		return
	}
	weight, err := s.acquire(r, "image", s.cfg.Options.MemoryEstimate(cfg.Width, cfg.Height))
	if err != nil {
		return
	}
	defer s.memory.release(weight)

	start := time.Now()
	asset, created, err := Ingest(s.cfg.Store, data, name, s.cfg.Options)
	if err != nil {
		s.reject(w, log, name, data, err)
		return
	}
	log.Info("upload", "id", asset.ID, "name", name, "bytes", len(data),
		"variants", len(asset.Variants), "created", created, "took", time.Since(start).Round(time.Millisecond))
	writeCreated(w, created, asset.Ref(s.base))
}

// uploadModel validates a model, waits for enough of the memory budget, and
// optimises it.
func (s *Server) uploadModel(w http.ResponseWriter, r *http.Request, log *slog.Logger, data []byte, name string) {
	if s.cfg.Models == nil {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported-format", "This server does not accept 3D models.")
		return
	}
	opts := s.cfg.Models.Options()
	// Check runs before the budget is taken, because the estimate needs what
	// it finds. It is bounded on its own (the JSON is scanned before it is
	// decoded, to at most about 100 MB), and at most MaxConcurrent run at once.
	parsed, err := model.Check(data, opts.Limits)
	if err != nil {
		s.reject(w, log, name, data, err)
		return
	}
	weight, err := s.acquire(r, "model", opts.MemoryEstimate(parsed, len(data)))
	if err != nil {
		return
	}
	defer s.memory.release(weight)

	start := time.Now()
	asset, created, err := IngestModel(r.Context(), s.cfg.Store, s.cfg.Models, parsed, data, name)
	if err != nil {
		s.reject(w, log, name, data, err)
		return
	}
	log.Info("model upload", "id", asset.ID, "name", name, "bytes", len(data), "glb", asset.Model.Bytes,
		"triangles", asset.Model.Triangles, "created", created, "took", time.Since(start).Round(time.Millisecond))
	writeCreated(w, created, asset.Ref(s.base))
}

// writeCreated answers 201 for a new asset and 200 for one already stored.
func writeCreated(w http.ResponseWriter, created bool, ref pipeline.Ref) {
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	if sw, ok := w.(*storedWriter); ok {
		*sw.stored = true
	}
	writeJSON(w, status, ref)
}

// storedWriter notes, for the quota ledger, that an upload was stored.
type storedWriter struct {
	http.ResponseWriter
	stored *bool
}

func (w *storedWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// acquire waits for n bytes of the memory budget for an upload of kind
// (image or model), and records how long it waited.
func (s *Server) acquire(r *http.Request, kind string, n int64) (int64, error) {
	start := time.Now()
	weight, err := s.memory.acquire(r.Context(), n)
	s.metrics.budgetWait.ObserveSince(start, kind)
	return weight, err
}

func (s *Server) reject(w http.ResponseWriter, log *slog.Logger, name string, data []byte, err error) {
	status, code := classify(err)
	log.Info("upload rejected", "name", name, "bytes", len(data), "error", err)
	writeError(w, status, code, message(err))
}

// Ingest processes an upload into the store, or returns the stored asset when
// the same image was already processed with the same options. `created` is true
// when new variants were written.
func Ingest(st *store.Store, data []byte, name string, opts pipeline.Options) (asset pipeline.Asset, created bool, err error) {
	return ingest(st, pipeline.IDFor(data), opts.Fingerprint(), func() (pipeline.Asset, []pipeline.File, error) {
		return pipeline.Process(data, name, opts)
	})
}

// IngestModel is Ingest for a model that model.Check accepted (parsed, from data).
func IngestModel(ctx context.Context, st *store.Store, models *model.Processor, parsed *model.Parsed, data []byte, name string) (
	asset pipeline.Asset, created bool, err error) {
	return ingest(st, pipeline.ModelIDFor(data), models.Options().Fingerprint(), func() (pipeline.Asset, []pipeline.File, error) {
		return models.Process(ctx, parsed, data, name)
	})
}

// ingest returns the stored asset id when it was made with the same
// fingerprint and all its files are there, or else processes it and stores it.
// Either way the record's time is now, before the upload is answered: the
// garbage collector's grace period starts again from it.
func ingest(st *store.Store, id, fingerprint string, process func() (pipeline.Asset, []pipeline.File, error)) (
	pipeline.Asset, bool, error) {
	unlock := st.Lock(id)
	defer unlock()
	if existing, err := st.Get(id); err == nil && existing.Fingerprint == fingerprint && st.Complete(existing) {
		if err := st.Renew(id); err != nil {
			return pipeline.Asset{}, false, err
		}
		return existing, false, nil
	}
	asset, files, err := process()
	if err != nil {
		return pipeline.Asset{}, false, err
	}
	if err := st.Put(asset, files); err != nil {
		return pipeline.Asset{}, false, err
	}
	return asset, true, nil
}

func classify(err error) (int, string) {
	switch {
	case errors.Is(err, imaging.ErrSVG), errors.Is(err, imaging.ErrUnsupported):
		return http.StatusUnsupportedMediaType, "unsupported-format"
	case errors.Is(err, imaging.ErrTooLarge):
		return http.StatusUnprocessableEntity, "too-many-pixels"
	case errors.Is(err, imaging.ErrCorrupt):
		return http.StatusUnprocessableEntity, "corrupt"
	case errors.Is(err, model.ErrTooLarge):
		return http.StatusRequestEntityTooLarge, "too-large"
	case errors.Is(err, model.ErrCorrupt):
		return http.StatusUnprocessableEntity, "corrupt-model"
	case errors.Is(err, model.ErrTooComplex):
		return http.StatusUnprocessableEntity, "model-too-complex"
	case errors.Is(err, model.ErrUnsupportedExtension):
		return http.StatusUnprocessableEntity, "unsupported-extension"
	}
	return http.StatusInternalServerError, "internal"
}

func message(err error) string {
	switch {
	case errors.Is(err, imaging.ErrSVG):
		return "SVG images are not accepted, because they can contain scripts. Export it as PNG instead."
	case errors.Is(err, imaging.ErrUnsupported):
		return "This is not a JPEG, PNG, GIF, WebP or AVIF image, or a glTF or GLB model."
	case errors.Is(err, imaging.ErrTooLarge):
		return "The image is too large: " + strings.TrimPrefix(err.Error(), imaging.ErrTooLarge.Error()+": ") + "."
	case errors.Is(err, imaging.ErrCorrupt):
		return "The image could not be read; the file may be damaged."
	case errors.Is(err, model.ErrTooLarge), errors.Is(err, model.ErrCorrupt),
		errors.Is(err, model.ErrTooComplex), errors.Is(err, model.ErrUnsupportedExtension):
		// The model package writes its errors to be shown: "the model is too complex: it has ...".
		msg := err.Error()
		return strings.ToUpper(msg[:1]) + msg[1:] + "."
	}
	return "The image could not be processed."
}

func formatMB(n int64) string {
	if n < 1<<20 {
		return strconv.FormatInt((n+1023)>>10, 10) + " KB"
	}
	return strconv.FormatFloat(math.Round(float64(n)/(1<<20)*10)/10, 'f', -1, 64) + " MB"
}

func (s *Server) getAsset(w http.ResponseWriter, r *http.Request) {
	asset, err := s.cfg.Store.Get(r.PathValue("id"))
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not-found", "There is no asset with that id.")
		return
	}
	if err != nil {
		s.logger(r).Error("reading asset", "id", r.PathValue("id"), "error", err)
		writeError(w, http.StatusInternalServerError, "internal", "The asset could not be read.")
		return
	}
	writeJSON(w, http.StatusOK, asset.Ref(s.base))
}

var contentTypes = map[string]string{
	".avif": "image/avif",
	".webp": "image/webp",
	".jpg":  "image/jpeg",
	".png":  "image/png",
	".glb":  model.MimeType,
}

func (s *Server) getFile(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	path, err := s.cfg.Store.FilePath(name)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	defer f.Close()
	h := w.Header()
	ext := name[strings.LastIndex(name, "."):]
	h.Set("Content-Type", contentTypes[ext])
	if ext == ".glb" {
		// 3D viewers fetch models with fetch(), which needs CORS from any page
		// the model is published on. The file is public, immutable and sent
		// without credentials, so any origin may read it.
		h.Set("Access-Control-Allow-Origin", "*")
	}
	// The name holds the content hash, so the file at a URL never changes.
	h.Set("Cache-Control", "public, max-age=31536000, immutable")
	parts := strings.Split(name, ".")
	h.Set("ETag", `"`+parts[len(parts)-2]+`"`)
	http.ServeContent(w, r, "", time.Time{}, f)
}

// Run serves s on addr until ctx is cancelled, then shuts down gracefully.
func Run(ctx context.Context, addr string, handler http.Handler) error {
	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       2 * time.Minute,
		WriteTimeout:      5 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		return srv.Shutdown(shutdown)
	}
}
