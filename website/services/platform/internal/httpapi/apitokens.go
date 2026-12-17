package httpapi

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// API tokens: the CLI's and automation's credentials. A token acts for its
// user, but only on the routes its scopes open (each route's Policy.Token)
// and only in its sites.
const (
	defaultTokenDays = 90
	maxTokenDays     = 365
	maxTokenSites    = 50
)

type apiTokenView struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	Scopes     []string   `json:"scopes"`
	AllSites   bool       `json:"allSites"`
	Sites      []string   `json:"sites"`
	CreatedAt  time.Time  `json:"createdAt"`
	ExpiresAt  time.Time  `json:"expiresAt"`
	LastUsedAt *time.Time `json:"lastUsedAt"`
}

func viewAPIToken(t store.APIToken) apiTokenView {
	sites := make([]string, len(t.Sites))
	for i, s := range t.Sites {
		sites[i] = s.Name
	}
	scopes := t.Scopes
	if scopes == nil {
		scopes = []string{}
	}
	return apiTokenView{ID: t.ID, Name: t.Name, Scopes: scopes, AllSites: t.AllSites, Sites: sites, CreatedAt: t.CreatedAt,
		ExpiresAt: t.ExpiresAt, LastUsedAt: t.LastUsedAt}
}

// createdTokenView is a new token: the secret, shown this once, and its details.
type createdTokenView struct {
	Token    string       `json:"token"`
	APIToken apiTokenView `json:"apiToken"`
}

func (s *Server) listAPITokens(w http.ResponseWriter, r *http.Request, rq *request) {
	tokens, err := s.store.ListAPITokens(r.Context(), rq.actor.User.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[apiTokenView]{Items: make([]apiTokenView, len(tokens))}
	for i, t := range tokens {
		out.Items[i] = viewAPIToken(t)
	}
	writeJSON(w, http.StatusOK, out)
}

// grant is what a token may do: its scopes and sites, as a person chose them.
type grant struct {
	Scopes   []string `json:"scopes"`
	Sites    []string `json:"sites"`
	AllSites bool     `json:"allSites"`
}

// check validates a grant and resolves its site names to sites the user is
// a member of. It answers the request itself when the grant is refused.
func (s *Server) checkGrant(ctx context.Context, w http.ResponseWriter, r *http.Request, user string, g grant) ([]store.SiteRef, bool) {
	if len(g.Scopes) == 0 || len(g.Scopes) > len(authz.Scopes) {
		writeError(w, http.StatusBadRequest, "bad-request", "Choose at least one scope: "+strings.Join(authz.Scopes, ", ")+".")
		return nil, false
	}
	for i, scope := range g.Scopes {
		if !slices.Contains(authz.Scopes, scope) || slices.Contains(g.Scopes[:i], scope) {
			writeError(w, http.StatusBadRequest, "bad-request", "Scopes are "+strings.Join(authz.Scopes, ", ")+", each at most once.")
			return nil, false
		}
	}
	switch {
	case g.AllSites && len(g.Sites) > 0:
		writeError(w, http.StatusBadRequest, "bad-request", "Choose sites, or all sites, not both.")
		return nil, false
	case g.AllSites:
		return nil, true
	case len(g.Sites) == 0:
		writeError(w, http.StatusUnprocessableEntity, "sites-required", "Choose the sites the token may use, or all sites.")
		return nil, false
	case len(g.Sites) > maxTokenSites:
		writeError(w, http.StatusBadRequest, "bad-request", "A token can name at most "+strconv.Itoa(maxTokenSites)+" sites.")
		return nil, false
	}
	member, err := s.store.ListSitesForUser(ctx, user)
	if err != nil {
		s.fail(w, r, err)
		return nil, false
	}
	refs := make([]store.SiteRef, 0, len(g.Sites))
	for _, name := range g.Sites {
		i := slices.IndexFunc(member, func(m store.SiteMembership) bool { return m.Name == name })
		if i < 0 {
			writeError(w, http.StatusUnprocessableEntity, "unknown-site", "You are not a member of a site called "+strconv.Quote(name)+".")
			return nil, false
		}
		if !slices.ContainsFunc(refs, func(ref store.SiteRef) bool { return ref.Name == name }) {
			refs = append(refs, store.SiteRef{ID: member[i].ID, Name: name})
		}
	}
	return refs, true
}

func (s *Server) tokenQuota() error {
	return answer(http.StatusForbidden, "quota-exceeded",
		"An account can have at most "+strconv.Itoa(s.cfg.Limits.MaxAPITokens)+" API tokens; revoke one first.")
}

// mintAPIToken stores a new token for user in q (part of the caller's
// transaction, which must hold the user's lock), within the token quota.
func (s *Server) mintAPIToken(ctx context.Context, q store.Queries, user, name string, g grant, sites []store.SiteRef,
	now time.Time, days int) (string, store.APIToken, error) {
	n, err := q.CountAPITokens(ctx, user, now)
	if err != nil {
		return "", store.APIToken{}, err
	}
	if n >= int64(s.cfg.Limits.MaxAPITokens) {
		return "", store.APIToken{}, s.tokenQuota()
	}
	secret, id, hash := auth.NewAPIToken()
	// IDs have 40 random bits, so a clash is rare; look first, since a failed
	// insert would end a PostgreSQL transaction.
	for range 4 {
		if _, err := q.GetAPIToken(ctx, id); errors.Is(err, store.ErrNotFound) {
			break
		} else if err != nil {
			return "", store.APIToken{}, err
		}
		secret, id, hash = auth.NewAPIToken()
	}
	t := store.APIToken{ID: id, UserID: user, Name: name, SecretHash: hash, Scopes: g.Scopes, AllSites: g.AllSites,
		Sites: sites, CreatedAt: now, ExpiresAt: now.Add(time.Duration(days) * 24 * time.Hour)}
	return secret, t, q.CreateAPIToken(ctx, t)
}

func (s *Server) createAPIToken(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Name string `json:"name"`
		grant
		ExpiresInDays int `json:"expiresInDays"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !validText(body.Name, 64) {
		writeError(w, http.StatusBadRequest, "bad-request", "A token's name is 1 to 64 characters.")
		return
	}
	days := body.ExpiresInDays
	if days == 0 {
		days = defaultTokenDays
	}
	if days < 1 || days > maxTokenDays {
		writeError(w, http.StatusBadRequest, "bad-request", "A token lasts 1 to "+strconv.Itoa(maxTokenDays)+" days.")
		return
	}
	ctx := r.Context()
	user := rq.actor.User.ID
	sites, ok := s.checkGrant(ctx, w, r, user, body.grant)
	if !ok {
		return
	}
	var secret string
	var tok store.APIToken
	var event store.AuditEvent
	err := s.store.Tx(ctx, func(q store.Queries) error {
		if err := q.LockKey(ctx, store.LockUser(user)); err != nil {
			return err
		}
		var err error
		if secret, tok, err = s.mintAPIToken(ctx, q, user, body.Name, body.grant, sites, rq.now, days); err != nil {
			return err
		}
		event, err = s.record(ctx, q, rq, "api-token-create", user, tok.ID)
		return err
	})
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.logAudit(ctx, event)
	writeJSON(w, http.StatusCreated, createdTokenView{Token: secret, APIToken: viewAPIToken(tok)})
}

func (s *Server) deleteAPIToken(w http.ResponseWriter, r *http.Request, rq *request) {
	s.revokeAPIToken(w, r, rq, r.PathValue("token"))
}

// deleteCurrentAPIToken revokes the token the request carries: `pb logout`.
func (s *Server) deleteCurrentAPIToken(w http.ResponseWriter, r *http.Request, rq *request) {
	s.revokeAPIToken(w, r, rq, rq.actor.Token.ID)
}

func (s *Server) revokeAPIToken(w http.ResponseWriter, r *http.Request, rq *request, id string) {
	ctx := r.Context()
	if err := s.store.DeleteAPIToken(ctx, rq.actor.User.ID, id); err != nil {
		s.fail(w, r, err)
		return
	}
	s.audit(ctx, rq, "api-token-revoke", rq.actor.User.ID, id)
	w.WriteHeader(http.StatusNoContent)
}

// tokenSessionView is GET /session for an API token: who it acts for (pb whoami).
type tokenSessionView struct {
	User  userView     `json:"user"`
	Token apiTokenView `json:"token"`
}
