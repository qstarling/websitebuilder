package httpapi

import (
	"bytes"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

type accountView struct {
	userView
	QuotaBytes int64 `json:"quotaBytes"`
	UsedBytes  int64 `json:"usedBytes"`
}

func (s *Server) getAccount(w http.ResponseWriter, r *http.Request, rq *request) {
	used, err := s.store.SumOwnedBytes(r.Context(), rq.actor.User.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	u := rq.actor.User
	writeJSON(w, http.StatusOK, accountView{userView: viewUser(u), QuotaBytes: u.QuotaBytes, UsedBytes: used})
}

func (s *Server) patchAccount(w http.ResponseWriter, r *http.Request, rq *request) {
	var body struct {
		DisplayName string `json:"displayName"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !validText(body.DisplayName, 64) {
		writeError(w, http.StatusBadRequest, "bad-request", "A display name is 1 to 64 characters.")
		return
	}
	if err := s.store.UpdateUserDisplayName(r.Context(), rq.actor.User.ID, body.DisplayName); err != nil {
		s.fail(w, r, err)
		return
	}
	rq.actor.User.DisplayName = body.DisplayName
	s.getAccount(w, r, rq)
}

func (s *Server) listPasskeys(w http.ResponseWriter, r *http.Request, rq *request) {
	creds, err := s.store.ListCredentials(r.Context(), rq.actor.User.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[passkeyView]{Items: make([]passkeyView, len(creds))}
	for i, c := range creds {
		out.Items[i] = viewPasskey(c)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) passkeyQuota() error {
	return answer(http.StatusForbidden, "quota-exceeded", "An account can have at most "+strconv.Itoa(s.cfg.Limits.MaxPasskeys)+" passkeys.")
}

func (s *Server) addPasskeyBegin(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	creds, err := s.store.ListCredentials(ctx, rq.actor.User.ID)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	if len(creds) >= s.cfg.Limits.MaxPasskeys {
		s.failTx(w, r, s.passkeyQuota())
		return
	}
	c, err := s.cfg.Passkeys.BeginRegistration(ctx, s.store, rq.actor.User, creds, nil, rateKey(rq.ip))
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) addPasskeyFinish(w http.ResponseWriter, r *http.Request, rq *request) {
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
	user := rq.actor.User
	cred, _, err := s.cfg.Passkeys.FinishRegistration(ctx, s.store, body.CeremonyID, body.Credential, &user)
	if err != nil {
		s.authEvent("passkey-add", err)
		s.failCeremony(w, r, err, http.StatusBadRequest)
		return
	}
	cred.Name = name
	var event store.AuditEvent
	err = s.store.Tx(ctx, func(q store.Queries) error {
		if err := q.LockKey(ctx, store.LockUser(user.ID)); err != nil {
			return err
		}
		n, err := q.CountCredentials(ctx, user.ID)
		if err != nil {
			return err
		}
		if n >= int64(s.cfg.Limits.MaxPasskeys) {
			return s.passkeyQuota()
		}
		if err := q.CreateCredential(ctx, cred); errors.Is(err, store.ErrConflict) {
			return answer(http.StatusConflict, "passkey-exists", "That passkey is already registered.")
		} else if err != nil {
			return err
		}
		event, err = s.record(ctx, q, rq, "passkey-add", user.ID, b64.EncodeToString(cred.ID))
		return err
	})
	s.authEvent("passkey-add", err)
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.logAudit(ctx, event)
	writeJSON(w, http.StatusCreated, viewPasskey(cred))
}

// passkeyID reads the {passkey} path value: a credential ID in base64url.
func passkeyID(r *http.Request) ([]byte, bool) {
	id, err := b64.DecodeString(r.PathValue("passkey"))
	return id, err == nil && len(id) > 0 && len(id) <= 1023
}

func (s *Server) renamePasskey(w http.ResponseWriter, r *http.Request, rq *request) {
	id, ok := passkeyID(r)
	if !ok {
		s.fail(w, r, store.ErrNotFound)
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &body) {
		return
	}
	if !validText(body.Name, 64) {
		writeError(w, http.StatusBadRequest, "bad-request", "A passkey's name is 1 to 64 characters.")
		return
	}
	ctx := r.Context()
	if err := s.store.RenameCredential(ctx, rq.actor.User.ID, id, body.Name); err != nil {
		s.fail(w, r, err)
		return
	}
	c, err := s.store.GetCredential(ctx, id)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, viewPasskey(c))
}

// deletePasskey removes a passkey, but never the last: with none, only a
// recovery code could get back in.
func (s *Server) deletePasskey(w http.ResponseWriter, r *http.Request, rq *request) {
	id, ok := passkeyID(r)
	if !ok {
		s.fail(w, r, store.ErrNotFound)
		return
	}
	ctx := r.Context()
	userID := rq.actor.User.ID
	var event store.AuditEvent
	err := s.store.Tx(ctx, func(q store.Queries) error {
		// Two deletes at once must not both see two passkeys and leave none.
		if err := q.LockKey(ctx, store.LockUser(userID)); err != nil {
			return err
		}
		creds, err := q.ListCredentials(ctx, userID)
		if err != nil {
			return err
		}
		if !slices.ContainsFunc(creds, func(c store.Credential) bool { return bytes.Equal(c.ID, id) }) {
			return store.ErrNotFound
		}
		if len(creds) == 1 {
			return answer(http.StatusConflict, "last-passkey", "This is the account's only passkey; add another before removing it.")
		}
		if err := q.DeleteCredential(ctx, userID, id); err != nil {
			return err
		}
		event, err = s.record(ctx, q, rq, "passkey-remove", userID, b64.EncodeToString(id))
		return err
	})
	s.authEvent("passkey-remove", err)
	if err != nil {
		s.failTx(w, r, err)
		return
	}
	s.logAudit(ctx, event)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) newRecoveryCodes(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	var codes []string
	var event store.AuditEvent
	err := s.store.Tx(ctx, func(q store.Queries) error {
		var err error
		if codes, err = auth.ReplaceRecoveryCodes(ctx, q, rq.actor.User.ID); err != nil {
			return err
		}
		event, err = s.record(ctx, q, rq, "recovery-codes", rq.actor.User.ID, "")
		return err
	})
	if err != nil {
		s.fail(w, r, err)
		return
	}
	s.logAudit(ctx, event)
	writeJSON(w, http.StatusOK, map[string][]string{"recoveryCodes": codes})
}

type sessionListView struct {
	ID         string    `json:"id"`
	Current    bool      `json:"current"`
	Recovery   bool      `json:"recovery"`
	CreatedAt  time.Time `json:"createdAt"`
	LastSeenAt time.Time `json:"lastSeenAt"`
	ExpiresAt  time.Time `json:"expiresAt"`
	UserAgent  string    `json:"userAgent"`
	IPPrefix   string    `json:"ipPrefix"`
}

func (s *Server) listSessions(w http.ResponseWriter, r *http.Request, rq *request) {
	sessions, err := s.store.ListSessions(r.Context(), rq.actor.User.ID, rq.now)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	out := list[sessionListView]{Items: make([]sessionListView, len(sessions))}
	for i, ses := range sessions {
		expires := ses.ExpiresAt
		if ses.IdleExpiresAt.Before(expires) {
			expires = ses.IdleExpiresAt
		}
		out.Items[i] = sessionListView{
			ID: auth.PublicSessionID(ses.IDHash), Current: bytes.Equal(ses.IDHash, rq.actor.Session.IDHash),
			Recovery: ses.Recovery, CreatedAt: ses.CreatedAt, LastSeenAt: ses.LastSeenAt, ExpiresAt: expires,
			UserAgent: ses.UserAgent, IPPrefix: ses.IPPrefix,
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// deleteSession ends one of the user's sessions, found by its public ID.
func (s *Server) deleteSession(w http.ResponseWriter, r *http.Request, rq *request) {
	ctx := r.Context()
	sessions, err := s.store.ListSessions(ctx, rq.actor.User.ID, rq.now)
	if err != nil {
		s.fail(w, r, err)
		return
	}
	want := r.PathValue("session")
	for _, ses := range sessions {
		if auth.PublicSessionID(ses.IDHash) != want {
			continue
		}
		if err := s.store.DeleteSession(ctx, ses.IDHash); err != nil {
			s.fail(w, r, err)
			return
		}
		if bytes.Equal(ses.IDHash, rq.actor.Session.IDHash) {
			s.sessions.ClearCookie(w)
		}
		s.audit(ctx, rq, "session-end", rq.actor.User.ID, want)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.fail(w, r, store.ErrNotFound)
}

// deleteOtherSessions signs out everywhere but here: DELETE ?others=1.
func (s *Server) deleteOtherSessions(w http.ResponseWriter, r *http.Request, rq *request) {
	if r.URL.Query().Get("others") != "1" {
		writeError(w, http.StatusBadRequest, "bad-request", "Add ?others=1 to end every session but this one.")
		return
	}
	ctx := r.Context()
	if err := s.store.DeleteOtherSessions(ctx, rq.actor.User.ID, rq.actor.Session.IDHash); err != nil {
		s.fail(w, r, err)
		return
	}
	s.audit(ctx, rq, "session-end-others", rq.actor.User.ID, "")
	w.WriteHeader(http.StatusNoContent)
}
