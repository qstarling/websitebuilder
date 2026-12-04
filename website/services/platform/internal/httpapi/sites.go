package httpapi

import (
	"errors"
	"net/http"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

type siteView struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"createdAt"`
}

type memberView struct {
	Username string `json:"username"`
	Role     string `json:"role"`
}

type siteDetailView struct {
	siteView
	Members []memberView `json:"members"`
}

func (s *Server) listSites(w http.ResponseWriter, r *http.Request, rq *request) {
	sites, err := s.store.ListSitesForUser(r.Context(), rq.actor.User.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[siteView]{Items: make([]siteView, len(sites))}
	for i, m := range sites {
		out.Items[i] = siteView{ID: m.ID, Name: m.Name, Role: m.Role, CreatedAt: m.CreatedAt}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) createSite(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !isSiteName(body.Name) {
		writeError(w, http.StatusBadRequest, "bad-request",
			"A site name is 1 to 49 lowercase letters, digits and single hyphens, starting and ending with a letter or digit.")
		return
	}
	ctx := r.Context()
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: body.Name, CreatedBy: rq.actor.User.ID, CreatedAt: rq.now}
	err := s.store.Tx(ctx, func(q store.Queries) error {
		if err := quota.NewSite(ctx, q, s.cfg.Limits, rq.actor.User.ID); err != nil {
			return err
		}
		if err := q.CreateSite(ctx, site); errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "name-taken", "A site with that name exists.")
		} else if err != nil {
			return err
		}
		return q.PutSiteMember(ctx, site.ID, rq.actor.User.ID, store.RoleOwner)
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, siteDetailView{
		siteView: siteView{ID: site.ID, Name: site.Name, Role: store.RoleOwner, CreatedAt: site.CreatedAt},
		Members:  []memberView{{Username: rq.actor.User.Username, Role: store.RoleOwner}},
	})
}

func (s *Server) getSite(w http.ResponseWriter, r *http.Request, rq *request) {
	members, err := s.store.ListSiteMembers(r.Context(), rq.res.Site.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := siteDetailView{
		siteView: siteView{ID: rq.res.Site.ID, Name: rq.res.Site.Name, Role: rq.res.SiteRole, CreatedAt: rq.res.Site.CreatedAt},
		Members:  make([]memberView, len(members)),
	}
	for i, m := range members {
		out.Members[i] = memberView{Username: m.Username, Role: m.Role}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) deleteSite(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	if err := s.store.DeleteSite(ctx, rq.res.Site.ID); err != nil {
		s.fail(w, r, err)
		return
	}
	s.audit(ctx, rq, "site-delete", rq.actor.User.ID, rq.res.Site.ID)
	w.WriteHeader(http.StatusNoContent)
}

// putMember adds a member or changes their role. A site always keeps an
// owner: demoting the last one is refused.
func (s *Server) putMember(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Role string `json:"role"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Role != store.RoleOwner && body.Role != store.RoleEditor {
		writeError(w, http.StatusBadRequest, "bad-request", "A role is owner or editor.")
		return
	}
	ctx := r.Context()
	site := rq.res.Site
	err := s.store.Tx(ctx, func(q store.Queries) error {
		// Two owners demoting or removing each other at once must not both
		// count two owners and leave none.
		if err := q.LockKey(ctx, store.LockSite(site.ID)); err != nil {
			return err
		}
		u, err := q.GetUserByUsername(ctx, r.PathValue("username"))
		if errors.Is(err, store.ErrNotFound) {
			return answer(http.StatusNotFound, "not-found", "There is no user with that name.")
		} else if err != nil {
			return err
		}
		if body.Role == store.RoleEditor {
			if err := s.keepAnOwner(r, q, site.ID, u.ID); err != nil {
				return err
			}
		}
		return q.PutSiteMember(ctx, site.ID, u.ID, body.Role)
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.audit(ctx, rq, "site-member-put", rq.actor.User.ID, site.ID)
	writeJSON(w, http.StatusOK, memberView{Username: r.PathValue("username"), Role: body.Role})
}

// keepAnOwner refuses a change that would leave the site without an owner.
func (s *Server) keepAnOwner(r *http.Request, q store.Queries, siteID, userID string) error {
	role, err := q.GetSiteRole(r.Context(), siteID, userID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && role != store.RoleOwner) {
		return nil
	}
	if err != nil {
		return err
	}
	owners, err := q.CountSiteOwners(r.Context(), siteID)
	if err != nil {
		return err
	}
	if owners <= 1 {
		return answer(http.StatusConflict, "last-owner", "A site needs an owner; make someone else owner first.")
	}
	return nil
}

func (s *Server) deleteMember(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	site := rq.res.Site
	err := s.store.Tx(ctx, func(q store.Queries) error {
		// Two owners demoting or removing each other at once must not both
		// count two owners and leave none.
		if err := q.LockKey(ctx, store.LockSite(site.ID)); err != nil {
			return err
		}
		u, err := q.GetUserByUsername(ctx, r.PathValue("username"))
		if err != nil {
			return err
		}
		if err := s.keepAnOwner(r, q, site.ID, u.ID); err != nil {
			return err
		}
		return q.DeleteSiteMember(ctx, site.ID, u.ID)
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.audit(ctx, rq, "site-member-delete", rq.actor.User.ID, site.ID)
	w.WriteHeader(http.StatusNoContent)
}
