package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/docschema"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// apiError is the body of every error: {"error":{"code","message",...}}.
// Codes are kebab-case and stable; messages are for people.
type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// Extra fields, per code: issues for invalid-document, head for head-moved.
	Issues []docschema.Issue `json:"issues,omitempty"`
	Head   *headInfo         `json:"head,omitempty"`
}

type headInfo struct {
	ID        string `json:"id"`
	CreatedAt string `json:"createdAt"`
	Author    string `json:"author"`
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeAPIError(w, status, apiError{Code: code, Message: message})
}

func writeAPIError(w http.ResponseWriter, status int, e apiError) {
	writeJSON(w, status, map[string]apiError{"error": e})
}

// fail answers an error from authz, the store or the validator. Anything
// unexpected is a 500, logged with the request's ID; the client gets no
// detail of it.
func (s *Server) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, authz.ErrUnauthenticated):
		writeError(w, http.StatusUnauthorized, "unauthenticated", "Sign in first.")
	case errors.Is(err, authz.ErrHidden), errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "not-found", "There is nothing at this address.")
	case errors.Is(err, authz.ErrForbidden):
		writeError(w, http.StatusForbidden, "forbidden", "Your role does not allow this.")
	case errors.Is(err, authz.ErrRecoverySession):
		writeError(w, http.StatusForbidden, "forbidden", "A recovery session can only add a passkey, manage passkeys and recovery codes, or sign out.")
	case errors.Is(err, authz.ErrTokenNotAllowed):
		writeError(w, http.StatusForbidden, "token-not-allowed", "API tokens cannot do this; sign in to the editor instead.")
	case errors.Is(err, authz.ErrInsufficientScope):
		writeError(w, http.StatusForbidden, "insufficient-scope", "The API token does not have the scope this needs.")
	case errors.Is(err, authz.ErrTokenRequired):
		writeError(w, http.StatusForbidden, "token-required", "Only an API token can do this.")
	case errors.Is(err, authz.ErrReauthRequired):
		writeError(w, http.StatusForbidden, "reauth-required", "Confirm it is you with a passkey first.")
	case errors.Is(err, docschema.ErrBusy), errors.Is(err, docschema.ErrTimeout):
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusServiceUnavailable, "busy", "The server is busy checking documents; try again.")
	default:
		s.log.Error("internal error", "requestId", requestFrom(r.Context()).id, "route", r.Pattern, "error", err.Error())
		writeError(w, http.StatusInternalServerError, "internal", "Something went wrong on the server.")
	}
}

// readBody reads a body of at most limit bytes and checks, before any
// decoding, that it is UTF-8 and not nested too deeply. It answers the
// request itself when the body is refused.
func readBody(w http.ResponseWriter, r *http.Request, limit int64, tooLarge string) ([]byte, bool) {
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	var maxErr *http.MaxBytesError
	switch {
	case errors.As(err, &maxErr) || int64(len(data)) > limit:
		writeError(w, http.StatusRequestEntityTooLarge, tooLarge, "The request body is too large.")
		return nil, false
	case err != nil:
		writeError(w, http.StatusBadRequest, "bad-request", "The request body could not be read.")
		return nil, false
	}
	switch err := docschema.ScanJSON(data, docschema.MaxDepth); {
	case errors.Is(err, docschema.ErrNotUTF8):
		writeError(w, http.StatusBadRequest, "bad-request", "The request body is not valid UTF-8.")
		return nil, false
	case errors.Is(err, docschema.ErrTooDeep):
		writeError(w, http.StatusBadRequest, "bad-request", "The request body nests too deeply.")
		return nil, false
	}
	return data, true
}

// decode reads a small JSON body into dst, refusing unknown fields and
// anything after the value.
func decode(w http.ResponseWriter, r *http.Request, dst any) bool {
	return decodeLimited(w, r, dst, smallBody, "body-too-large")
}

func decodeLimited(w http.ResponseWriter, r *http.Request, dst any, limit int64, tooLarge string) bool {
	data, ok := readBody(w, r, limit, tooLarge)
	if !ok {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "bad-request", "The request body is not the JSON this address expects.")
		return false
	}
	if _, err := dec.Token(); err != io.EOF {
		writeError(w, http.StatusBadRequest, "bad-request", "The request body has data after its JSON value.")
		return false
	}
	return true
}
