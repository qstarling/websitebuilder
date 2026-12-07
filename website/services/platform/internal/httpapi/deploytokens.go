package httpapi

import (
	"net/http"
	"slices"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/authz"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

// Deploy and upload tokens are short-lived, signed (internal/tokens), and
// checked by pb-host and pb-assets with pb-api's public key alone, so those
// services never call pb-api. Each is issued for one user; a deploy token
// for one site, with the actions its access allows.

// Deploy token access levels and the actions each allows.
var deployAccess = map[string][]string{
	"read":       {tokens.ActRead},
	"deploy":     {tokens.ActRead, tokens.ActDeploy},
	"production": {tokens.ActRead, tokens.ActDeploy, tokens.ActPromote},
}

type issuedTokenView struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt"`
	HostURL   string    `json:"hostUrl,omitempty"`
	AssetsURL string    `json:"assetsUrl,omitempty"`
	Access    string    `json:"access,omitempty"`
}

// sign issues a token for the actor, or answers 503 when pb-api has no
// signing key or does not know where the service is.
func (s *Server) sign(w http.ResponseWriter, r *http.Request, rq *request, serviceURL string, c tokens.Claims) (string, time.Time, bool) {
	if s.cfg.Signer == nil || serviceURL == "" {
		writeError(w, http.StatusServiceUnavailable, "not-configured",
			"This server does not issue deploy or upload tokens: it needs a signing key and the service's address.")
		return "", time.Time{}, false
	}
	now := rq.now.Unix()
	exp := rq.now.Add(tokens.Lifetime)
	c.Iss, c.Sub, c.Iat, c.Nbf, c.Exp, c.Jti = tokens.Issuer, rq.actor.User.ID, now, now, exp.Unix(), tokens.NewJTI()
	token, err := s.cfg.Signer.Sign(c)
	if err != nil {
		s.fail(w, r, err)
		return "", time.Time{}, false
	}
	s.metrics.tokensIssued.Inc(c.Aud)
	return token, exp.Truncate(time.Second), true
}

// createDeployToken issues a token for pb-host, for the site in the path.
// Production (promote) needs the site's owner role, and from an API token
// also its promote scope.
func (s *Server) createDeployToken(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Access     string `json:"access"`
		Production bool   `json:"production"`
		ProjectID  string `json:"projectId"`
		RevisionID string `json:"revisionId"`
	}
	if !decode(w, r, &body) {
		return
	}
	access := body.Access
	if body.Production {
		if access != "" && access != "production" {
			writeError(w, http.StatusBadRequest, "bad-request", `"production": true asks for production access; leave "access" out.`)
			return
		}
		access = "production"
	}
	if access == "" {
		access = "deploy"
	}
	acts, ok := deployAccess[access]
	if !ok {
		writeError(w, http.StatusBadRequest, "bad-request", `Access is "read", "deploy" or "production".`)
		return
	}
	site := rq.res.Site
	if access == "production" &&
		(rq.res.SiteRole != store.RoleOwner || (rq.actor.Token != nil && !slices.Contains(rq.actor.Token.Scopes, authz.ScopePromote))) {
		writeError(w, http.StatusForbidden, "forbidden", "Only the site's owners can deploy to production or promote, and an API token needs the promote scope.")
		return
	}
	if body.RevisionID != "" && body.ProjectID == "" {
		writeError(w, http.StatusBadRequest, "bad-request", "A revisionId needs its projectId.")
		return
	}
	if body.ProjectID != "" {
		// The project must be one the actor reaches, in this site; the revision one of its own.
		res, err := authz.Check(r.Context(), s.store, authz.Policy{Auth: authz.Session, Resource: authz.Project, Token: authz.AnyToken},
			rq.actor, body.ProjectID, rq.now)
		if err == nil && res.Project.SiteID != site.ID {
			err = authz.ErrHidden
		}
		if err == nil && body.RevisionID != "" {
			_, err = s.store.GetRevision(r.Context(), res.Project.ID, body.RevisionID)
		}
		if err != nil {
			s.fail(w, r, err)
			return
		}
	}
	if !s.spend(w, ratelimit.DeployToken, rq.actor.User.ID) {
		return
	}
	token, exp, ok := s.sign(w, r, rq, s.cfg.HostURL, tokens.Claims{
		Aud: tokens.AudienceHost, Site: site.Name, Act: acts, Rev: body.RevisionID,
	})
	if !ok {
		return
	}
	s.audit(r.Context(), rq, "deploy-token-"+access, rq.actor.User.ID, site.ID)
	writeJSON(w, http.StatusCreated, issuedTokenView{Token: token, ExpiresAt: exp, HostURL: s.cfg.HostURL, Access: access})
}

// createUploadToken issues a token for pb-assets, carrying the user's quota.
func (s *Server) createUploadToken(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct{}
	if !decode(w, r, &body) {
		return
	}
	if !s.spend(w, ratelimit.UploadToken, rq.actor.User.ID) {
		return
	}
	quota := rq.actor.User.QuotaBytes
	if quota <= 0 {
		quota = s.cfg.Limits.QuotaBytes
	}
	token, exp, ok := s.sign(w, r, rq, s.cfg.AssetsURL, tokens.Claims{
		Aud: tokens.AudienceAssets, Act: []string{tokens.ActUpload}, QB: quota,
	})
	if !ok {
		return
	}
	s.audit(r.Context(), rq, "upload-token", rq.actor.User.ID, "")
	writeJSON(w, http.StatusCreated, issuedTokenView{Token: token, ExpiresAt: exp, AssetsURL: s.cfg.AssetsURL})
}

// deployKeys lists the public keys deploy and upload tokens are signed
// with, as pb-host and pb-assets take them: the active key first, then the
// published ones.
func (s *Server) deployKeys(w http.ResponseWriter, _ *http.Request, _ *request) {
	out := list[tokens.PublicKey]{Items: []tokens.PublicKey{}}
	if s.cfg.Signer != nil {
		out.Items = append(out.Items, s.cfg.Signer.PublicKey())
	}
	out.Items = append(out.Items, s.cfg.PublishKeys...)
	writeJSON(w, http.StatusOK, out)
}
