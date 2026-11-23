// Package server is the asset pipeline's HTTP API: upload an image, read an
// asset's reference, and fetch its variant files.
//
//	POST /v1/assets         upload (multipart field "file", or a raw image body, with `X-PB-Upload: 1`); returns the AssetRef
//	GET  /v1/assets/{id}    the AssetRef of an uploaded image
//	GET  /files/{name}      a variant file, cacheable forever
//	GET  /healthz           liveness
package server

import (
	"context"
	"crypto/subtle"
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
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// Config sets up a Server.
type Config struct {
	Store   *store.Store
	Options pipeline.Options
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
	// Token, when set, must be sent as `Authorization: Bearer <token>` to upload.
	// Reading assets and files never needs it: they end up on a public site.
	Token string
	// MaxUploadBytes caps an upload's size.
	MaxUploadBytes int64
	// MaxConcurrent caps how many uploads are read and processed at once; more
	// wait before their bodies are read.
	MaxConcurrent int
	// MemoryBudget caps the memory, in bytes, that images being processed may
	// take together, by Options.MemoryEstimate. An image larger than the whole
	// budget runs alone. 0 means DefaultMemoryBudget.
	MemoryBudget int64
	// Logger receives one line per upload. Nil uses slog.Default().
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
	memory  *budget
	hosts   []string
	mux     *http.ServeMux
	log     *slog.Logger
	base    string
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
	s := &Server{
		cfg:     cfg,
		uploads: make(chan struct{}, cfg.MaxConcurrent),
		memory:  newBudget(cfg.MemoryBudget),
		hosts:   hosts,
		mux:     http.NewServeMux(),
		log:     logger,
		base:    strings.TrimRight(cfg.PublicURL, "/") + "/files",
	}
	s.mux.HandleFunc("POST /v1/assets", s.upload)
	s.mux.HandleFunc("GET /v1/assets/{id}", s.getAsset)
	s.mux.HandleFunc("GET /files/{name}", s.getFile)
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ok\n")
	})
	return s, nil
}

// ServeHTTP checks the Host header, adds CORS and security headers, answers
// preflight requests, and routes everything else.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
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

func (s *Server) authorised(r *http.Request) bool {
	if s.cfg.Token == "" {
		return true
	}
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	return ok && subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1
}

// readUpload returns the image bytes and file name from a multipart form
// (field "file") or a raw body (name from the `name` query parameter).
func (s *Server) readUpload(w http.ResponseWriter, r *http.Request) ([]byte, string, error) {
	// The form has some overhead beyond the file itself.
	r.Body = http.MaxBytesReader(w, r.Body, s.cfg.MaxUploadBytes+64<<10)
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
		s.log.Info("upload refused", "origin", origin)
		writeError(w, http.StatusForbidden, "forbidden-origin",
			"Uploads from "+origin+" are not allowed. Start the server with -allow-origin "+origin+" to allow them.")
		return
	}
	if r.Header.Get(UploadHeader) != "1" {
		writeError(w, http.StatusForbidden, "missing-upload-header",
			"Send the header "+UploadHeader+": 1 with an upload.")
		return
	}
	if !s.authorised(r) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="assets"`)
		writeError(w, http.StatusUnauthorized, "unauthorized", "Uploading needs the asset server's token.")
		return
	}

	// Wait for a turn before reading the body, so waiting uploads hold no more
	// than their connection; give up if the client does.
	select {
	case s.uploads <- struct{}{}:
		defer func() { <-s.uploads }()
	case <-r.Context().Done():
		return
	}

	data, name, err := s.readUpload(w, r)
	var tooBig *http.MaxBytesError
	switch {
	case errors.As(err, &tooBig) || (err == nil && int64(len(data)) > s.cfg.MaxUploadBytes):
		writeError(w, http.StatusRequestEntityTooLarge, "too-large",
			"The file is larger than the "+formatMB(s.cfg.MaxUploadBytes)+" upload limit.")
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

	// The header says how large the image is; refuse it or wait for enough of
	// the memory budget before decoding any pixels.
	_, cfg, err := imaging.Probe(data, s.cfg.Options.Limits)
	if err != nil {
		s.reject(w, name, data, err)
		return
	}
	weight, err := s.memory.acquire(r.Context(), s.cfg.Options.MemoryEstimate(cfg.Width, cfg.Height))
	if err != nil {
		return
	}
	defer s.memory.release(weight)

	start := time.Now()
	asset, created, err := Ingest(s.cfg.Store, data, name, s.cfg.Options)
	if err != nil {
		s.reject(w, name, data, err)
		return
	}
	s.log.Info("upload", "id", asset.ID, "name", name, "bytes", len(data),
		"variants", len(asset.Variants), "created", created, "took", time.Since(start).Round(time.Millisecond))
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	writeJSON(w, status, asset.Ref(s.base))
}

func (s *Server) reject(w http.ResponseWriter, name string, data []byte, err error) {
	status, code := classify(err)
	s.log.Info("upload rejected", "name", name, "bytes", len(data), "error", err)
	writeError(w, status, code, message(err))
}

// Ingest processes an upload into the store, or returns the stored asset when
// the same image was already processed with the same options. `created` is true
// when new variants were written.
func Ingest(st *store.Store, data []byte, name string, opts pipeline.Options) (asset pipeline.Asset, created bool, err error) {
	id := pipeline.IDFor(data)
	unlock := st.Lock(id)
	defer unlock()
	if existing, err := st.Get(id); err == nil && existing.Fingerprint == opts.Fingerprint() && st.Complete(existing) {
		return existing, false, nil
	}
	asset, files, err := pipeline.Process(data, name, opts)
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
	}
	return http.StatusInternalServerError, "internal"
}

func message(err error) string {
	switch {
	case errors.Is(err, imaging.ErrSVG):
		return "SVG images are not accepted, because they can contain scripts. Export it as PNG instead."
	case errors.Is(err, imaging.ErrUnsupported):
		return "This is not a JPEG, PNG, GIF, WebP or AVIF image."
	case errors.Is(err, imaging.ErrTooLarge):
		return "The image is too large: " + strings.TrimPrefix(err.Error(), imaging.ErrTooLarge.Error()+": ") + "."
	case errors.Is(err, imaging.ErrCorrupt):
		return "The image could not be read; the file may be damaged."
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
		s.log.Error("reading asset", "id", r.PathValue("id"), "error", err)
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
	h.Set("Content-Type", contentTypes[name[strings.LastIndex(name, "."):]])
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
