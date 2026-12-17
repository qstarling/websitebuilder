package server

import (
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/buildinfo"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/observe"
)

// metrics are the server's Prometheus metrics, served at GET /metrics.
type metrics struct {
	registry *observe.Registry
	requests *observe.CounterVec
	latency  *observe.HistogramVec
	// budgetWait is how long uploads waited for room in the memory budget.
	budgetWait *observe.HistogramVec
}

func newMetrics(s *Server) *metrics {
	r := &observe.Registry{}
	m := &metrics{
		registry: r,
		requests: r.NewCounterVec("pb_assets_http_requests_total", "HTTP requests answered, by route and status.", "route", "status"),
		latency: r.NewHistogramVec("pb_assets_http_request_duration_seconds", "Time to answer an HTTP request, by route.",
			observe.DefaultBuckets, "route"),
		budgetWait: r.NewHistogramVec("pb_assets_memory_budget_wait_seconds",
			"Time an upload waited for room in the memory budget before processing, by kind (image or model).",
			observe.DefaultBuckets, "kind"),
	}
	r.NewGaugeFunc("pb_assets_uploads_waiting", "Uploads waiting for a turn (-concurrency) before their bodies are read.",
		func() float64 { return float64(s.waiting.Load()) })
	r.NewGaugeFunc("pb_assets_uploads_active", "Uploads being read or processed.",
		func() float64 { return float64(len(s.uploads)) })
	r.NewGaugeFunc("pb_assets_memory_budget_waiting", "Uploads waiting for room in the memory budget.",
		func() float64 { waiting, _ := s.memory.stats(); return float64(waiting) })
	r.NewGaugeFunc("pb_assets_memory_budget_used_bytes", "Memory budget taken by uploads being processed, by estimate.",
		func() float64 { _, used := s.memory.stats(); return float64(used) })
	r.NewGaugeFunc("pb_assets_memory_budget_bytes", "The whole memory budget (-memory-budget-mb).",
		func() float64 { return float64(s.memory.size) })
	build := buildinfo.Get()
	r.NewInfo("pb_assets_build_info", "The running build: its version, commit and Go version.",
		"version", build.Version, "commit", build.Commit, "goversion", build.Go)
	if s.cfg.DeployKeys != nil {
		r.NewGaugeFunc("pb_assets_deploy_keys", "Deploy keys in use (-deploy-keys).",
			func() float64 { return float64(len(s.cfg.DeployKeys())) })
	}
	if collector := s.gc; collector != nil {
		r.NewGaugeFunc("pb_assets_gc_candidates", "Owned assets no site used at the last mark, waiting out the grace period.",
			func() float64 { n, _, _ := collector.Counts(); return float64(n) })
		r.NewCounterFunc("pb_assets_gc_quarantined_total", "Assets the garbage collector quarantined.",
			func() float64 { _, n, _ := collector.Counts(); return float64(n) })
		r.NewCounterFunc("pb_assets_gc_deleted_total", "Quarantined assets the garbage collector deleted.",
			func() float64 { _, _, n := collector.Counts(); return float64(n) })
	}
	if failures := s.cfg.DeployKeyFailures; failures != nil {
		r.NewCounterFunc("pb_assets_deploy_keys_reload_failures_total",
			"Reloads of the deploy key file that failed; the last keys stay in use.",
			func() float64 { return float64(failures()) })
	}
	return m
}

// recorder notes the status a handler wrote, for the access log and metrics.
type recorder struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (rec *recorder) WriteHeader(status int) {
	if rec.status == 0 {
		rec.status = status
	}
	rec.ResponseWriter.WriteHeader(status)
}

func (rec *recorder) Write(b []byte) (int, error) {
	if rec.status == 0 {
		rec.status = http.StatusOK
	}
	n, err := rec.ResponseWriter.Write(b)
	rec.bytes += int64(n)
	return n, err
}

// Unwrap lets http.ResponseController reach the connection, as
// http.ServeContent and MaxBytesReader may.
func (rec *recorder) Unwrap() http.ResponseWriter { return rec.ResponseWriter }

// instrument gives the request an ID (echoed in X-Request-ID), and once it is
// answered, logs it and counts it. The log has the method, the matched route
// and the path, never the query string or headers: the token travels in
// Authorization, and nothing else a client sends is needed to follow a request.
func (s *Server) instrument(w http.ResponseWriter, r *http.Request, next func(http.ResponseWriter, *http.Request)) {
	start := time.Now()
	id := observe.RequestID(r.Header.Get(observe.RequestIDHeader))
	w.Header().Set(observe.RequestIDHeader, id)
	r = r.WithContext(observe.WithRequestID(r.Context(), id))
	rec := &recorder{ResponseWriter: w}
	next(rec, r)
	if rec.status == 0 {
		// A handler that wrote nothing (a client that gave up while waiting) answered nothing.
		rec.status = 499
	}
	route := routeOf(r)
	took := time.Since(start)
	s.metrics.requests.Inc(route, strconv.Itoa(rec.status))
	s.metrics.latency.Observe(took.Seconds(), route)
	s.log.LogAttrs(r.Context(), slog.LevelInfo, "request",
		slog.String("request_id", id), slog.String("method", r.Method), slog.String("route", route),
		slog.String("path", r.URL.Path), slog.Int("status", rec.status), slog.Int64("bytes", rec.bytes),
		slog.Duration("took", took.Round(time.Microsecond)))
}

// routeOf is the mux pattern that matched r, or a name for what was answered
// before routing, so the metrics' route label stays a short, fixed list.
func routeOf(r *http.Request) string {
	switch {
	case r.Pattern != "":
		return r.Pattern
	case r.Method == http.MethodOptions:
		return "preflight"
	}
	return "unmatched"
}

// logger is the server's logger with the request's ID, for the lines a handler writes.
func (s *Server) logger(r *http.Request) *slog.Logger {
	return s.log.With("request_id", observe.RequestIDFrom(r.Context()))
}

func (s *Server) serveMetrics(w http.ResponseWriter, r *http.Request) {
	if !s.metricsAllowed(r) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="assets"`)
		writeError(w, http.StatusUnauthorized, "unauthorized", "The metrics need the asset server's token, or the metrics token.")
		return
	}
	w.Header().Set("Content-Type", observe.ContentType)
	w.Header().Set("Cache-Control", "no-store")
	s.metrics.registry.WriteText(w)
}
