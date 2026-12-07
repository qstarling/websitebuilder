package httpapi

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// `pb login` is a device flow (RFC 8628, in JSON): the CLI asks for a login
// and shows its user code and an address of the editor; the person checks
// the code there, chooses the token's sites and scopes, and approves; the
// CLI, polling, then gets a new API token. The token is made by that poll,
// so the database never holds its secret.
const (
	cliLoginTTL    = 10 * time.Minute
	cliPollSeconds = 5
	cliTokenDays   = defaultTokenDays
)

type cliLoginView struct {
	DeviceCode      string `json:"deviceCode"`
	UserCode        string `json:"userCode"`
	VerificationURL string `json:"verificationUrl"`
	Interval        int    `json:"interval"`
	ExpiresIn       int    `json:"expiresIn"`
}

func (s *Server) startCLILogin(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !validText(body.Name, 64) {
		writeError(w, http.StatusBadRequest, "bad-request", "Name the login (the token's name) in 1 to 64 characters.")
		return
	}
	ctx := r.Context()
	device := auth.NewToken()
	login := store.CLILogin{
		DeviceCodeHash: auth.HashDeviceCode(device), Name: body.Name, IPPrefix: ipPrefix(rq.ip),
		CreatedAt: rq.now, ExpiresAt: rq.now.Add(cliLoginTTL),
	}
	var err error
	for range 4 {
		login.UserCode = auth.NewUserCode()
		if err = s.store.CreateCLILogin(ctx, login); !errors.Is(err, store.ErrConflict) {
			break
		}
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	code := auth.FormatUserCode(login.UserCode)
	writeJSON(w, http.StatusOK, cliLoginView{
		DeviceCode: device, UserCode: code, VerificationURL: s.cfg.PublicURL + "/?cli-login=" + url.QueryEscape(code),
		Interval: cliPollSeconds, ExpiresIn: int(cliLoginTTL.Seconds()),
	})
}

// cliTokenView is the answer to a poll once the login is approved.
type cliTokenView struct {
	Token    string       `json:"token"`
	User     userView     `json:"user"`
	APIToken apiTokenView `json:"apiToken"`
}

func (s *Server) pollCLILogin(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		DeviceCode string `json:"deviceCode"`
	}
	if !decode(w, r, &body) {
		return
	}
	ctx := r.Context()
	hash := auth.HashDeviceCode(body.DeviceCode)
	login, err := s.store.GetCLILogin(ctx, hash)
	if errors.Is(err, store.ErrNotFound) || (err == nil && !rq.now.Before(login.ExpiresAt)) {
		writeError(w, http.StatusGone, "expired-token", "This login has expired or was used; run pb login again.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	// Each device code may poll once per interval, whatever address it comes from. Recording the poll is the check,
	// in one statement, so polls racing each other cannot all pass.
	err = s.store.SetCLILoginPolled(ctx, hash, rq.now, rq.now.Add(-cliPollSeconds*time.Second))
	if errors.Is(err, store.ErrNotFound) {
		w.Header().Set("Retry-After", strconv.Itoa(cliPollSeconds))
		writeError(w, http.StatusTooManyRequests, "slow-down", "Poll at most every "+strconv.Itoa(cliPollSeconds)+" seconds.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	switch {
	case login.Denied:
		_ = s.store.DeleteCLILogin(ctx, hash)
		writeError(w, http.StatusForbidden, "access-denied", "The login was denied in the editor.")
		return
	case login.ApprovedBy == "":
		writeError(w, http.StatusPreconditionRequired, "authorization-pending", "Waiting for the login to be approved in the editor.")
		return
	}
	var secret string
	var tok store.APIToken
	var user store.User
	var event store.AuditEvent
	err = s.store.Tx(ctx, func(q store.Queries) error {
		// Taking the login makes it single-use: a second poll finds nothing.
		if err := q.DeleteCLILogin(ctx, hash); err != nil {
			return err
		}
		if err := q.LockKey(ctx, store.LockUser(login.ApprovedBy)); err != nil {
			return err
		}
		var err error
		if user, err = q.GetUser(ctx, login.ApprovedBy); err != nil {
			return err
		}
		if user.DisabledAt != nil {
			return answer(http.StatusForbidden, "access-denied", "The account that approved this login is disabled.")
		}
		// The sites are checked again: a membership may have ended since the approval.
		var sites []store.SiteRef
		for _, id := range login.SiteIDs {
			if _, err := q.GetSiteRole(ctx, id, user.ID); err == nil {
				sites = append(sites, store.SiteRef{ID: id})
			} else if !errors.Is(err, store.ErrNotFound) {
				return err
			}
		}
		if !login.AllSites && len(sites) == 0 {
			return answer(http.StatusForbidden, "access-denied", "None of the approved sites can be used any more.")
		}
		g := grant{Scopes: login.Scopes, AllSites: login.AllSites}
		if secret, tok, err = s.mintAPIToken(ctx, q, user.ID, login.Name, g, sites, rq.now, cliTokenDays); err != nil {
			return err
		}
		event, err = s.record(ctx, q, rq, "api-token-create", user.ID, tok.ID)
		return err
	})
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusGone, "expired-token", "This login has expired or was used; run pb login again.")
		return
	}
	if err != nil {
		var refused *httpError
		if errors.As(err, &refused) {
			// The login cannot succeed later either: end it, so the CLI stops polling.
			_ = s.store.DeleteCLILogin(ctx, hash)
		}
		s.failTx(w, r, err)
		return
	}
	s.logAudit(ctx, event)
	if tok, err = s.store.GetAPIToken(ctx, tok.ID); err != nil { // for its sites' names
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, cliTokenView{Token: secret, User: viewUser(user), APIToken: viewAPIToken(tok)})
}

// pendingLogin finds a login waiting for approval by its user code.
func (s *Server) pendingLogin(r *http.Request, rq *request, code string) (store.CLILogin, error) {
	normal := auth.NormalizeUserCode(code)
	if normal == "" {
		return store.CLILogin{}, store.ErrNotFound
	}
	login, err := s.store.GetCLILoginByUserCode(r.Context(), normal)
	if err != nil {
		return store.CLILogin{}, err
	}
	if !rq.now.Before(login.ExpiresAt) || login.Denied || login.ApprovedBy != "" {
		return store.CLILogin{}, store.ErrNotFound
	}
	return login, nil
}

// pendingLoginView is what the approval screen shows, so a person can tell
// their own `pb login` from one a phisher started.
type pendingLoginView struct {
	UserCode  string    `json:"userCode"`
	Name      string    `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	IPPrefix  string    `json:"ipPrefix"`
}

// spendCode spends a guess at a user code from the user's bucket (the route
// spent the address's): each lookup or answer costs one, found or not, so
// user codes cannot be guessed (RFC 8628, section 5.1).
func (s *Server) spendCode(w http.ResponseWriter, rq *request) bool {
	return s.spend(w, ratelimit.CLICode, "user:"+rq.actor.User.ID)
}

func (s *Server) getCLILogin(w http.ResponseWriter, r *http.Request, rq *request) {
	if !s.spendCode(w, rq) {
		return
	}
	login, err := s.pendingLogin(r, rq, r.PathValue("code"))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, pendingLoginView{UserCode: auth.FormatUserCode(login.UserCode), Name: login.Name,
		CreatedAt: login.CreatedAt, ExpiresAt: login.ExpiresAt, IPPrefix: login.IPPrefix})
}

// approveCLILogin approves (or, with deny, refuses) a pending login, choosing
// the scopes and sites of the token the CLI will get.
func (s *Server) approveCLILogin(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		UserCode string `json:"userCode"`
		Deny     bool   `json:"deny"`
		grant
	}
	if !decode(w, r, &body) || !s.spendCode(w, rq) {
		return
	}
	ctx := r.Context()
	login, err := s.pendingLogin(r, rq, body.UserCode)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	user := rq.actor.User.ID
	if body.Deny {
		if err := s.store.DenyCLILogin(ctx, login.UserCode, rq.now); err != nil {
			s.fail(w, r, err)
			return
		}
		s.audit(ctx, rq, "cli-login-deny", user, "")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	sites, ok := s.checkGrant(ctx, w, r, user, body.grant)
	if !ok {
		return
	}
	n, err := s.store.CountAPITokens(ctx, user, rq.now)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if n >= int64(s.cfg.Limits.MaxAPITokens) {
		s.failTx(w, r, s.tokenQuota())
		return
	}
	approved := store.CLILogin{UserCode: login.UserCode, ApprovedBy: user, Scopes: body.Scopes, AllSites: body.AllSites}
	for _, site := range sites {
		approved.SiteIDs = append(approved.SiteIDs, site.ID)
	}
	if err := s.store.ApproveCLILogin(ctx, approved, rq.now); err != nil {
		s.fail(w, r, err)
		return
	}
	s.audit(ctx, rq, "cli-login-approve", user, "")
	w.WriteHeader(http.StatusNoContent)
}
