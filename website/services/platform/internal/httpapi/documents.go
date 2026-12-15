package httpapi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/observe"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/pagination"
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
	// Pruned is set when retention has removed the revision's document.
	Pruned bool `json:"pruned,omitempty"`
}

func viewRevision(r store.Revision) revisionView {
	return revisionView{
		ID: r.ID, ProjectID: r.ProjectID, ParentID: r.ParentID, ConfigurationID: r.ConfigurationID,
		SHA256: hex.EncodeToString(r.BlobSHA256), Size: r.Size, SchemaVersion: r.SchemaVersion, AuthorID: r.AuthorID,
		Kind: r.Kind, Message: r.Message, RestoredFrom: r.RestoredFrom, CreatedAt: r.CreatedAt, Pruned: r.Pruned,
	}
}

// notModified sets the ETag tag and, when If-None-Match names it, answers 304.
func notModified(w http.ResponseWriter, r *http.Request, tag string) bool {
	w.Header().Set("ETag", tag)
	if !etagListed(r.Header.Values("If-None-Match"), tag) {
		return false
	}
	w.WriteHeader(http.StatusNotModified)
	return true
}

// etagListed reports whether If-None-Match's lines name tag, weakly
// compared, or are "*". Commas split them only between quoted tags; a line
// is read up to anything that is not an entity-tag.
func etagListed(lines []string, tag string) bool {
	for _, v := range lines {
		for v = strings.TrimLeft(v, ", \t"); v != ""; v = strings.TrimLeft(v, ", \t") {
			t := "*"
			if q := strings.TrimPrefix(v, "W/"); strings.HasPrefix(q, `"`) {
				end := strings.IndexByte(q[1:], '"') + 2
				if end == 1 {
					break
				}
				t, v = q[:end], q[end:]
			} else if v[0] == '*' {
				v = v[1:]
			} else {
				break
			}
			if v = strings.TrimLeft(v, " \t"); v != "" && v[0] != ',' {
				break
			}
			if t == "*" || t == tag {
				return true
			}
		}
	}
	return false
}

// serveDocument sends a revision's document as stored, with the revision as
// its ETag, or 304 when the client has it.
func (s *Server) serveDocument(w http.ResponseWriter, r *http.Request, rev store.Revision) {
	if rev.Pruned {
		s.failTx(w, r, errPruned)
		return
	}
	if notModified(w, r, etag(rev.ID)) {
		return
	}
	blob, err := s.store.GetBlob(r.Context(), rev.ProjectID, rev.BlobSHA256)
	if err == nil && blob.PrunedAt != nil {
		err = errPruned // pruned since the revision was read
	}
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(blob.Bytes)))
	_, _ = w.Write(blob.Bytes)
}

// page reads ?limit= and ?cursor=, or answers 400.
func page(w http.ResponseWriter, r *http.Request) (store.Page, bool) {
	q := r.URL.Query()
	p, err := pagination.Parse(q.Get("limit"), q.Get("cursor"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad-request", err.Error())
		return p, false
	}
	return p, true
}
