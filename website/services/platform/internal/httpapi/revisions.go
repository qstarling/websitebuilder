package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/pagination"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// maxMessage bounds a revision's message, in characters.
const maxMessage = 500

// Sentinels from inside an append's transaction, answered after it rolls back.
var (
	errHeadMoved = errors.New("the configuration's head moved")
	errReplayed  = errors.New("the idempotency key was used concurrently")
)

// errPruned answers a revision whose document retention has removed.
var errPruned = answer(http.StatusGone, "revision-pruned", "This old autosave's document has been pruned; its history entry is kept.")

// pendingRevision is a revision about to be appended to a configuration.
type pendingRevision struct {
	sha          []byte
	raw          []byte // nil when the blob exists already (a restore)
	size         int64
	schema       int
	kind         string
	message      string
	restoredFrom string
	key          string
}

type pushBody struct {
	Document json.RawMessage `json:"document"`
	Kind     string          `json:"kind"`
	Message  string          `json:"message,omitempty"`
}

// pushRevision appends a document to a configuration, if its head is still
// the revision the client's If-Match names: of two pushes from the same
// head, one wins and the other gets 412 head-moved.
func (s *Server) pushRevision(w http.ResponseWriter, r *http.Request, rq *request) {
	if !s.spend(w, ratelimit.ProjectPush, rq.res.Project.ID) {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body pushBody
	if !s.readEnvelope(w, r, &body, func() json.RawMessage { return body.Document }) {
		return
	}
	switch body.Kind {
	case store.KindAutosave, store.KindCheckpoint, store.KindImport:
	default:
		writeError(w, http.StatusBadRequest, "bad-request", "kind is autosave, checkpoint or import.")
		return
	}
	if rq.actor.Token != nil && body.Kind != store.KindImport {
		writeError(w, http.StatusBadRequest, "bad-request", "An API token pushes kind import.")
		return
	}
	if !validMessage(body.Message) {
		writeError(w, http.StatusBadRequest, "bad-request", "A message is at most 500 characters.")
		return
	}
	sum := sha256Sum(body.Document)
	if key != "" && s.replayRevision(w, r, rq, key, sum) {
		return
	}
	base, ok := ifMatch(w, r)
	if !ok {
		return
	}
	doc, ok := s.checkDocument(w, r, body.Document)
	if !ok {
		return
	}
	s.appendRevision(w, r, rq, base, pendingRevision{
		sha: doc.sha, raw: doc.raw, size: int64(len(doc.raw)), schema: doc.schema, kind: body.Kind,
		message: body.Message, key: key,
	})
}

// restoreRevision appends a new revision with an earlier revision's
// document, which history keeps: nothing is rewritten.
func (s *Server) restoreRevision(w http.ResponseWriter, r *http.Request, rq *request) {
	if !s.spend(w, ratelimit.ProjectPush, rq.res.Project.ID) {
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body struct {
		RevisionID string `json:"revisionId"`
		Message    string `json:"message,omitempty"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !validMessage(body.Message) {
		writeError(w, http.StatusBadRequest, "bad-request", "A message is at most 500 characters.")
		return
	}
	from, err := s.store.GetRevision(r.Context(), rq.res.Project.ID, body.RevisionID)
	if err == nil && from.Pruned {
		err = errPruned
	}
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	if key != "" && s.replayRevision(w, r, rq, key, from.BlobSHA256) {
		return
	}
	base, ok := ifMatch(w, r)
	if !ok {
		return
	}
	s.appendRevision(w, r, rq, base, pendingRevision{
		sha: from.BlobSHA256, size: from.Size, schema: from.SchemaVersion, kind: store.KindRestore,
		message: body.Message, restoredFrom: from.ID, key: key,
	})
}

func validMessage(m string) bool { return m == "" || validText(m, maxMessage) }

// appendRevision writes the revision and moves the configuration's head to it.
func (s *Server) appendRevision(w http.ResponseWriter, r *http.Request, rq *request, base string, pr pendingRevision) {
	ctx := r.Context()
	p := rq.res.Project
	rev := store.Revision{
		ID: store.NewID(store.PrefixRevision), ProjectID: p.ID, ParentID: base, BlobSHA256: pr.sha, Size: pr.size,
		SchemaVersion: pr.schema, AuthorID: rq.actor.User.ID, Kind: pr.kind, Message: pr.message,
		RestoredFrom: pr.restoredFrom, IdempotencyKey: pr.key, CreatedAt: rq.now,
	}
	var cfg store.Configuration
	var event *store.AuditEvent
	err := s.refWriteTx(r, rq, func(q store.Queries) error {
		var err error
		if cfg, err = q.GetConfiguration(ctx, p.ID, r.PathValue("name")); err != nil {
			return err
		}
		if cfg.RevisionID != base {
			return errHeadMoved
		}
		rev.ConfigurationID = cfg.ID
		if err := s.storeBlob(ctx, q, p, pr); err != nil {
			return err
		}
		if err := q.CreateRevision(ctx, rev); errors.Is(err, store.ErrConflict) {
			return errReplayed
		} else if err != nil {
			return err
		}
		if err := q.AdvanceConfiguration(ctx, cfg.ID, base, rev.ID, rq.actor.User.ID, rq.now); errors.Is(err, store.ErrConflict) {
			return errHeadMoved
		} else if err != nil {
			return err
		}
		if err := q.TouchProject(ctx, p.ID, rq.now); err != nil {
			return err
		}
		if rq.actor.Token == nil {
			return nil
		}
		e, err := s.record(ctx, q, rq, "revision-push-token", rq.actor.User.ID, rev.ID)
		event = &e
		return err
	})
	switch {
	case errors.Is(err, errHeadMoved):
		s.headMoved(w, r, p.ID, r.PathValue("name"))
	case errors.Is(err, errReplayed):
		if !s.replayRevision(w, r, rq, pr.key, pr.sha) {
			s.fail(w, r, err)
		}
	case err != nil:
		s.failTx(w, r, err)
	default:
		if event != nil {
			s.logAudit(ctx, *event)
		}
		s.metrics.revisions.Inc()
		writeRevisionCreated(w, rev)
	}
}

func writeRevisionCreated(w http.ResponseWriter, rev store.Revision) {
	w.Header().Set("ETag", etag(rev.ID))
	writeJSON(w, http.StatusCreated, map[string]revisionView{"revision": viewRevision(rev)})
}

// storeBlob stores a new document, charging its owner's quota; a document
// the project has already costs nothing. A pruned one pushed again is put
// back and charged again; a restore of one is refused (errPruned).
func (s *Server) storeBlob(ctx context.Context, q store.Queries, p store.Project, pr pendingRevision) error {
	b, err := q.GetBlob(ctx, p.ID, pr.sha)
	switch {
	case err == nil && b.PrunedAt == nil:
		return nil
	case err != nil && !errors.Is(err, store.ErrNotFound):
		return err
	case pr.raw == nil && err == nil:
		return errPruned
	case pr.raw == nil:
		return store.ErrNotFound
	}
	owner, err := q.GetUser(ctx, p.OwnerID)
	if err != nil {
		return err
	}
	if err := quota.Storage(ctx, q, owner, pr.size); err != nil {
		return err
	}
	blob := store.Blob{ProjectID: p.ID, SHA256: pr.sha, Bytes: pr.raw, Size: pr.size}
	if b.PrunedAt != nil {
		_, err = q.UnpruneBlob(ctx, blob)
	} else {
		_, err = q.PutBlob(ctx, blob)
	}
	if err != nil {
		return err
	}
	return q.AddProjectBytes(ctx, p.ID, pr.size)
}

// headMoved answers 412 with the configuration's current head, so the
// client can show who moved it and merge.
func (s *Server) headMoved(w http.ResponseWriter, r *http.Request, projectID, name string) {
	ctx := r.Context()
	cfg, err := s.store.GetConfiguration(ctx, projectID, name)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	head, err := s.store.GetRevision(ctx, projectID, cfg.RevisionID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	author, err := s.store.GetUser(ctx, head.AuthorID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	w.Header().Set("ETag", etag(head.ID))
	writeAPIError(w, http.StatusPreconditionFailed, apiError{
		Code: "head-moved", Message: "The configuration has changed since the revision this is based on.",
		Head: &headInfo{ID: head.ID, CreatedAt: head.CreatedAt.Format(time.RFC3339Nano), Author: author.Username},
	})
}

// replayRevision answers a retried push or restore with the revision its
// Idempotency-Key made. It reports whether it answered.
func (s *Server) replayRevision(w http.ResponseWriter, r *http.Request, rq *request, key string, sha []byte) bool {
	ctx := r.Context()
	rev, err := s.store.GetRevisionByIdempotencyKey(ctx, rq.res.Project.ID, key)
	if errors.Is(err, store.ErrNotFound) {
		return false
	}
	if err != nil {
		s.fail(w, r, err)
		return true
	}
	cfg, err := s.store.GetConfiguration(ctx, rq.res.Project.ID, r.PathValue("name"))
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		s.fail(w, r, err)
		return true
	}
	if !bytes.Equal(rev.BlobSHA256, sha) || cfg.ID != rev.ConfigurationID {
		writeError(w, http.StatusConflict, "idempotency-key-reused", "That Idempotency-Key was used for another request.")
		return true
	}
	writeRevisionCreated(w, rev)
	return true
}

func (s *Server) listRevisions(w http.ResponseWriter, r *http.Request, rq *request) {
	p, ok := page(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	configurationID := ""
	if name := r.URL.Query().Get("configuration"); name != "" {
		c, err := s.store.GetConfiguration(ctx, rq.res.Project.ID, name)
		if err != nil {
			s.fail(w, r, err)
			return
		}
		configurationID = c.ID
	}
	revs, err := s.store.ListRevisions(ctx, rq.res.Project.ID, configurationID, p)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[revisionView]{Items: make([]revisionView, len(revs))}
	for i, rev := range revs {
		out.Items[i] = viewRevision(rev)
	}
	out.NextCursor = pagination.Next(p, len(revs), func() pagination.Cursor {
		last := revs[len(revs)-1]
		return pagination.Cursor{CreatedAt: last.CreatedAt, ID: last.ID}
	})
	writeJSON(w, http.StatusOK, out)
}

// revision loads the {rid} revision of the request's project.
func (s *Server) revision(w http.ResponseWriter, r *http.Request, rq *request) (store.Revision, bool) {
	rid := r.PathValue("rid")
	if !store.IsID(store.PrefixRevision, rid) {
		s.fail(w, r, store.ErrNotFound)
		return store.Revision{}, false
	}
	rev, err := s.store.GetRevision(r.Context(), rq.res.Project.ID, rid)
	if err != nil {
		s.fail(w, r, err)
		return store.Revision{}, false
	}
	return rev, true
}

func (s *Server) getRevision(w http.ResponseWriter, r *http.Request, rq *request) {
	if rev, ok := s.revision(w, r, rq); ok {
		w.Header().Set("ETag", etag(rev.ID))
		writeJSON(w, http.StatusOK, viewRevision(rev))
	}
}

func (s *Server) getRevisionDocument(w http.ResponseWriter, r *http.Request, rq *request) {
	if rev, ok := s.revision(w, r, rq); ok {
		s.serveDocument(w, r, rev)
	}
}
