package httpapi

import (
	"mime"
	"net/http"
	"slices"
	"strings"
)

// CSRFHeader carries the session's CSRF token on unsafe requests.
const CSRFHeader = "X-PB-CSRF"

func isSafeMethod(method string) bool {
	return method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions
}

// checkCSRF guards unsafe requests. Every one must come from an allowed
// origin (Origin, and Sec-Fetch-Site when the browser sends it); one
// authenticated by the session cookie must also carry the session's CSRF
// token; and a body must be JSON, which a cross-site form cannot send
// without a CORS preflight this server never grants. The pre-session
// ceremonies have no session yet: for them the origin check and WebAuthn's
// own origin binding stand in.
func (s *Server) checkCSRF(w http.ResponseWriter, r *http.Request, rq *request, rt *route) bool {
	if isSafeMethod(r.Method) {
		return true
	}
	// A bearer token is never sent by a browser on its own, so a request
	// carrying one cannot be forged by another site; nor can one with no
	// credentials at all, on the routes that admit any origin.
	if rq.actor.Token != nil || (rt.policy.AnyOrigin && !rq.actor.SignedIn()) {
		return checkJSON(w, r)
	}
	if site := r.Header.Get("Sec-Fetch-Site"); !s.originAllowed(r.Header.Get("Origin")) || (site != "" && site != "same-origin") {
		writeError(w, http.StatusForbidden, "csrf-failed", "This request did not come from the editor's origin.")
		return false
	}
	if rq.actor.SignedIn() && !s.sessions.CheckCSRF(rq.actor.Session, r.Header.Get(CSRFHeader)) {
		writeError(w, http.StatusForbidden, "csrf-failed", "The request's "+CSRFHeader+" header is missing or wrong; get a new one from GET /api/v1/session.")
		return false
	}
	return checkJSON(w, r)
}

// checkJSON refuses a body that is not application/json.
func checkJSON(w http.ResponseWriter, r *http.Request) bool {
	if hasBody(r) && !isJSON(r.Header.Get("Content-Type")) {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported-media-type", "Send the body as application/json.")
		return false
	}
	return true
}

// originAllowed compares an Origin header with the allowed origins exactly
// (they are lowercase; browsers send scheme and host lowercase).
func (s *Server) originAllowed(origin string) bool {
	return origin != "" && origin != "null" && slices.Contains(s.cfg.AllowedOrigins, strings.ToLower(origin))
}

// hasBody reports whether a request has a body: every POST, PUT and PATCH
// counts, so one cannot dodge the JSON check by sending its body chunked.
func hasBody(r *http.Request) bool {
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
		return true
	}
	return r.ContentLength > 0 || len(r.TransferEncoding) > 0
}

func isJSON(contentType string) bool {
	mt, _, err := mime.ParseMediaType(contentType)
	return err == nil && mt == "application/json"
}
