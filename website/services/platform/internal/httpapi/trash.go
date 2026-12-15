package httpapi

import (
	"errors"
	"net/http"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/pagination"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// deletedProjectView is a project in its owner's trash.
type deletedProjectView struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	SiteID    *string   `json:"siteId"`
	DeletedAt time.Time `json:"deletedAt"`
	// PurgeAt is when retention removes it for good, or null when it never will.
	PurgeAt   *time.Time `json:"purgeAt"`
	BytesUsed int64      `json:"bytesUsed"`
}

func (s *Server) listDeletedProjects(w http.ResponseWriter, r *http.Request, rq *request) {
	p, ok := page(w, r)
	if !ok {
		return
	}
	items, err := s.store.ListDeletedProjects(r.Context(), rq.actor.User.ID, p)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[deletedProjectView]{Items: make([]deletedProjectView, len(items))}
	for i, it := range items {
		out.Items[i] = deletedProjectView{ID: it.ID, Name: it.Name, SiteID: optional(it.SiteID), DeletedAt: *it.DeletedAt,
			PurgeAt: s.cfg.Retention.PurgeAt(*it.DeletedAt), BytesUsed: it.BytesUsed}
	}
	out.NextCursor = pagination.Next(p, len(items), func() pagination.Cursor {
		last := items[len(items)-1]
		return pagination.Cursor{CreatedAt: *last.DeletedAt, ID: last.ID}
	})
	writeJSON(w, http.StatusOK, out)
}

// restoreProject takes a project out of its owner's trash. It counts toward
// the project limit again; its storage never stopped counting.
func (s *Server) restoreProject(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	id := rq.res.Project.ID
	var p store.Project
	err := s.writeTx(r, rq, func(q store.Queries) error {
		siteID := rq.res.Project.SiteID
		if siteID != "" {
			// Put back in a site its owner has since left, it would be shown
			// to that site again without their say: it comes back as their own.
			if err := authz.SiteForProject(ctx, q, rq.actor, siteID); errors.Is(err, authz.ErrHidden) {
				siteID = ""
			} else if err != nil {
				return err
			}
		}
		if err := quota.NewProject(ctx, q, s.cfg.Limits, rq.actor.User.ID); err != nil {
			return err
		}
		if err := q.RestoreProject(ctx, id, siteID, rq.now); err != nil {
			return err
		}
		var err error
		p, err = q.GetProject(ctx, id)
		return err
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.audit(ctx, rq, "project-restore", rq.actor.User.ID, id)
	writeJSON(w, http.StatusOK, viewProject(p, rq.actor.User.ID))
}
