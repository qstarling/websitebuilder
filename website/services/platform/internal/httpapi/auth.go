package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/ratelimit"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// HashInvite is what the database keeps of an invite code.
func HashInvite(code string) []byte {
	sum := sha256.Sum256([]byte("pb-api invite\x00" + strings.TrimSpace(code)))
	return sum[:]
}

// signedOutView is GET /session without a session: no user, and how the
// server takes new accounts, so the editor knows whether to offer sign-up
// and an invite field.
type signedOutView struct {
	User       *userView `json:"user"`
	SignupMode string    `json:"signupMode"`
}

// getSession answers 200 either way: browsers log a 401 as an error, and
// the editor asks this on every start to learn whether anyone is signed in.
func (s *Server) getSession(w http.ResponseWriter, r *http.Request, rq *request) {
	if rq.actor.Token != nil {
		writeJSON(w, http.StatusOK, tokenSessionView{User: viewUser(rq.actor.User), Token: viewAPIToken(*rq.actor.Token)})
		return
	}
	if rq.actor.SignedIn() {
		writeJSON(w, http.StatusOK, s.viewSession(rq.actor.User, rq.actor.Session))
		return
	}
	mode, err := s.signupMode(r.Context())
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, signedOutView{SignupMode: mode})
}

// signupMode is -signup as the editor should see it: open while there is no
// account yet, since the first one is always allowed. Anyone may ask, so the
// users are counted only until one is found, and never with -signup open.
func (s *Server) signupMode(ctx context.Context) (string, error) {
	if s.cfg.Signup == config.SignupOpen || s.hasUsers.Load() {
		return s.cfg.Signup, nil
	}
	n, err := s.store.CountUsers(ctx)
	if err != nil {
		return "", err
	}
	if n == 0 {
		return config.SignupOpen, nil
	}
	s.hasUsers.Store(true)
	return s.cfg.Signup, nil
}

func (s *Server) client(r *http.Request, rq *request) auth.ClientInfo {
	return auth.ClientInfo{UserAgent: r.UserAgent(), IPPrefix: ipPrefix(rq.ip)}
}

// ceremonySlot refuses a new pre-session ceremony while the client's address
// has too many open: each holds a row until it finishes or expires. Like the
// rate limits it counts an IPv6 client by its /64, which it can roam within.
func (s *Server) ceremonySlot(ctx context.Context, rq *request) error {
	n, err := s.store.CountOpenCeremonies(ctx, rateKey(rq.ip), rq.now)
	if err != nil {
		return err
	}
	if n >= int64(s.cfg.Limits.MaxOpenCeremonies) {
		return &httpError{status: http.StatusTooManyRequests, code: "rate-limited",
			message: "Too many sign-ins in progress; finish one or wait a few minutes.", retryAfter: int(auth.CeremonyTTL.Seconds())}
	}
	return nil
}

type registerBeginBody struct {
	Username    string `json:"username"`
	DisplayName string `json:"displayName"`
	Invite      string `json:"invite,omitempty"`
}

func (s *Server) registerBegin(w http.ResponseWriter, r *http.Request, rq *request) {
	var body registerBeginBody
	if !decode(w, r, &body) {
		return
	}
	if !usernamePattern.MatchString(body.Username) || !validText(body.DisplayName, 64) {
		writeError(w, http.StatusBadRequest, "bad-request",
			"A username is 2 to 39 lowercase letters, digits and hyphens, starting with a letter or digit; a display name is 1 to 64 characters.")
		return
	}
	ctx := r.Context()
	if err := s.ceremonySlot(ctx, rq); err != nil {
		s.failTx(w, r, err)
		return
	}
	var inviteHash []byte
	if body.Invite != "" {
		inviteHash = HashInvite(body.Invite)
	}
	if err := s.checkSignup(ctx, s.store, rq, inviteHash); err != nil {
		s.failTx(w, r, err)
		return
	}
	if _, err := s.store.GetUserByUsername(ctx, body.Username); err == nil {
		writeError(w, http.StatusConflict, "username-taken", "That username is taken.")
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		s.fail(w, r, err)
		return
	}
	pending := &auth.PendingUser{
		ID: store.NewID(store.PrefixUser), Username: body.Username, DisplayName: body.DisplayName,
		Handle: auth.NewHandle(), InviteHash: inviteHash,
	}
	c, err := s.cfg.Passkeys.BeginRegistration(ctx, s.store, store.User{}, nil, pending, rateKey(rq.ip))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

// checkSignup applies -signup. The first account is always allowed (it
// becomes the admin); after that, open lets anyone in, invite needs an
// unused, unexpired invite, and closed lets no one.
func (s *Server) checkSignup(ctx context.Context, q store.Queries, rq *request, inviteHash []byte) error {
	n, err := q.CountUsers(ctx)
	if err != nil || n == 0 {
		return err
	}
	switch s.cfg.Signup {
	case config.SignupOpen:
		return nil
	case config.SignupInvite:
		if inviteHash != nil {
			inv, err := q.GetInvite(ctx, inviteHash)
			if err == nil && inv.UsedAt == nil && rq.now.Before(inv.ExpiresAt) {
				return nil
			}
			if err != nil && !errors.Is(err, store.ErrNotFound) {
				return err
			}
		}
		return answer(http.StatusForbidden, "invite-invalid", "This server needs a valid invite to sign up.")
	}
	return answer(http.StatusForbidden, "signup-closed", "This server is not taking new accounts.")
}

type finishBody struct {
	CeremonyID string          `json:"ceremonyId"`
	Credential json.RawMessage `json:"credential"`
	// Name names a new passkey (registration and adding one).
	Name string `json:"name,omitempty"`
}

// passkeyName is the name a new passkey gets.
func passkeyName(name string) (string, bool) {
	if name == "" {
		return "Passkey", true
	}
	return name, validText(name, 64)
}

type registeredView struct {
	sessionView
	RecoveryCodes []string `json:"recoveryCodes"`
}

func (s *Server) registerFinish(w http.ResponseWriter, r *http.Request, rq *request) {
	var body finishBody
	if !decode(w, r, &body) {
		return
	}
	name, ok := passkeyName(body.Name)
	if !ok {
		writeError(w, http.StatusBadRequest, "bad-request", "A passkey's name is 1 to 64 characters.")
		return
	}
	ctx := r.Context()
	// The ceremony is used up whatever happens next, so its challenge cannot be tried twice.
	cred, pending, err := s.cfg.Passkeys.FinishRegistration(ctx, s.store, body.CeremonyID, body.Credential, nil)
	if err != nil {
		s.authEvent("register", err)
		s.failCeremony(w, r, err, http.StatusBadRequest)
		return
	}
	cred.Name = name
	var out registeredView
	var opened newSession
	err = s.store.Tx(ctx, func(q store.Queries) error {
		// Without the lock, two finishes on an empty server would both count no
		// users, both become admin and both skip the signup check.
		if err := q.LockKey(ctx, store.LockSignup); err != nil {
			return err
		}
		n, err := q.CountUsers(ctx)
		if err != nil {
			return err
		}
		if n > 0 {
			if err := s.checkSignup(ctx, q, rq, pending.InviteHash); err != nil {
				return err
			}
		}
		u := store.User{
			ID: pending.ID, Username: pending.Username, DisplayName: pending.DisplayName, WebAuthnHandle: pending.Handle,
			IsAdmin: n == 0, QuotaBytes: s.cfg.Limits.QuotaBytes, CreatedAt: rq.now,
		}
		if err := q.CreateUser(ctx, u); errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "username-taken", "That username is taken.")
		} else if err != nil {
			return err
		}
		if n > 0 && s.cfg.Signup == config.SignupInvite {
			if err := q.UseInvite(ctx, pending.InviteHash, u.ID, rq.now); errors.Is(err, store.ErrNotFound) {
				return answer(http.StatusForbidden, "invite-invalid", "This server needs a valid invite to sign up.")
			} else if err != nil {
				return err
			}
		}
		if err := q.CreateCredential(ctx, cred); errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "passkey-exists", "That passkey is already registered.")
		} else if err != nil {
			return err
		}
		codes, err := auth.ReplaceRecoveryCodes(ctx, q, u.ID)
		if err != nil {
			return err
		}
		t, ses, err := s.sessions.Create(ctx, q, u.ID, false, s.client(r, rq))
		if err != nil {
			return err
		}
		e, err := s.record(ctx, q, rq, "register", u.ID, u.ID)
		opened = newSession{token: t, session: ses, event: e}
		out = registeredView{sessionView: s.viewSession(u, ses), RecoveryCodes: codes}
		return err
	})
	s.authEvent("register", err)
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.commitSession(w, r, opened)
	writeJSON(w, http.StatusCreated, out)
}

// newSession is a session opened in a transaction, with its audit event.
type newSession struct {
	token   string
	session store.Session
	event   store.AuditEvent
}

// commitSession, once the transaction has committed, sends the new
// session's cookie, logs its audit event, and names its user in the
// request's log line.
func (s *Server) commitSession(w http.ResponseWriter, r *http.Request, o newSession) {
	s.sessions.SetCookie(w, o.token, o.session)
	requestFrom(r.Context()).actor.User.ID = o.session.UserID
	s.logAudit(r.Context(), o.event)
}

// failCeremony answers a passkey ceremony that did not verify. Why is not
// said: every failure looks the same to the client.
func (s *Server) failCeremony(w http.ResponseWriter, r *http.Request, err error, status int) {
	switch {
	case errors.Is(err, auth.ErrDuplicatePasskey):
		writeError(w, http.StatusConflict, "passkey-exists", "That passkey is already registered.")
	case errors.Is(err, auth.ErrCeremony):
		writeError(w, status, "invalid-credential", "The passkey could not be verified.")
	default:
		s.fail(w, r, err)
	}
}

func (s *Server) loginBegin(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	if err := s.ceremonySlot(ctx, rq); err != nil {
		s.failTx(w, r, err)
		return
	}
	c, err := s.cfg.Passkeys.BeginLogin(ctx, s.store, rateKey(rq.ip))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) loginFinish(w http.ResponseWriter, r *http.Request, rq *request) {
	var body finishBody
	if !decode(w, r, &body) {
		return
	}
	ctx := r.Context()
	a, err := s.cfg.Passkeys.FinishLogin(ctx, s.store, body.CeremonyID, body.Credential)
	if err != nil {
		s.authEvent("login", err)
		if errors.Is(err, auth.ErrCeremony) {
			s.audit(ctx, rq, "login-failed", "", "")
		}
		s.failCeremony(w, r, err, http.StatusUnauthorized)
		return
	}
	if a.CloneWarning {
		s.log.Warn("passkey signature counter went backwards; it may have been copied",
			"requestId", rq.id, "userId", a.User.ID, "passkey", b64.EncodeToString(a.Credential.ID))
	}
	// Whatever session cookie came with the request is replaced, not reused.
	old := s.sessions.Token(r)
	var out sessionView
	var opened newSession
	err = s.store.Tx(ctx, func(q store.Queries) error {
		if err := q.UpdateCredentialUse(ctx, a.Credential.ID, a.Credential.SignCount, a.Credential.BackupState, rq.now); err != nil {
			return err
		}
		if old != "" {
			if err := q.DeleteSession(ctx, auth.HashToken(old)); err != nil {
				return err
			}
		}
		t, ses, err := s.sessions.Create(ctx, q, a.User.ID, false, s.client(r, rq))
		if err != nil {
			return err
		}
		kind := "login"
		if a.CloneWarning {
			kind = "login-clone-warning"
		}
		e, err := s.record(ctx, q, rq, kind, a.User.ID, b64.EncodeToString(a.Credential.ID))
		out, opened = s.viewSession(a.User, ses), newSession{token: t, session: ses, event: e}
		return err
	})
	s.authEvent("login", err)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.commitSession(w, r, opened)
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) reauthBegin(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	creds, err := s.store.ListCredentials(ctx, rq.actor.User.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	c, err := s.cfg.Passkeys.BeginReauth(ctx, s.store, rq.actor.User, creds, rateKey(rq.ip))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

// reauthFinish refreshes the session's authentication time and gives it a
// new ID, so a token seen before the reauthentication is worth nothing after.
func (s *Server) reauthFinish(w http.ResponseWriter, r *http.Request, rq *request) {
	var body finishBody
	if !decode(w, r, &body) {
		return
	}
	ctx := r.Context()
	a, err := s.cfg.Passkeys.FinishReauth(ctx, s.store, body.CeremonyID, body.Credential, rq.actor.User)
	if err != nil {
		s.authEvent("reauth", err)
		if errors.Is(err, auth.ErrCeremony) {
			s.audit(ctx, rq, "reauth-failed", rq.actor.User.ID, "")
		}
		s.failCeremony(w, r, err, http.StatusUnauthorized)
		return
	}
	var out sessionView
	var opened newSession
	err = s.store.Tx(ctx, func(q store.Queries) error {
		if err := q.UpdateCredentialUse(ctx, a.Credential.ID, a.Credential.SignCount, a.Credential.BackupState, rq.now); err != nil {
			return err
		}
		t, ses, err := s.sessions.Rotate(ctx, q, rq.actor.Session, s.client(r, rq))
		if err != nil {
			return err
		}
		e, err := s.record(ctx, q, rq, "reauth", a.User.ID, b64.EncodeToString(a.Credential.ID))
		out, opened = s.viewSession(a.User, ses), newSession{token: t, session: ses, event: e}
		return err
	})
	s.authEvent("reauth", err)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.commitSession(w, r, opened)
	writeJSON(w, http.StatusOK, out)
}

type recoverBody struct {
	Username string `json:"username"`
	Code     string `json:"code"`
}

// recoverAccount trades a recovery code for a short, limited session that
// can add a passkey. Every failure is the same 401 invalid-recovery.
func (s *Server) recoverAccount(w http.ResponseWriter, r *http.Request, rq *request) {
	var body recoverBody
	if !decode(w, r, &body) {
		return
	}
	username := strings.ToLower(strings.TrimSpace(body.Username))
	if len(username) > 64 || len(body.Code) > 64 {
		writeError(w, http.StatusUnauthorized, "invalid-recovery", "That username and recovery code do not match.")
		return
	}
	if !s.spend(w, ratelimit.RecoverUser, username) {
		return
	}
	ctx := r.Context()
	var out sessionView
	var opened newSession
	var userID string
	err := s.store.Tx(ctx, func(q store.Queries) error {
		u, err := q.GetUserByUsername(ctx, username)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		userID = u.ID
		if err != nil || u.DisabledAt != nil {
			// Check against no codes, so a missing user costs a query like a real one.
			_ = auth.UseRecoveryCode(ctx, q, "", body.Code, rq.now)
			return auth.ErrInvalidRecovery
		}
		if err := auth.UseRecoveryCode(ctx, q, u.ID, body.Code, rq.now); err != nil {
			return err
		}
		t, ses, err := s.sessions.Create(ctx, q, u.ID, true, s.client(r, rq))
		if err != nil {
			return err
		}
		e, err := s.record(ctx, q, rq, "recover", u.ID, u.ID)
		out, opened = s.viewSession(u, ses), newSession{token: t, session: ses, event: e}
		return err
	})
	s.authEvent("recover", err)
	if errors.Is(err, auth.ErrInvalidRecovery) {
		s.audit(ctx, rq, "recover-failed", userID, "")
		writeError(w, http.StatusUnauthorized, "invalid-recovery", "That username and recovery code do not match.")
		return
	}
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.commitSession(w, r, opened)
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	var event store.AuditEvent
	err := s.store.Tx(ctx, func(q store.Queries) error {
		if err := q.DeleteSession(ctx, rq.actor.Session.IDHash); err != nil {
			return err
		}
		var err error
		event, err = s.record(ctx, q, rq, "logout", rq.actor.User.ID, "")
		return err
	})
	s.authEvent("logout", err)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.logAudit(ctx, event)
	s.sessions.ClearCookie(w)
	w.WriteHeader(http.StatusNoContent)
}
