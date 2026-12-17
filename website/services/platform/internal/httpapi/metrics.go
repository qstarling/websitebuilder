package httpapi

import (
	"crypto/subtle"
	"io"
	"net/http"
	"strings"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/buildinfo"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/observe"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
)

// metrics are the server's Prometheus metrics, served at GET /metrics.
type metrics struct {
	registry    *observe.Registry
	requests    *observe.CounterVec
	latency     *observe.HistogramVec
	authEvents  *observe.CounterVec
	rateLimited *observe.CounterVec
	validation  *observe.HistogramVec
	revisions   *observe.CounterVec
	// tokensIssued counts deploy and upload tokens, by audience.
	tokensIssued *observe.CounterVec
	// revisionsPruned and projectsPurged count what retention removed.
	revisionsPruned *observe.CounterVec
	projectsPurged  *observe.CounterVec
	// domainChecks counts TXT checks of domain claims, by outcome.
	domainChecks  *observe.CounterVec
	domainsLapsed *observe.CounterVec
}

func newMetrics(s *Server) *metrics {
	r := &observe.Registry{}
	m := &metrics{
		registry: r,
		requests: r.NewCounterVec("pb_api_http_requests_total", "HTTP requests answered, by route and status.", "route", "status"),
		latency: r.NewHistogramVec("pb_api_http_request_duration_seconds", "Time to answer an HTTP request, by route.",
			observe.DefaultBuckets, "route"),
		authEvents: r.NewCounterVec("pb_api_auth_events_total",
			"Authentication events (register, login, reauth, recover, logout, passkey-add, passkey-remove), by kind and result.",
			"kind", "result"),
		rateLimited: r.NewCounterVec("pb_api_rate_limited_total", "Requests refused by a rate limit, by bucket.", "bucket"),
		validation: r.NewHistogramVec("pb_api_document_validation_seconds", "Time to check a site document.",
			[]float64{0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5}),
		revisions: r.NewCounterVec("pb_api_revisions_created_total", "Revisions created."),
		tokensIssued: r.NewCounterVec("pb_api_signed_tokens_issued_total", "Deploy and upload tokens issued, by audience.",
			"audience"),
		revisionsPruned: r.NewCounterVec("pb_api_revisions_pruned_total", "Revisions whose documents retention pruned."),
		projectsPurged:  r.NewCounterVec("pb_api_projects_purged_total", "Deleted projects retention purged."),
		domainChecks: r.NewCounterVec("pb_api_domain_checks_total", "TXT checks of custom domains, by result (ok, failing, unavailable).",
			"result"),
		domainsLapsed: r.NewCounterVec("pb_api_domains_lapsed_total", "Verified custom domains whose TXT record was gone too long."),
	}
	r.NewGaugeFunc("pb_api_db_open_connections", "Open database connections.",
		func() float64 { return float64(s.store.OpenConnections()) })
	build := buildinfo.Get()
	r.NewInfo("pb_api_build_info", "The running build: its version, commit and Go version.",
		"version", build.Version, "commit", build.Commit, "goversion", build.Go)
	if s.cfg.Signer != nil {
		r.NewInfo("pb_api_signing_key_info", "The kid of the key deploy and upload tokens are signed with.", "kid", s.cfg.Signer.Kid())
	}
	return m
}

// serveMetrics needs PB_API_METRICS_TOKEN as a bearer token. Without one
// configured, there are no metrics to scrape: 404.
func (s *Server) serveMetrics(w http.ResponseWriter, r *http.Request, _ *request) {
	if !bearerAllowed(w, r, s.cfg.MetricsToken, "pb-api metrics", "Metrics are off: set PB_API_METRICS_TOKEN.",
		"The metrics need the metrics token.") {
		return
	}
	w.Header().Set("Content-Type", observe.ContentType)
	s.metrics.registry.WriteText(w)
}

// bearerAllowed checks a request for a token configured in the environment:
// 404 (saying off) when none is, and 401 (saying need) unless the request
// bears it. The token is compared in constant time.
func bearerAllowed(w http.ResponseWriter, r *http.Request, token, realm, off, need string) bool {
	if token == "" {
		writeError(w, http.StatusNotFound, "not-found", off)
		return false
	}
	got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
		w.Header().Set("WWW-Authenticate", `Bearer realm="`+realm+`"`)
		writeError(w, http.StatusUnauthorized, "unauthenticated", need)
		return false
	}
	return true
}

func (s *Server) healthz(w http.ResponseWriter, _ *http.Request, _ *request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = io.WriteString(w, "ok\n")
}

// readyz is ready when the database answers.
func (s *Server) readyz(w http.ResponseWriter, r *http.Request, rq *request) {
	if err := s.store.Ping(r.Context()); err != nil {
		s.log.Warn("database ping failed", "requestId", rq.id, "error", err.Error())
		writeError(w, http.StatusServiceUnavailable, "not-ready", "The database is not answering.")
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = io.WriteString(w, "ready\n")
}

// CountRetention adds what a retention sweep removed to the metrics.
func (s *Server) CountRetention(res retention.Result) {
	s.metrics.revisionsPruned.Add(float64(res.Revisions()))
	s.metrics.projectsPurged.Add(float64(len(res.Purged)))
}
