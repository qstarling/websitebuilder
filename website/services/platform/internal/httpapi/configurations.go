package httpapi

import (
	"errors"
	"net/http"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

type configurationView struct {
	Name       string    `json:"name"`
	RevisionID string    `json:"revisionId"`
	UpdatedBy  string    `json:"updatedBy"`
	UpdatedAt  time.Time `json:"updatedAt"`
}

func viewConfiguration(c store.Configuration) configurationView {
	return configurationView{Name: c.Name, RevisionID: c.RevisionID, UpdatedBy: c.UpdatedBy, UpdatedAt: c.UpdatedAt}
}

const configurationNameRule = "A configuration's name is 1 to 40 lowercase letters, digits and hyphens, starting with a letter or digit."

func (s *Server) listConfigurations(w http.ResponseWriter, r *http.Request, rq *request) {
	cfgs, err := s.store.ListConfigurations(r.Context(), rq.res.Project.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[configurationView]{Items: make([]configurationView, len(cfgs))}
	for i, c := range cfgs {
		out.Items[i] = viewConfiguration(c)
	}
	writeJSON(w, http.StatusOK, out)
}

// createConfiguration starts a configuration at an existing revision of the project.
func (s *Server) createConfiguration(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Name         string `json:"name"`
		FromRevision string `json:"fromRevision"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !configurationNamePattern.MatchString(body.Name) {
		writeError(w, http.StatusBadRequest, "bad-request", configurationNameRule)
		return
	}
	ctx := r.Context()
	p := rq.res.Project
	c := store.Configuration{ID: store.NewID(store.PrefixConfiguration), ProjectID: p.ID, Name: body.Name,
		RevisionID: body.FromRevision, UpdatedBy: rq.actor.User.ID, UpdatedAt: rq.now}
	err := s.store.Tx(ctx, func(q store.Queries) error {
		if _, err := q.GetRevision(ctx, p.ID, body.FromRevision); errors.Is(err, store.ErrNotFound) {
			return answer(http.StatusNotFound, "not-found", "The project has no revision "+body.FromRevision+".")
		} else if err != nil {
			return err
		}
		if err := quota.NewConfiguration(ctx, q, s.cfg.Limits, p.ID); err != nil {
			return err
		}
		if err := q.CreateConfiguration(ctx, c); errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "name-taken", "The project has a configuration with that name.")
		} else if err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, viewConfiguration(c))
}

// configuration loads the {name} configuration of the request's project.
func (s *Server) configuration(w http.ResponseWriter, r *http.Request, rq *request) (store.Configuration, bool) {
	name := r.PathValue("name")
	if !configurationNamePattern.MatchString(name) {
		s.fail(w, r, store.ErrNotFound)
		return store.Configuration{}, false
	}
	c, err := s.store.GetConfiguration(r.Context(), rq.res.Project.ID, name)
	if err != nil {
		s.fail(w, r, err)
		return store.Configuration{}, false
	}
	return c, true
}

func (s *Server) renameConfiguration(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !configurationNamePattern.MatchString(body.Name) {
		writeError(w, http.StatusBadRequest, "bad-request", configurationNameRule)
		return
	}
	c, ok := s.configuration(w, r, rq)
	if !ok {
		return
	}
	if c.Name == store.MainConfiguration {
		writeError(w, http.StatusConflict, "cannot-rename-main", "Every project keeps a configuration named main.")
		return
	}
	err := s.store.RenameConfiguration(r.Context(), c.ID, body.Name, rq.now)
	if errors.Is(err, store.ErrConflict) {
		writeError(w, http.StatusConflict, "name-taken", "The project has a configuration with that name.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	c.Name, c.UpdatedAt = body.Name, rq.now
	writeJSON(w, http.StatusOK, viewConfiguration(c))
}

// deleteConfiguration removes a configuration; its revisions stay in the project's history.
func (s *Server) deleteConfiguration(w http.ResponseWriter, r *http.Request, rq *request) {
	c, ok := s.configuration(w, r, rq)
	if !ok {
		return
	}
	if c.Name == store.MainConfiguration {
		writeError(w, http.StatusConflict, "cannot-delete-main", "Every project keeps a configuration named main.")
		return
	}
	if err := s.store.DeleteConfiguration(r.Context(), c.ID); err != nil {
		s.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) getConfigurationDocument(w http.ResponseWriter, r *http.Request, rq *request) {
	c, ok := s.configuration(w, r, rq)
	if !ok {
		return
	}
	rev, err := s.store.GetRevision(r.Context(), c.ProjectID, c.RevisionID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.serveDocument(w, r, rev)
}
