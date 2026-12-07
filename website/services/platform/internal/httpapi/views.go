package httpapi

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/quota"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// httpError is an answer decided inside a transaction: returning it rolls
// the transaction back, and fail writes it.
type httpError struct {
	status  int
	code    string
	message string
	// retryAfter, in seconds, is sent as Retry-After when set.
	retryAfter int
}

func (e *httpError) Error() string { return fmt.Sprintf("%d %s: %s", e.status, e.code, e.message) }

func answer(status int, code, message string) error {
	return &httpError{status: status, code: code, message: message}
}

// failTx writes an httpError as is, and anything else through fail.
func (s *Server) failTx(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpError
	if errors.As(err, &he) {
		if he.retryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(he.retryAfter))
		}
		writeError(w, he.status, he.code, he.message)
		return
	}
	if quota.IsExceeded(err) {
		writeError(w, http.StatusForbidden, "quota-exceeded", err.Error())
		return
	}
	s.fail(w, r, err)
}

type userView struct {
	ID          string    `json:"id"`
	Username    string    `json:"username"`
	DisplayName string    `json:"displayName"`
	IsAdmin     bool      `json:"isAdmin"`
	CreatedAt   time.Time `json:"createdAt"`
}

func viewUser(u store.User) userView {
	return userView{ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, IsAdmin: u.IsAdmin, CreatedAt: u.CreatedAt}
}

type sessionView struct {
	User            userView  `json:"user"`
	CSRFToken       string    `json:"csrfToken"`
	Recovery        bool      `json:"recovery"`
	AuthenticatedAt time.Time `json:"authenticatedAt"`
}

func (s *Server) viewSession(u store.User, ses store.Session) sessionView {
	return sessionView{User: viewUser(u), CSRFToken: s.sessions.CSRFToken(ses), Recovery: ses.Recovery, AuthenticatedAt: ses.AuthenticatedAt}
}

type passkeyView struct {
	ID             string     `json:"id"`
	Name           string     `json:"name"`
	CreatedAt      time.Time  `json:"createdAt"`
	LastUsedAt     *time.Time `json:"lastUsedAt"`
	BackupEligible bool       `json:"backupEligible"`
	BackupState    bool       `json:"backupState"`
	Transports     []string   `json:"transports"`
}

var b64 = base64.RawURLEncoding

func viewPasskey(c store.Credential) passkeyView {
	transports := c.Transports
	if transports == nil {
		transports = []string{}
	}
	return passkeyView{
		ID: b64.EncodeToString(c.ID), Name: c.Name, CreatedAt: c.CreatedAt, LastUsedAt: c.LastUsedAt,
		BackupEligible: c.BackupEligible, BackupState: c.BackupState, Transports: transports,
	}
}

// list is the shape of every list: {items, nextCursor}.
type list[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"nextCursor,omitempty"`
}

var (
	usernamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,38}$`)
	// siteNamePattern is pb-host's isSiteName: one DNS label of at most 49
	// characters (so "<deploy id>--<site>" still fits in one), no double hyphens.
	siteNamePattern          = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$`)
	configurationNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
)

// IsSiteName is isSiteName, for the command line.
func IsSiteName(s string) bool { return isSiteName(s) }

// isSiteName is pb-host's rule (apps/host/src/names.ts): lowercase letters,
// digits and single hyphens, starting and ending with a letter or digit, 1 to 49 long.
func isSiteName(s string) bool {
	return siteNamePattern.MatchString(s) && !strings.Contains(s, "--")
}

// validText checks a person-facing name: 1 to max characters of valid UTF-8,
// no control characters, not only spaces.
func validText(s string, max int) bool {
	if !utf8.ValidString(s) || strings.TrimSpace(s) == "" || utf8.RuneCountInString(s) > max {
		return false
	}
	return !strings.ContainsFunc(s, unicode.IsControl)
}

// record writes an audit event in q (part of the caller's transaction).
func (s *Server) record(ctx context.Context, q store.Queries, rq *request, kind, userID, target string) (store.AuditEvent, error) {
	e := store.AuditEvent{
		ID: store.NewID(store.PrefixAudit), UserID: userID, Kind: kind, Target: target,
		IPPrefix: ipPrefix(rq.ip), RequestID: rq.id, CreatedAt: rq.now,
	}
	return e, q.CreateAuditEvent(ctx, e)
}

// logAudit writes an audit event to the log, once it is committed.
func (s *Server) logAudit(ctx context.Context, e store.AuditEvent) {
	s.log.InfoContext(ctx, "audit", "kind", e.Kind, "userId", e.UserID, "target", e.Target, "ipPrefix", e.IPPrefix,
		"requestId", e.RequestID)
}

// audit records and logs an event outside any transaction (a failed attempt).
func (s *Server) audit(ctx context.Context, rq *request, kind, userID, target string) {
	e, err := s.record(ctx, s.store, rq, kind, userID, target)
	if err != nil {
		s.log.Error("audit event not stored", "requestId", rq.id, "kind", kind, "error", err.Error())
	}
	s.logAudit(ctx, e)
}

// authEvent counts an authentication event.
func (s *Server) authEvent(kind string, err error) {
	result := "ok"
	if err != nil {
		result = "failed"
	}
	s.metrics.authEvents.Inc(kind, result)
}
