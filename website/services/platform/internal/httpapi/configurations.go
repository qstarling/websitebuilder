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
	err := s.writeTx(r, rq, func(q store.Queries) error {
		if rev, err := q.GetRevision(ctx, p.ID, body.FromRevision); errors.Is(err, store.ErrNotFound) {
			return answer(http.StatusNotFound, "not-found", "The project has no revision "+body.FromRevision+".")
		} else if err != nil {
			return err
		} else if rev.Pruned {
			return errPruned
		}
		if err := quota.NewConfiguration(ctx, q, s.cfg.Limits, p.ID); err != nil {
			return err
		}
		err := q.CreateConfiguration(ctx, c)
		if errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "name-taken", "The project has a configuration with that name.")
		}
		return err
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, viewConfiguration(c))
}

// configuration loads the {name} configuration of the request's project.
func (s *Server) configuration(w http.ResponseWriter, r *http.Request, rq *request) (store.Configuration, bool) {
	c, err := s.configurationIn(r, s.store, rq)
	if err != nil {
		s.fail(w, r, err)
		return store.Configuration{}, false
	}
	return c, true
}

// configurationIn loads the {name} configuration of the request's project through q.
func (s *Server) configurationIn(r *http.Request, q store.Queries, rq *request) (store.Configuration, error) {
	name := r.PathValue("name")
	if !configurationNamePattern.MatchString(name) {
		return store.Configuration{}, store.ErrNotFound
	}
	return q.GetConfiguration(r.Context(), rq.res.Project.ID, name)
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
	var c store.Configuration
	err := s.writeTx(r, rq, func(q store.Queries) error {
		var err error
		if c, err = s.configurationIn(r, q, rq); err != nil {
			return err
		}
		if c.Name == store.MainConfiguration {
			return answer(http.StatusConflict, "cannot-rename-main", "Every project keeps a configuration named main.")
		}
		err = q.RenameConfiguration(r.Context(), c.ID, body.Name, rq.now)
		if errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "name-taken", "The project has a configuration with that name.")
		}
		return err
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	c.Name, c.UpdatedAt = body.Name, rq.now
	writeJSON(w, http.StatusOK, viewConfiguration(c))
}

// deleteConfiguration removes a configuration; its revisions stay in the project's history.
func (s *Server) deleteConfiguration(w http.ResponseWriter, r *http.Request, rq *request) {
	err := s.writeTx(r, rq, func(q store.Queries) error {
		c, err := s.configurationIn(r, q, rq)
		if err != nil {
			return err
		}
		if c.Name == store.MainConfiguration {
			return answer(http.StatusConflict, "cannot-delete-main", "Every project keeps a configuration named main.")
		}
		return q.DeleteConfiguration(r.Context(), c.ID)
	})
	if err != nil {
		s.failTx(w, r, err)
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
