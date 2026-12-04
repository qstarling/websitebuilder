package httpapi

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/observe"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// maxIssues bounds the issues a 422 lists.
const maxIssues = 50

// document is a site document as received: the exact bytes, which are what
// is stored, hashed and served back.
type document struct {
	raw    []byte
	sha    []byte
	schema int
}

// readEnvelope reads a body holding a document under "document" into dst,
// whose Document field is a json.RawMessage. The document may be as large
// as -max-document-mb; the rest of the envelope is small.
func (s *Server) readEnvelope(w http.ResponseWriter, r *http.Request, dst any, raw func() json.RawMessage) bool {
	if !decodeLimited(w, r, dst, s.cfg.Limits.MaxDocumentBytes+smallBody, "document-too-large") {
		return false
	}
	if int64(len(raw())) > s.cfg.Limits.MaxDocumentBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "document-too-large",
			"The document is larger than "+strconv.FormatInt(s.cfg.Limits.MaxDocumentBytes>>20, 10)+" MiB.")
		return false
	}
	if len(raw()) == 0 {
		writeError(w, http.StatusBadRequest, "bad-request", "The body has no document.")
		return false
	}
	return true
}

// checkDocument validates a document as the editor would. It answers 422
// (or 503 when the validator is saturated) itself and returns false.
func (s *Server) checkDocument(w http.ResponseWriter, r *http.Request, raw []byte) (document, bool) {
	start := time.Now()
	result, err := s.cfg.Validator.Check(r.Context(), raw)
	s.metrics.validation.ObserveSince(start)
	if err != nil {
		s.fail(w, r, err)
		return document{}, false
	}
	if !result.OK() {
		issues := result.Issues
		if len(issues) > maxIssues {
			issues = issues[:maxIssues]
		}
		e := apiError{Code: "invalid-document", Message: "The document does not match the site document schema.", Issues: issues}
		if result.UnsupportedVersion {
			e.Code = "unsupported-schema-version"
			e.Message = "This server takes documents of schema version " + strconv.Itoa(s.cfg.Validator.SchemaVersion()) + "."
		}
		writeAPIError(w, http.StatusUnprocessableEntity, e)
		return document{}, false
	}
	return document{raw: raw, sha: sha256Sum(raw), schema: s.cfg.Validator.SchemaVersion()}, true
}

func sha256Sum(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

// idempotencyKey reads the Idempotency-Key header: optional, but when sent
// it must be 1 to 128 characters of the request-ID alphabet.
func idempotencyKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	key := r.Header.Get("Idempotency-Key")
	if key == "" || observe.RequestID(key) == key {
		return key, true
	}
	writeError(w, http.StatusBadRequest, "bad-request", "An Idempotency-Key is 1 to 128 letters, digits and . _ : / -.")
	return "", false
}

// etag is a revision's entity tag.
func etag(revisionID string) string { return `"` + revisionID + `"` }

// ifMatch reads If-Match: one revision's entity tag. Absent, it is 428.
func ifMatch(w http.ResponseWriter, r *http.Request) (string, bool) {
	v := strings.TrimSpace(r.Header.Get("If-Match"))
	if v == "" {
		writeError(w, http.StatusPreconditionRequired, "if-match-required",
			"Send If-Match with the ETag of the revision this change is based on.")
		return "", false
	}
	return strings.Trim(strings.TrimPrefix(v, "W/"), `"`), true
}

type revisionView struct {
	ID              string    `json:"id"`
	ProjectID       string    `json:"projectId"`
	ParentID        string    `json:"parentId,omitempty"`
	ConfigurationID string    `json:"configurationId"`
	SHA256          string    `json:"sha256"`
	Size            int64     `json:"size"`
	SchemaVersion   int       `json:"schemaVersion"`
	AuthorID        string    `json:"authorId"`
	Kind            string    `json:"kind"`
	Message         string    `json:"message,omitempty"`
	RestoredFrom    string    `json:"restoredFrom,omitempty"`
	CreatedAt       time.Time `json:"createdAt"`
}

func viewRevision(r store.Revision) revisionView {
	return revisionView{
		ID: r.ID, ProjectID: r.ProjectID, ParentID: r.ParentID, ConfigurationID: r.ConfigurationID,
		SHA256: hex.EncodeToString(r.BlobSHA256), Size: r.Size, SchemaVersion: r.SchemaVersion, AuthorID: r.AuthorID,
		Kind: r.Kind, Message: r.Message, RestoredFrom: r.RestoredFrom, CreatedAt: r.CreatedAt,
	}
}

// serveDocument sends a revision's document as stored, with the revision as
// its ETag, or 304 when the client has it.
func (s *Server) serveDocument(w http.ResponseWriter, r *http.Request, rev store.Revision) {
	tag := etag(rev.ID)
	w.Header().Set("ETag", tag)
	if inm := r.Header.Get("If-None-Match"); inm != "" {
		for part := range strings.SplitSeq(inm, ",") {
			if p := strings.TrimSpace(part); p == tag || p == "W/"+tag || p == "*" {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
	}
	blob, err := s.store.GetBlob(r.Context(), rev.ProjectID, rev.BlobSHA256)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(blob.Bytes)))
	_, _ = w.Write(blob.Bytes)
}

// Pagination.

const (
	defaultLimit = 50
	maxLimit     = 200
)

type cursorJSON struct {
	T  int64  `json:"t"`
	ID string `json:"id"`
}

// page reads ?limit= and ?cursor=. A cursor is opaque to clients: the
// keyset position (created_at, id) of the last item they saw.
func page(w http.ResponseWriter, r *http.Request) (store.Page, bool) {
	q := r.URL.Query()
	p := store.Page{Limit: defaultLimit}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxLimit {
			writeError(w, http.StatusBadRequest, "bad-request", "limit is 1 to 200.")
			return p, false
		}
		p.Limit = n
	}
	if v := q.Get("cursor"); v != "" {
		c, err := decodeCursor(v)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad-request", "The cursor is not one this server gave out.")
			return p, false
		}
		p.After = c
	}
	return p, true
}

func encodeCursor(t time.Time, id string) string {
	data, _ := json.Marshal(cursorJSON{T: t.UnixMicro(), ID: id})
	return base64.RawURLEncoding.EncodeToString(data)
}

func decodeCursor(s string) (store.Cursor, error) {
	data, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return store.Cursor{}, err
	}
	var c cursorJSON
	if err := json.Unmarshal(data, &c); err != nil {
		return store.Cursor{}, err
	}
	if c.ID == "" || len(c.ID) > 64 {
		return store.Cursor{}, errors.New("bad cursor")
	}
	return store.Cursor{CreatedAt: time.UnixMicro(c.T).UTC(), ID: c.ID}, nil
}

// nextCursor is the cursor after a full page, or "" after the last one.
func nextCursor(p store.Page, n int, last func() (time.Time, string)) string {
	if n < p.Limit {
		return ""
	}
	t, id := last()
	return encodeCursor(t, id)
}
