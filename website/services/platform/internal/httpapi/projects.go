package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/pagination"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// maxProjectName bounds a project's name, in characters.
const maxProjectName = 100

type headView struct {
	Name       string    `json:"name"`
	RevisionID string    `json:"revisionId"`
	UpdatedAt  time.Time `json:"updatedAt"`
}

type projectSummaryView struct {
	ID             string     `json:"id"`
	Name           string     `json:"name"`
	SiteID         *string    `json:"siteId"`
	Owner          bool       `json:"owner"`
	UpdatedAt      time.Time  `json:"updatedAt"`
	Configurations []headView `json:"configurations"`
}

type projectView struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	SiteID    *string   `json:"siteId"`
	OwnerID   string    `json:"ownerId"`
	Owner     bool      `json:"owner"`
	BytesUsed int64     `json:"bytesUsed"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func viewProject(p store.Project, userID string) projectView {
	return projectView{
		ID: p.ID, Name: p.Name, SiteID: optional(p.SiteID), OwnerID: p.OwnerID, Owner: p.OwnerID == userID,
		BytesUsed: p.BytesUsed, CreatedAt: p.CreatedAt, UpdatedAt: p.UpdatedAt,
	}
}

func (s *Server) listProjects(w http.ResponseWriter, r *http.Request, rq *request) {
	p, ok := page(w, r)
	if !ok {
		return
	}
	items, err := s.store.ListProjectsForUser(r.Context(), rq.actor.User.ID, p)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[projectSummaryView]{Items: make([]projectSummaryView, 0, len(items))}
	for _, it := range items {
		// A token sees only its sites' projects; the page may then hold fewer, and its cursor still moves on.
		if !rq.actor.Reaches(it.SiteID) {
			continue
		}
		heads := make([]headView, len(it.Configurations))
		for j, c := range it.Configurations {
			heads[j] = headView{Name: c.Name, RevisionID: c.RevisionID, UpdatedAt: c.UpdatedAt}
		}
		out.Items = append(out.Items, projectSummaryView{ID: it.ID, Name: it.Name, SiteID: optional(it.SiteID),
			Owner: it.OwnerID == rq.actor.User.ID, UpdatedAt: it.UpdatedAt, Configurations: heads})
	}
	out.NextCursor = pagination.Next(p, len(items), func() pagination.Cursor {
		last := items[len(items)-1]
		return pagination.Cursor{CreatedAt: last.CreatedAt, ID: last.ID}
	})
	writeJSON(w, http.StatusOK, out)
}

type createProjectBody struct {
	Name     string          `json:"name"`
	SiteID   string          `json:"siteId,omitempty"`
	Document json.RawMessage `json:"document"`
}

type createdProjectView struct {
	Project       projectView  `json:"project"`
	Configuration string       `json:"configuration"`
	Revision      revisionView `json:"revision"`
}

// createProject makes a project with its first revision and its main
// configuration. With an Idempotency-Key, a retry returns the first answer.
func (s *Server) createProject(w http.ResponseWriter, r *http.Request, rq *request) {
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	var body createProjectBody
	if !s.readEnvelope(w, r, &body, func() json.RawMessage { return body.Document }) {
		return
	}
	if !validText(body.Name, maxProjectName) {
		writeError(w, http.StatusBadRequest, "bad-request", "A project's name is 1 to 100 characters.")
		return
	}
	ctx := r.Context()
	user := rq.actor.User
	if key != "" && s.replayCreation(w, r, rq, key, body.Document) {
		return
	}
	doc, ok := s.checkDocument(w, r, body.Document)
	if !ok {
		return
	}
	p := store.Project{ID: store.NewID(store.PrefixProject), OwnerID: user.ID, SiteID: body.SiteID, Name: body.Name,
		CreatedAt: rq.now, UpdatedAt: rq.now}
	cfg := store.Configuration{ID: store.NewID(store.PrefixConfiguration), ProjectID: p.ID, Name: store.MainConfiguration,
		UpdatedBy: user.ID, UpdatedAt: rq.now}
	rev := store.Revision{ID: store.NewID(store.PrefixRevision), ProjectID: p.ID, ConfigurationID: cfg.ID, BlobSHA256: doc.sha,
		Size: int64(len(doc.raw)), SchemaVersion: doc.schema, AuthorID: user.ID, Kind: store.KindImport, IdempotencyKey: key,
		CreatedAt: rq.now}
	cfg.RevisionID = rev.ID
	err := s.writeTx(r, rq, func(q store.Queries) error {
		if body.SiteID != "" {
			if err := authz.SiteForProject(ctx, q, rq.actor, body.SiteID); err != nil {
				return err
			}
		}
		if err := quota.NewProject(ctx, q, s.cfg.Limits, user.ID); err != nil {
			return err
		}
		if err := quota.Storage(ctx, q, user, rev.Size); err != nil {
			return err
		}
		if err := q.CreateProject(ctx, p); err != nil {
			return err
		}
		if _, err := q.PutBlob(ctx, store.Blob{ProjectID: p.ID, SHA256: doc.sha, Bytes: doc.raw, Size: rev.Size}); err != nil {
			return err
		}
		if err := q.CreateRevision(ctx, rev); err != nil {
			return err
		}
		if err := q.CreateConfiguration(ctx, cfg); err != nil {
			return err
		}
		return q.AddProjectBytes(ctx, p.ID, rev.Size)
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.metrics.revisions.Inc()
	p.BytesUsed = rev.Size
	writeProjectCreated(w, p, rev, user.ID)
}

func writeProjectCreated(w http.ResponseWriter, p store.Project, rev store.Revision, userID string) {
	w.Header().Set("ETag", etag(rev.ID))
	writeJSON(w, http.StatusCreated, createdProjectView{Project: viewProject(p, userID), Configuration: store.MainConfiguration, Revision: viewRevision(rev)})
}

// replayCreation answers a retried creation with the project it made. It
// reports whether it answered.
func (s *Server) replayCreation(w http.ResponseWriter, r *http.Request, rq *request, key string, raw []byte) bool {
	ctx := r.Context()
	rev, err := s.store.GetCreationByIdempotencyKey(ctx, rq.actor.User.ID, key)
	if errors.Is(err, store.ErrNotFound) {
		return false
	}
	if err != nil {
		s.fail(w, r, err)
		return true
	}
	if !bytes.Equal(rev.BlobSHA256, sha256Sum(raw)) {
		writeError(w, http.StatusConflict, "idempotency-key-reused", "That Idempotency-Key was used for another request.")
		return true
	}
	p, err := s.store.GetProject(ctx, rev.ProjectID)
	if err != nil {
		s.fail(w, r, err)
		return true
	}
	writeProjectCreated(w, p, rev, rq.actor.User.ID)
	return true
}

func (s *Server) getProject(w http.ResponseWriter, _ *http.Request, rq *request) {
	writeJSON(w, http.StatusOK, viewProject(rq.res.Project, rq.actor.User.ID))
}

// patchProject renames a project (any role) or moves it in or out of a site
// (its owner only, and only into a site they are a member of).
func (s *Server) patchProject(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Name   *string         `json:"name"`
		SiteID json.RawMessage `json:"siteId"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Name != nil && !validText(*body.Name, maxProjectName) {
		writeError(w, http.StatusBadRequest, "bad-request", "A project's name is 1 to 100 characters.")
		return
	}
	move, siteID := body.SiteID != nil, ""
	if move {
		var id *string
		if err := json.Unmarshal(body.SiteID, &id); err != nil {
			writeError(w, http.StatusBadRequest, "bad-request", "siteId is a site's ID or null.")
			return
		}
		if id != nil {
			siteID = *id
		}
	}
	ctx := r.Context()
	id := rq.res.Project.ID
	var p store.Project
	// Only the fields sent are written, so a concurrent push or rename does
	// not put back a site the owner just took the project out of.
	err := s.writeTxLocking(r, rq, []string{siteID}, func(q store.Queries) error {
		if move && !rq.res.ProjectOwner {
			return authz.ErrForbidden
		}
		if move && siteID != "" {
			if err := authz.SiteForProject(ctx, q, rq.actor, siteID); err != nil {
				return err
			}
		}
		if body.Name != nil {
			if err := q.RenameProject(ctx, id, *body.Name, rq.now); err != nil {
				return err
			}
		}
		if move {
			if err := q.MoveProject(ctx, id, siteID, rq.now); err != nil {
				return err
			}
		}
		var err error
		p, err = q.GetProject(ctx, id)
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, viewProject(p, rq.actor.User.ID))
}

// deleteProject moves a project to the trash (soft delete); its owner only.
func (s *Server) deleteProject(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	err := s.writeTx(r, rq, func(q store.Queries) error { return q.DeleteProject(ctx, rq.res.Project.ID, rq.now) })
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.audit(ctx, rq, "project-delete", rq.actor.User.ID, rq.res.Project.ID)
	w.WriteHeader(http.StatusNoContent)
}
