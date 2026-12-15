// Package httpapi is pb-api's HTTP API, under /api/v1, plus /healthz,
// /readyz and /metrics, and the built editor when one is configured.
//
// Every request passes through, in order: instrument (request ID, log line,
// metrics), recover, security headers, body limits, then for API routes
// authn (the session cookie), csrf, ratelimit and authz (the route's
// Policy), and only then the handler. Routes are declared in one table
// (routes.go), each with its Policy, so no route can skip authorization.
package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/docschema"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// Config is what the server needs.
type Config struct {
	Store     store.Store
	Validator *docschema.Validator
	Passkeys  *auth.Passkeys
	Secret    []byte
	// PublicURL is the origin the API is reached at; AllowedOrigins lists it
	// and the development origins. Unsafe requests must come from one.
	PublicURL      string
	AllowedOrigins []string
	CookieSecure   bool
	Signup         string
	Limits         config.Limits
	TrustedProxies []netip.Prefix
	MetricsToken   string
	Editor         EditorConfig
	// Signer signs deploy and upload tokens; nil issues none.
	Signer *tokens.Signer
	// PublishKeys are listed at /deploy-keys after Signer's: the next or
	// retiring keys of a rotation.
	PublishKeys []tokens.PublicKey
	// HostURL and AssetsURL are where pb-host and pb-assets are reached,
	// returned with the tokens for them.
	HostURL   string
	AssetsURL string
	// DomainPolicy is which custom domains sites may claim; nil turns
	// custom domains off (503 not-configured).
	DomainPolicy *domains.Policy
	// DomainTarget is what owners are told to point their domains at.
	DomainTarget DomainTarget
	// Resolver looks up the TXT records that prove domain claims; nil is
	// the system's.
	Resolver domains.Resolver
	// HostToken is the bearer token GET /host/domains needs; "" turns it off (404).
	HostToken string
	// Retention is the policy the sweep applies, which says when the trash is purged.
	Retention retention.Policy
	Logger    *slog.Logger
	// Now is the clock (tests move it); nil is time.Now.
	Now func() time.Time
}

// Server is the API. Create it with New.
type Server struct {
	cfg      Config
	store    store.Store
	sessions *auth.Sessions
	limits   *ratelimit.Limits
	log      *slog.Logger
	metrics  *metrics
	api      *http.ServeMux
	routes   []route
	editor   http.Handler
	// verifier checks domain claims, for requests and rechecks alike, so
	// both share its bound on concurrent lookups.
	verifier  *domains.Verifier
	rechecker *domains.Rechecker
	// hasUsers is set once an account is known to exist: accounts are never
	// deleted (only disabled), so a signed-out GET /session stops counting them.
	hasUsers atomic.Bool
	// beforeWriteTx, set only by tests, runs between the route's authorization
	// and the write's transaction, where access can change.
	beforeWriteTx func(*http.Request)
}

// New builds the server.
func New(cfg Config) (*Server, error) {
	if cfg.Store == nil || cfg.Validator == nil || cfg.Passkeys == nil {
		return nil, errors.New("httpapi: a store, a validator and passkeys are needed")
	}
	if len(cfg.Secret) < 32 {
		return nil, errors.New("httpapi: the secret must be at least 32 bytes")
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Resolver == nil {
		cfg.Resolver = net.DefaultResolver
	}
	if cfg.Limits.MaxDocumentBytes == 0 {
		cfg.Limits = config.DefaultLimits()
	}
	s := &Server{
		cfg:   cfg,
		store: cfg.Store,
		sessions: &auth.Sessions{
			Store: cfg.Store, Secret: cfg.Secret, Secure: cfg.CookieSecure, Now: cfg.Now,
		},
		limits:   ratelimit.New(ratelimit.Config{Limits: cfg.Limits, Now: cfg.Now}),
		log:      cfg.Logger,
		api:      http.NewServeMux(),
		verifier: domains.NewVerifier(cfg.Resolver),
	}
	s.rechecker = &domains.Rechecker{Store: cfg.Store, Verifier: s.verifier}
	cfg.Passkeys.Now = cfg.Now
	s.metrics = newMetrics(s)
	s.routes = s.routeTable()
	for i := range s.routes {
		rt := &s.routes[i]
		s.api.Handle(rt.pattern, s.chain(rt))
	}
	if cfg.Editor.Dir != "" {
		editor, err := newEditorHandler(cfg.Editor)
		if err != nil {
			return nil, err
		}
		s.editor = editor
	}
	return s, nil
}

func (s *Server) now() time.Time { return store.Time(s.cfg.Now()) }

// ServeHTTP answers a request through the outer middleware, then the API's
// routes or the editor's files.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.instrument(w, r, func(w http.ResponseWriter, r *http.Request) {
		s.recover(w, r, func(w http.ResponseWriter, r *http.Request) {
			if s.editor != nil && !isAPIPath(r.URL.Path) {
				s.editor.ServeHTTP(w, r)
				return
			}
			securityHeaders(w)
			s.limitBody(w, r, s.dispatch)
		})
	})
}

// isAPIPath reports whether a path belongs to the API rather than the editor.
func isAPIPath(path string) bool {
	return strings.HasPrefix(path, "/api/") || path == "/api" ||
		path == "/healthz" || path == "/readyz" || path == "/metrics"
}

// dispatch routes to the API mux, answering unknown routes and methods in
// the API's JSON error format rather than the mux's plain text.
func (s *Server) dispatch(w http.ResponseWriter, r *http.Request) {
	if _, pattern := s.api.Handler(r); pattern == "" {
		status, allow := muxStatus(s.api, r)
		if status == http.StatusMethodNotAllowed {
			w.Header().Set("Allow", allow)
			writeError(w, status, "method-not-allowed", "This address does not accept "+r.Method+".")
			return
		}
		writeError(w, http.StatusNotFound, "not-found", "There is nothing at this address.")
		return
	}
	s.api.ServeHTTP(w, r)
}

// muxStatus is the status (404 or 405) and Allow header the mux would answer
// an unrouted request with.
func muxStatus(mux *http.ServeMux, r *http.Request) (int, string) {
	h, _ := mux.Handler(r)
	rec := &statusRecorder{header: http.Header{}}
	h.ServeHTTP(rec, r)
	return rec.status, rec.header.Get("Allow")
}

type statusRecorder struct {
	header http.Header
	status int
}

func (s *statusRecorder) Header() http.Header         { return s.header }
func (s *statusRecorder) Write(b []byte) (int, error) { return len(b), nil }
func (s *statusRecorder) WriteHeader(status int)      { s.status = status }

// Run serves handler on addr until ctx is cancelled, then shuts down gracefully.
func Run(ctx context.Context, addr string, handler http.Handler, log *slog.Logger) error {
	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       time.Minute,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    32 << 10,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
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
