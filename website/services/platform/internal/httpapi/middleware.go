package httpapi

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"runtime/debug"
	"strconv"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/observe"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// request is what the middleware learns about a request, for the layers
// after it and for the log line.
type request struct {
	id    string
	now   time.Time
	ip    netip.Addr
	actor authz.Actor
	res   authz.Resources
	// policy and resourceID are the route's, for writeTx to check again.
	policy     authz.Policy
	resourceID string
}

type requestKey struct{}

func requestFrom(ctx context.Context) *request {
	rq, _ := ctx.Value(requestKey{}).(*request)
	return rq
}

// handlerFunc is an API handler: it runs after authz, with the request's actor and resources.
type handlerFunc func(w http.ResponseWriter, r *http.Request, rq *request)

// route is one entry of the route table.
type route struct {
	pattern string
	policy  authz.Policy
	// bucket is the rate limit spent per client IP before the handler, for
	// the pre-session routes. Signed-in requests always spend the user's.
	bucket  string
	handler handlerFunc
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

// Unwrap lets http.ResponseController and http.MaxBytesReader reach the connection.
func (rec *recorder) Unwrap() http.ResponseWriter { return rec.ResponseWriter }

// instrument gives the request an ID (echoed in X-Request-ID) and, once it
// is answered, writes one log line and counts it. The line has the request
// ID, method, route pattern, status, duration, size and user ID: never a
// header, query string or body, which is where secrets travel.
func (s *Server) instrument(w http.ResponseWriter, r *http.Request, next http.HandlerFunc) {
	start := time.Now()
	rq := &request{id: observe.RequestID(r.Header.Get(observe.RequestIDHeader)), now: s.now(), ip: s.clientIP(r)}
	w.Header().Set(observe.RequestIDHeader, rq.id)
	ctx := context.WithValue(r.Context(), requestKey{}, rq)
	r = r.WithContext(ctx)
	rec := &recorder{ResponseWriter: w}
	next(rec, r)
	if rec.status == 0 {
		rec.status = 499 // the client left before anything was written
	}
	route := routeOf(r)
	took := time.Since(start)
	s.metrics.requests.Inc(route, strconv.Itoa(rec.status))
	s.metrics.latency.Observe(took.Seconds(), route)
	s.log.LogAttrs(ctx, slog.LevelInfo, "request",
		slog.String("requestId", rq.id), slog.String("method", r.Method), slog.String("route", route),
		slog.Int("status", rec.status), slog.Float64("durationMs", float64(took.Microseconds())/1000),
		slog.Int64("bytes", rec.bytes), slog.String("userId", rq.actor.User.ID))
}

// routeOf is the matched pattern, or a fixed name, so the metrics' route
// label is a short, fixed list no client can extend.
func routeOf(r *http.Request) string {
	switch {
	case r.Pattern != "":
		return r.Pattern
	case !isAPIPath(r.URL.Path):
		return "editor"
	}
	return "unmatched"
}

// recover turns a panic into a 500, logged with its stack.
func (s *Server) recover(w http.ResponseWriter, r *http.Request, next http.HandlerFunc) {
	defer func() {
		p := recover()
		if p == nil {
			return
		}
		if p == http.ErrAbortHandler {
			panic(p)
		}
		s.log.Error("panic", "requestId", requestFrom(r.Context()).id, "panic", p, "stack", string(debug.Stack()))
		writeError(w, http.StatusInternalServerError, "internal", "Something went wrong on the server.")
	}()
	next(w, r)
}

// securityHeaders are on every API answer: nothing an answer holds is a
// page to render, to cache, or to send a Referer from.
func securityHeaders(w http.ResponseWriter) {
	h := w.Header()
	h.Set("Content-Security-Policy", "default-src 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
}

// smallBody bounds the request bodies that are not documents.
const smallBody = 64 << 10

// limitBody refuses compressed bodies (a small zip of a huge document would
// get past every size check) and caps every body at the largest a request
// may need: a document plus its envelope.
func (s *Server) limitBody(w http.ResponseWriter, r *http.Request, next http.HandlerFunc) {
	if r.Header.Get("Content-Encoding") != "" {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported-media-type", "Request bodies may not be compressed.")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, s.cfg.Limits.MaxDocumentBytes+smallBody)
	next(w, r)
}

// chain is the per-route middleware: authn, csrf, ratelimit and authz, then the handler.
func (s *Server) chain(rt *route) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rq := requestFrom(r.Context())
		if !rt.policy.IgnoreSession && !s.authenticate(w, r, rq) {
			return
		}
		if !s.checkCSRF(w, r, rq, rt) {
			return
		}
		if !s.rateLimit(w, r, rq, rt) {
			return
		}
		if !s.authorize(w, r, rq, rt) {
			return
		}
		rt.handler(w, r, rq)
	})
}

// authenticate attaches the session cookie's user, if the cookie names a
// live session. A stale cookie is cleared; whether a route needs a user is
// authorize's decision.
func (s *Server) authenticate(w http.ResponseWriter, r *http.Request, rq *request) bool {
	// An API token, when one is sent, is the only credential looked at: the
	// session cookie is ignored, so a CLI request never acts as a browser's session.
	if bearer, ok := auth.BearerAPIToken(r.Header.Get("Authorization")); ok {
		tok, user, err := auth.LookupAPIToken(r.Context(), s.store, bearer, rq.now)
		if errors.Is(err, auth.ErrNoAPIToken) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="pb-api"`)
			writeError(w, http.StatusUnauthorized, "invalid-token", "The API token is wrong, expired or revoked; run pb login again.")
			return false
		}
		if err != nil {
			s.fail(w, r, err)
			return false
		}
		rq.actor = authz.Actor{User: user, Token: &tok}
		return true
	}
	token := s.sessions.Token(r)
	if token == "" {
		return true
	}
	ses, user, err := s.sessions.Lookup(r.Context(), token)
	if err != nil {
		if !errors.Is(err, auth.ErrNoSession) {
			s.fail(w, r, err)
			return false
		}
		s.sessions.ClearCookie(w)
		return true
	}
	rq.actor = authz.Actor{User: user, Session: ses}
	return true
}

// rateLimit spends the route's per-IP bucket and, when signed in, the user's.
func (s *Server) rateLimit(w http.ResponseWriter, r *http.Request, rq *request, rt *route) bool {
	if rt.bucket != "" && !s.spend(w, rt.bucket, rateKey(rq.ip)) {
		return false
	}
	if rq.actor.SignedIn() && !s.spend(w, ratelimit.User, rq.actor.User.ID) {
		return false
	}
	return true
}

// spend takes a token from a bucket, or answers 429 with Retry-After.
func (s *Server) spend(w http.ResponseWriter, bucket, key string) bool {
	ok, wait := s.limits.Allow(bucket, key)
	if ok {
		return true
	}
	s.metrics.rateLimited.Inc(bucket)
	seconds := int64(math.Ceil(wait.Seconds()))
	w.Header().Set("Retry-After", strconv.FormatInt(seconds, 10))
	writeError(w, http.StatusTooManyRequests, "rate-limited", "Too many requests; try again in "+strconv.FormatInt(seconds, 10)+" seconds.")
	return false
}

// authorize applies the route's policy and loads the resource it names.
func (s *Server) authorize(w http.ResponseWriter, r *http.Request, rq *request, rt *route) bool {
	id := r.PathValue("id")
	if rt.policy.Resource == authz.Site {
		id = r.PathValue("site")
	}
	res, err := authz.Check(r.Context(), s.store, rt.policy, rq.actor, id, rq.now)
	if err != nil {
		s.fail(w, r, err)
		return false
	}
	rq.res, rq.policy, rq.resourceID = res, rt.policy, id
	return true
}

// writeTx runs a handler's writes in a transaction that first checks the
// route's policy again, under authz's locks (authz.CheckTx), and refreshes
// rq.res. The check before the handler answers early; this one is what the
// write relies on, since access can change in between. sites are other sites
// the write locks, which CheckTx locks in a fixed order with the project's own.
func (s *Server) writeTx(r *http.Request, rq *request, fn func(q store.Queries) error, sites ...string) error {
	return s.checkedTx(r, rq, s.store.Tx, fn, sites...)
}

// refWriteTx is writeTx for a write that may store a document naming assets,
// or add a site member: it waits while a garbage collection mark is being
// sent (refTx).
func (s *Server) refWriteTx(r *http.Request, rq *request, fn func(q store.Queries) error) error {
	return s.checkedTx(r, rq, s.refTx, fn)
}

// refTx is store.RefTx, refused with a 503 while a garbage collection mark
// pb-api lost track of may still be under way (assetgc.LostMarks): a client
// tries again after it.
func (s *Server) refTx(ctx context.Context, fn func(q store.Queries) error) error {
	return s.store.RefTx(ctx, func(q store.Queries) error {
		now := s.now()
		if _, until, err := assetgc.LostMarks(ctx, q, now); err != nil {
			return err
		} else if !until.IsZero() {
			return &httpError{status: http.StatusServiceUnavailable, code: "asset-gc-recovering",
				message: "The server is recovering from an interrupted asset clean-up; try again shortly.", retryAfter: int(math.Ceil(until.Sub(now).Seconds()))}
		}
		return fn(q)
	})
}

func (s *Server) checkedTx(r *http.Request, rq *request, tx func(context.Context, func(store.Queries) error) error,
	fn func(q store.Queries) error, sites ...string) error {
	if s.beforeWriteTx != nil {
		s.beforeWriteTx(r)
	}
	ctx := r.Context()
	return tx(ctx, func(q store.Queries) error {
		res, err := authz.CheckTx(ctx, q, rq.policy, rq.actor, rq.resourceID, rq.now, sites...)
		if err != nil {
			return err
		}
		rq.res = res
		return fn(q)
	})
}
