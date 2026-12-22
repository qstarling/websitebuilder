package sqlitestore

// The adapter between store's types and the code sqlc generated. pgstore's
// adapter_gen.go is generated from this file (go generate ./internal/store),
// so write it in terms of the dialect's helpers in sqlite.go (dbTime,
// toTime, ...) and it serves both databases.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	db "github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore/sqlitedb"
)

// queries implements store.Queries on a connection pool or a transaction.
type queries struct{ q *db.Queries }

var _ store.Queries = queries{}

// one maps sql.ErrNoRows to store.ErrNotFound, and a uniqueness violation to store.ErrConflict.
func one[T any](v T, err error) (T, error) {
	return v, mapErr(err)
}

func mapErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, sql.ErrNoRows):
		return store.ErrNotFound
	case isUniqueViolation(err):
		return errors.Join(store.ErrConflict, err)
	}
	return err
}

// affected turns an UPDATE or DELETE that matched no row into ErrNotFound.
func affected(n int64, err error) error {
	if err != nil {
		return mapErr(err)
	}
	if n == 0 {
		return store.ErrNotFound
	}
	return nil
}

func nullString(s string) sql.NullString { return sql.NullString{String: s, Valid: s != ""} }

func fromNullTime(t dbNullTime) *time.Time {
	if !t.Valid {
		return nil
	}
	v := fromTime(nullTimeValue(t))
	return &v
}

func toNullTimePtr(t *time.Time) dbNullTime {
	if t == nil {
		return dbNullTime{}
	}
	return toNullTime(*t)
}

func mapRows[R, T any](rows []R, err error, convert func(R) T) ([]T, error) {
	if err != nil {
		return nil, mapErr(err)
	}
	out := make([]T, len(rows))
	for i, r := range rows {
		out[i] = convert(r)
	}
	return out, nil
}

// before is the keyset position a page starts after; the zero cursor is
// later than every row.
func before(c store.Cursor) (time.Time, string) {
	if c.ID == "" {
		return time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC), "~"
	}
	return c.CreatedAt, c.ID
}

// Users

func (q queries) CreateUser(ctx context.Context, u store.User) error {
	return mapErr(q.q.CreateUser(ctx, db.CreateUserParams{
		ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, WebauthnHandle: u.WebAuthnHandle,
		IsAdmin: u.IsAdmin, QuotaBytes: u.QuotaBytes, CreatedAt: toTime(u.CreatedAt), DisabledAt: toNullTimePtr(u.DisabledAt),
	}))
}

func userFrom(u db.User) store.User {
	return store.User{
		ID: u.ID, Username: u.Username, DisplayName: u.DisplayName, WebAuthnHandle: u.WebauthnHandle,
		IsAdmin: u.IsAdmin, QuotaBytes: u.QuotaBytes, CreatedAt: fromTime(u.CreatedAt), DisabledAt: fromNullTime(u.DisabledAt),
	}
}

func (q queries) GetUser(ctx context.Context, id string) (store.User, error) {
	u, err := one(q.q.GetUser(ctx, id))
	return userFrom(u), err
}

func (q queries) GetUserByUsername(ctx context.Context, username string) (store.User, error) {
	u, err := one(q.q.GetUserByUsername(ctx, username))
	return userFrom(u), err
}

func (q queries) GetUserByHandle(ctx context.Context, handle []byte) (store.User, error) {
	u, err := one(q.q.GetUserByHandle(ctx, handle))
	return userFrom(u), err
}

func (q queries) CountUsers(ctx context.Context) (int64, error) { return one(q.q.CountUsers(ctx)) }

func (q queries) UpdateUserDisplayName(ctx context.Context, id, displayName string) error {
	return affected(q.q.UpdateUserDisplayName(ctx, db.UpdateUserDisplayNameParams{DisplayName: displayName, ID: id}))
}

func (q queries) DisableUser(ctx context.Context, id string, at time.Time) error {
	return affected(q.q.DisableUser(ctx, db.DisableUserParams{DisabledAt: toNullTime(at), ID: id}))
}

// Credentials

func (q queries) CreateCredential(ctx context.Context, c store.Credential) error {
	return mapErr(q.q.CreateCredential(ctx, db.CreateCredentialParams{
		ID: c.ID, UserID: c.UserID, PublicKey: c.PublicKey, SignCount: int64(c.SignCount), Aaguid: c.AAGUID,
		Transports: strings.Join(c.Transports, ","), BackupEligible: c.BackupEligible, BackupState: c.BackupState,
		AttestationFmt: c.AttestationFmt, Name: c.Name, CreatedAt: toTime(c.CreatedAt), LastUsedAt: toNullTimePtr(c.LastUsedAt),
	}))
}

func credentialFrom(c db.Credential) store.Credential {
	var transports []string
	if c.Transports != "" {
		transports = strings.Split(c.Transports, ",")
	}
	return store.Credential{
		ID: c.ID, UserID: c.UserID, PublicKey: c.PublicKey, SignCount: uint32(c.SignCount), AAGUID: c.Aaguid,
		Transports: transports, BackupEligible: c.BackupEligible, BackupState: c.BackupState,
		AttestationFmt: c.AttestationFmt, Name: c.Name, CreatedAt: fromTime(c.CreatedAt), LastUsedAt: fromNullTime(c.LastUsedAt),
	}
}

func (q queries) GetCredential(ctx context.Context, id []byte) (store.Credential, error) {
	c, err := one(q.q.GetCredential(ctx, id))
	return credentialFrom(c), err
}

func (q queries) ListCredentials(ctx context.Context, userID string) ([]store.Credential, error) {
	rows, err := q.q.ListCredentials(ctx, userID)
	return mapRows(rows, err, credentialFrom)
}

func (q queries) CountCredentials(ctx context.Context, userID string) (int64, error) {
	return one(q.q.CountCredentials(ctx, userID))
}

func (q queries) UpdateCredentialUse(ctx context.Context, id []byte, signCount uint32, backupState bool, at time.Time) error {
	return affected(q.q.UpdateCredentialUse(ctx, db.UpdateCredentialUseParams{
		SignCount: int64(signCount), BackupState: backupState, LastUsedAt: toNullTime(at), ID: id,
	}))
}

func (q queries) RenameCredential(ctx context.Context, userID string, id []byte, name string) error {
	return affected(q.q.RenameCredential(ctx, db.RenameCredentialParams{Name: name, UserID: userID, ID: id}))
}

func (q queries) DeleteCredential(ctx context.Context, userID string, id []byte) error {
	return affected(q.q.DeleteCredential(ctx, db.DeleteCredentialParams{UserID: userID, ID: id}))
}

// Recovery codes

func (q queries) CreateRecoveryCode(ctx context.Context, c store.RecoveryCode) error {
	return mapErr(q.q.CreateRecoveryCode(ctx, db.CreateRecoveryCodeParams{
		ID: c.ID, UserID: c.UserID, CodeHash: c.CodeHash, UsedAt: toNullTimePtr(c.UsedAt),
	}))
}

func (q queries) ListUnusedRecoveryCodes(ctx context.Context, userID string) ([]store.RecoveryCode, error) {
	rows, err := q.q.ListUnusedRecoveryCodes(ctx, userID)
	return mapRows(rows, err, func(c db.RecoveryCode) store.RecoveryCode {
		return store.RecoveryCode{ID: c.ID, UserID: c.UserID, CodeHash: c.CodeHash, UsedAt: fromNullTime(c.UsedAt)}
	})
}

func (q queries) UseRecoveryCode(ctx context.Context, id string, at time.Time) error {
	return affected(q.q.UseRecoveryCode(ctx, db.UseRecoveryCodeParams{UsedAt: toNullTime(at), ID: id}))
}

func (q queries) DeleteRecoveryCodes(ctx context.Context, userID string) error {
	return mapErr(q.q.DeleteRecoveryCodes(ctx, userID))
}

// Ceremonies

func (q queries) CreateCeremony(ctx context.Context, c store.Ceremony) error {
	return mapErr(q.q.CreateCeremony(ctx, db.CreateCeremonyParams{
		ID: c.ID, Kind: c.Kind, UserID: nullString(c.UserID), SessionData: c.SessionData, Ip: c.IP,
		ExpiresAt: toTime(c.ExpiresAt),
	}))
}

func (q queries) TakeCeremony(ctx context.Context, id string) (store.Ceremony, error) {
	c, err := one(q.q.TakeCeremony(ctx, id))
	return store.Ceremony{
		ID: c.ID, Kind: c.Kind, UserID: c.UserID.String, SessionData: c.SessionData, IP: c.Ip,
		ExpiresAt: fromTime(c.ExpiresAt),
	}, err
}

func (q queries) CountOpenCeremonies(ctx context.Context, ip string, now time.Time) (int64, error) {
	return one(q.q.CountOpenCeremonies(ctx, db.CountOpenCeremoniesParams{Ip: ip, ExpiresAt: toTime(now)}))
}

func (q queries) DeleteExpiredCeremonies(ctx context.Context, now time.Time) error {
	return mapErr(q.q.DeleteExpiredCeremonies(ctx, toTime(now)))
}

// Sessions

func (q queries) CreateSession(ctx context.Context, s store.Session) error {
	return mapErr(q.q.CreateSession(ctx, db.CreateSessionParams{
		IDHash: s.IDHash, UserID: s.UserID, CreatedAt: toTime(s.CreatedAt), LastSeenAt: toTime(s.LastSeenAt),
		IdleExpiresAt: toTime(s.IdleExpiresAt), ExpiresAt: toTime(s.ExpiresAt), AuthenticatedAt: toTime(s.AuthenticatedAt),
		Recovery: s.Recovery, UserAgent: s.UserAgent, IpPrefix: s.IPPrefix,
	}))
}

func sessionFrom(s db.Session) store.Session {
	return store.Session{
		IDHash: s.IDHash, UserID: s.UserID, CreatedAt: fromTime(s.CreatedAt), LastSeenAt: fromTime(s.LastSeenAt),
		IdleExpiresAt: fromTime(s.IdleExpiresAt), ExpiresAt: fromTime(s.ExpiresAt),
		AuthenticatedAt: fromTime(s.AuthenticatedAt), Recovery: s.Recovery, UserAgent: s.UserAgent, IPPrefix: s.IpPrefix,
	}
}

func (q queries) GetSession(ctx context.Context, idHash []byte) (store.Session, error) {
	s, err := one(q.q.GetSession(ctx, idHash))
	return sessionFrom(s), err
}

func (q queries) TouchSession(ctx context.Context, idHash []byte, lastSeen, idleExpires time.Time) error {
	return affected(q.q.TouchSession(ctx, db.TouchSessionParams{
		LastSeenAt: toTime(lastSeen), IdleExpiresAt: toTime(idleExpires), IDHash: idHash,
	}))
}

func (q queries) ListSessions(ctx context.Context, userID string, now time.Time) ([]store.Session, error) {
	rows, err := q.q.ListSessions(ctx, db.ListSessionsParams{UserID: userID, Now: toTime(now)})
	return mapRows(rows, err, sessionFrom)
}

func (q queries) DeleteSession(ctx context.Context, idHash []byte) error {
	return mapErr(q.q.DeleteSession(ctx, idHash))
}

func (q queries) DeleteUserSessions(ctx context.Context, userID string) error {
	return mapErr(q.q.DeleteUserSessions(ctx, userID))
}

func (q queries) DeleteOtherSessions(ctx context.Context, userID string, keep []byte) error {
	return mapErr(q.q.DeleteOtherSessions(ctx, db.DeleteOtherSessionsParams{UserID: userID, IDHash: keep}))
}

func (q queries) DeleteExpiredSessions(ctx context.Context, now time.Time) error {
	return mapErr(q.q.DeleteExpiredSessions(ctx, toTime(now)))
}

// Invites

func (q queries) CreateInvite(ctx context.Context, i store.Invite) error {
	return mapErr(q.q.CreateInvite(ctx, db.CreateInviteParams{
		CodeHash: i.CodeHash, CreatedBy: nullString(i.CreatedBy), ExpiresAt: toTime(i.ExpiresAt),
		UsedBy: nullString(i.UsedBy), UsedAt: toNullTimePtr(i.UsedAt),
	}))
}

func (q queries) GetInvite(ctx context.Context, codeHash []byte) (store.Invite, error) {
	i, err := one(q.q.GetInvite(ctx, codeHash))
	return store.Invite{
		CodeHash: i.CodeHash, CreatedBy: i.CreatedBy.String, ExpiresAt: fromTime(i.ExpiresAt),
		UsedBy: i.UsedBy.String, UsedAt: fromNullTime(i.UsedAt),
	}, err
}

func (q queries) UseInvite(ctx context.Context, codeHash []byte, userID string, at time.Time) error {
	return affected(q.q.UseInvite(ctx, db.UseInviteParams{UsedBy: nullString(userID), Now: toNullTime(at), CodeHash: codeHash}))
}

// Sites

func (q queries) CreateSite(ctx context.Context, s store.Site) error {
	return mapErr(q.q.CreateSite(ctx, db.CreateSiteParams{
		ID: s.ID, Name: s.Name, CreatedBy: s.CreatedBy, CreatedAt: toTime(s.CreatedAt),
	}))
}

func siteFrom(s db.Site) store.Site {
	return store.Site{ID: s.ID, Name: s.Name, CreatedBy: s.CreatedBy, CreatedAt: fromTime(s.CreatedAt)}
}

func (q queries) GetSite(ctx context.Context, id string) (store.Site, error) {
	s, err := one(q.q.GetSite(ctx, id))
	return siteFrom(s), err
}

func (q queries) GetSiteByName(ctx context.Context, name string) (store.Site, error) {
	s, err := one(q.q.GetSiteByName(ctx, name))
	return siteFrom(s), err
}

func (q queries) ListSitesForUser(ctx context.Context, userID string) ([]store.SiteMembership, error) {
	rows, err := q.q.ListSitesForUser(ctx, userID)
	return mapRows(rows, err, func(r db.ListSitesForUserRow) store.SiteMembership {
		return store.SiteMembership{
			Site: store.Site{ID: r.ID, Name: r.Name, CreatedBy: r.CreatedBy, CreatedAt: fromTime(r.CreatedAt)},
			Role: r.Role,
		}
	})
}

func (q queries) CountSitesCreatedBy(ctx context.Context, userID string) (int64, error) {
	return one(q.q.CountSitesCreatedBy(ctx, userID))
}

func (q queries) DeleteSite(ctx context.Context, id string) error {
	return affected(q.q.DeleteSite(ctx, id))
}

func (q queries) PutSiteMember(ctx context.Context, siteID, userID, role string) error {
	return mapErr(q.q.PutSiteMember(ctx, db.PutSiteMemberParams{SiteID: siteID, UserID: userID, Role: role}))
}

func (q queries) GetSiteRole(ctx context.Context, siteID, userID string) (string, error) {
	return one(q.q.GetSiteRole(ctx, db.GetSiteRoleParams{SiteID: siteID, UserID: userID}))
}

func (q queries) ListSiteMembers(ctx context.Context, siteID string) ([]store.SiteMember, error) {
	rows, err := q.q.ListSiteMembers(ctx, siteID)
	return mapRows(rows, err, func(r db.ListSiteMembersRow) store.SiteMember {
		return store.SiteMember{SiteID: r.SiteID, UserID: r.UserID, Username: r.Username, Role: r.Role}
	})
}

func (q queries) CountSiteOwners(ctx context.Context, siteID string) (int64, error) {
	return one(q.q.CountSiteOwners(ctx, siteID))
}

func (q queries) DeleteSiteMember(ctx context.Context, siteID, userID string) error {
	return affected(q.q.DeleteSiteMember(ctx, db.DeleteSiteMemberParams{SiteID: siteID, UserID: userID}))
}

// Site domains

func (q queries) CreateSiteDomain(ctx context.Context, d store.SiteDomain) error {
	return mapErr(q.q.CreateSiteDomain(ctx, db.CreateSiteDomainParams{
		ID: d.ID, SiteID: d.SiteID, Domain: d.Domain, Token: d.Token, CreatedBy: d.CreatedBy, CreatedAt: toTime(d.CreatedAt),
	}))
}

func siteDomainFrom(d db.SiteDomain) store.SiteDomain {
	return store.SiteDomain{
		ID: d.ID, SiteID: d.SiteID, Domain: d.Domain, Token: d.Token, CreatedBy: d.CreatedBy, CreatedAt: fromTime(d.CreatedAt),
		VerifiedAt: fromNullTime(d.VerifiedAt), CheckedAt: fromNullTime(d.CheckedAt), FailingSince: fromNullTime(d.FailingSince),
		LapsedAt: fromNullTime(d.LapsedAt), Problem: d.Problem.String,
	}
}

func (q queries) ListSiteDomains(ctx context.Context, siteID string) ([]store.SiteDomain, error) {
	rows, err := q.q.ListSiteDomains(ctx, siteID)
	return mapRows(rows, err, siteDomainFrom)
}

func (q queries) GetSiteDomain(ctx context.Context, siteID, domain string) (store.SiteDomain, error) {
	d, err := one(q.q.GetSiteDomain(ctx, db.GetSiteDomainParams{SiteID: siteID, Domain: domain}))
	return siteDomainFrom(d), err
}

func (q queries) GetVerifiedSiteDomain(ctx context.Context, domain string) (store.SiteDomain, error) {
	d, err := one(q.q.GetVerifiedSiteDomain(ctx, domain))
	return siteDomainFrom(d), err
}

func (q queries) CountSiteDomains(ctx context.Context, siteID string) (int64, error) {
	return one(q.q.CountSiteDomains(ctx, siteID))
}

func (q queries) DeleteSiteDomain(ctx context.Context, siteID, domain string) error {
	return affected(q.q.DeleteSiteDomain(ctx, db.DeleteSiteDomainParams{SiteID: siteID, Domain: domain}))
}

func (q queries) SetSiteDomainChecked(ctx context.Context, id string, at, notAfter time.Time) error {
	return affected(q.q.SetSiteDomainChecked(ctx, db.SetSiteDomainCheckedParams{
		CheckedAt: toNullTime(at), ID: id, CheckedBefore: toNullTime(notAfter),
	}))
}

func (q queries) MarkSiteDomainVerified(ctx context.Context, id string, at time.Time) error {
	return affected(q.q.MarkSiteDomainVerified(ctx, db.MarkSiteDomainVerifiedParams{Now: toNullTime(at), ID: id}))
}

func (q queries) MarkSiteDomainProblem(ctx context.Context, id string, at time.Time, problem string, failing bool) error {
	p := db.MarkSiteDomainProblemParams{Problem: nullString(problem), ID: id, Now: toNullTime(at)}
	if failing {
		p.FailingSince = toNullTime(at)
	}
	return affected(q.q.MarkSiteDomainProblem(ctx, p))
}

func (q queries) LapseSiteDomain(ctx context.Context, id string, at, failingBefore time.Time) error {
	return affected(q.q.LapseSiteDomain(ctx, db.LapseSiteDomainParams{Now: toNullTime(at), ID: id, FailingBefore: toNullTime(failingBefore)}))
}

func (q queries) ListDomainsToRecheck(ctx context.Context, checkedBefore time.Time, limit int) ([]store.SiteDomain, error) {
	rows, err := q.q.ListDomainsToRecheck(ctx, db.ListDomainsToRecheckParams{CheckedBefore: toNullTime(checkedBefore), RowLimit: dbLimit(limit)})
	return mapRows(rows, err, siteDomainFrom)
}

func (q queries) DeleteStalePendingDomains(ctx context.Context, createdBefore time.Time) error {
	return mapErr(q.q.DeleteStalePendingDomains(ctx, toTime(createdBefore)))
}

func (q queries) ListVerifiedDomainMap(ctx context.Context) ([]store.DomainMapEntry, error) {
	rows, err := q.q.ListVerifiedDomainMap(ctx)
	return mapRows(rows, err, func(r db.ListVerifiedDomainMapRow) store.DomainMapEntry {
		return store.DomainMapEntry{Domain: r.Domain, Site: r.Site}
	})
}

// Projects

func (q queries) CreateProject(ctx context.Context, p store.Project) error {
	return mapErr(q.q.CreateProject(ctx, db.CreateProjectParams{
		ID: p.ID, OwnerID: p.OwnerID, SiteID: nullString(p.SiteID), Name: p.Name, CreatedAt: toTime(p.CreatedAt),
		UpdatedAt: toTime(p.UpdatedAt), DeletedAt: toNullTimePtr(p.DeletedAt), BytesUsed: p.BytesUsed,
	}))
}

func projectFrom(p db.Project) store.Project {
	return store.Project{
		ID: p.ID, OwnerID: p.OwnerID, SiteID: p.SiteID.String, Name: p.Name, CreatedAt: fromTime(p.CreatedAt),
		UpdatedAt: fromTime(p.UpdatedAt), DeletedAt: fromNullTime(p.DeletedAt), BytesUsed: p.BytesUsed,
	}
}

func (q queries) GetProject(ctx context.Context, id string) (store.Project, error) {
	p, err := one(q.q.GetProject(ctx, id))
	return projectFrom(p), err
}

// jsonHead is a configuration head as the project list's query aggregates it.
type jsonHead struct {
	Name       string          `json:"name"`
	RevisionID string          `json:"revisionId"`
	UpdatedAt  json.RawMessage `json:"updatedAt"`
}

func headsFrom(aggregated string) ([]store.ConfigurationHead, error) {
	var raw []jsonHead
	if err := json.Unmarshal([]byte(aggregated), &raw); err != nil {
		return nil, err
	}
	heads := make([]store.ConfigurationHead, 0, len(raw))
	for _, h := range raw {
		at, err := jsonTime(h.UpdatedAt)
		if err != nil {
			return nil, err
		}
		heads = append(heads, store.ConfigurationHead{Name: h.Name, RevisionID: h.RevisionID, UpdatedAt: at})
	}
	// The aggregate's order is unspecified.
	slices.SortFunc(heads, func(a, b store.ConfigurationHead) int { return strings.Compare(a.Name, b.Name) })
	return heads, nil
}

func (q queries) ListProjectsForUser(ctx context.Context, userID string, page store.Page) ([]store.ProjectSummary, error) {
	at, id := before(page.After)
	rows, err := q.q.ListProjectsForUser(ctx, db.ListProjectsForUserParams{
		UserID: userID, BeforeCreatedAt: toTime(at), BeforeID: id, RowLimit: dbLimit(page.Limit),
	})
	if err != nil {
		return nil, mapErr(err)
	}
	out := make([]store.ProjectSummary, len(rows))
	for i, p := range rows {
		heads, err := headsFrom(p.Configurations)
		if err != nil {
			return nil, err
		}
		out[i] = store.ProjectSummary{
			Project: store.Project{
				ID: p.ID, OwnerID: p.OwnerID, SiteID: p.SiteID.String, Name: p.Name, CreatedAt: fromTime(p.CreatedAt),
				UpdatedAt: fromTime(p.UpdatedAt), DeletedAt: fromNullTime(p.DeletedAt), BytesUsed: p.BytesUsed,
			},
			Configurations: heads,
		}
	}
	return out, nil
}

func (q queries) CountOwnedProjects(ctx context.Context, userID string) (int64, error) {
	return one(q.q.CountOwnedProjects(ctx, userID))
}

func (q queries) SumOwnedBytes(ctx context.Context, userID string) (int64, error) {
	return one(q.q.SumOwnedBytes(ctx, userID))
}

func (q queries) TouchProject(ctx context.Context, id string, at time.Time) error {
	return affected(q.q.TouchProject(ctx, db.TouchProjectParams{UpdatedAt: toTime(at), ID: id}))
}

func (q queries) RenameProject(ctx context.Context, id, name string, at time.Time) error {
	return affected(q.q.RenameProject(ctx, db.RenameProjectParams{Name: name, UpdatedAt: toTime(at), ID: id}))
}

func (q queries) MoveProject(ctx context.Context, id, siteID string, at time.Time) error {
	return affected(q.q.MoveProject(ctx, db.MoveProjectParams{SiteID: nullString(siteID), UpdatedAt: toTime(at), ID: id}))
}

func (q queries) DeleteProject(ctx context.Context, id string, at time.Time) error {
	return affected(q.q.DeleteProject(ctx, db.DeleteProjectParams{DeletedAt: toNullTime(at), ID: id}))
}

func (q queries) GetDeletedProject(ctx context.Context, id string) (store.Project, error) {
	p, err := one(q.q.GetDeletedProject(ctx, id))
	return projectFrom(p), err
}

func (q queries) ListDeletedProjects(ctx context.Context, ownerID string, page store.Page) ([]store.Project, error) {
	at, id := before(page.After)
	rows, err := q.q.ListDeletedProjects(ctx, db.ListDeletedProjectsParams{
		OwnerID: ownerID, BeforeDeletedAt: toNullTime(at), BeforeID: id, RowLimit: dbLimit(page.Limit),
	})
	return mapRows(rows, err, projectFrom)
}

func (q queries) RestoreProject(ctx context.Context, id, siteID string, at time.Time) error {
	return affected(q.q.RestoreProject(ctx, db.RestoreProjectParams{SiteID: nullString(siteID), UpdatedAt: toTime(at), ID: id}))
}

func (q queries) AddProjectBytes(ctx context.Context, id string, delta int64) error {
	return affected(q.q.AddProjectBytes(ctx, db.AddProjectBytesParams{BytesUsed: delta, ID: id}))
}

// Blobs

func (q queries) PutBlob(ctx context.Context, b store.Blob) (bool, error) {
	n, err := q.q.PutBlob(ctx, db.PutBlobParams{ProjectID: b.ProjectID, Sha256: b.SHA256, Bytes: b.Bytes, Size: b.Size})
	return n == 1, mapErr(err)
}

func blobFrom(b db.DocumentBlob) store.Blob {
	return store.Blob{ProjectID: b.ProjectID, SHA256: b.Sha256, Bytes: b.Bytes, Size: b.Size, PrunedAt: fromNullTime(b.PrunedAt)}
}

func (q queries) GetBlob(ctx context.Context, projectID string, sha []byte) (store.Blob, error) {
	b, err := one(q.q.GetBlob(ctx, db.GetBlobParams{ProjectID: projectID, Sha256: sha}))
	return blobFrom(b), err
}

// Revisions

func (q queries) CreateRevision(ctx context.Context, r store.Revision) error {
	return mapErr(q.q.CreateRevision(ctx, db.CreateRevisionParams{
		ID: r.ID, ProjectID: r.ProjectID, ParentID: nullString(r.ParentID), ConfigurationID: r.ConfigurationID,
		BlobSha256: r.BlobSHA256, Size: r.Size, SchemaVersion: dbSchemaVersion(r.SchemaVersion), AuthorID: r.AuthorID,
		Kind: r.Kind, Message: r.Message, RestoredFrom: nullString(r.RestoredFrom),
		IdempotencyKey: nullString(r.IdempotencyKey), CreatedAt: toTime(r.CreatedAt),
	}))
}

func revisionFrom(r db.Revision) store.Revision {
	return store.Revision{
		ID: r.ID, ProjectID: r.ProjectID, ParentID: r.ParentID.String, ConfigurationID: r.ConfigurationID,
		BlobSHA256: r.BlobSha256, Size: r.Size, SchemaVersion: int(r.SchemaVersion), AuthorID: r.AuthorID, Kind: r.Kind,
		Message: r.Message, RestoredFrom: r.RestoredFrom.String, IdempotencyKey: r.IdempotencyKey.String,
		CreatedAt: fromTime(r.CreatedAt),
	}
}

// prunedRevision is a revision read with its blob's pruned_at.
func prunedRevision(r db.Revision, prunedAt dbNullTime) store.Revision {
	rev := revisionFrom(r)
	rev.Pruned = prunedAt.Valid
	return rev
}

func (q queries) GetRevision(ctx context.Context, projectID, id string) (store.Revision, error) {
	r, err := one(q.q.GetRevision(ctx, db.GetRevisionParams{ProjectID: projectID, ID: id}))
	return prunedRevision(r.Revision, r.PrunedAt), err
}

func (q queries) GetRevisionByIdempotencyKey(ctx context.Context, projectID, key string) (store.Revision, error) {
	r, err := one(q.q.GetRevisionByIdempotencyKey(ctx, db.GetRevisionByIdempotencyKeyParams{
		ProjectID: projectID, IdempotencyKey: nullString(key),
	}))
	return revisionFrom(r), err
}

func (q queries) GetCreationByIdempotencyKey(ctx context.Context, ownerID, key string) (store.Revision, error) {
	r, err := one(q.q.GetCreationByIdempotencyKey(ctx, db.GetCreationByIdempotencyKeyParams{
		OwnerID: ownerID, IdempotencyKey: nullString(key),
	}))
	return revisionFrom(r), err
}

func (q queries) ListRevisions(ctx context.Context, projectID, configurationID string, page store.Page) ([]store.Revision, error) {
	at, id := before(page.After)
	rows, err := q.q.ListRevisions(ctx, db.ListRevisionsParams{
		ProjectID: projectID, ConfigurationID: configurationID, BeforeCreatedAt: toTime(at), BeforeID: id,
		RowLimit: dbLimit(page.Limit),
	})
	return mapRows(rows, err, func(r db.ListRevisionsRow) store.Revision { return prunedRevision(r.Revision, r.PrunedAt) })
}

// Configurations

func (q queries) CreateConfiguration(ctx context.Context, c store.Configuration) error {
	return mapErr(q.q.CreateConfiguration(ctx, db.CreateConfigurationParams{
		ID: c.ID, ProjectID: c.ProjectID, Name: c.Name, RevisionID: c.RevisionID, UpdatedBy: c.UpdatedBy,
		UpdatedAt: toTime(c.UpdatedAt),
	}))
}

func configurationFrom(c db.Configuration) store.Configuration {
	return store.Configuration{
		ID: c.ID, ProjectID: c.ProjectID, Name: c.Name, RevisionID: c.RevisionID, UpdatedBy: c.UpdatedBy,
		UpdatedAt: fromTime(c.UpdatedAt),
	}
}

func (q queries) GetConfiguration(ctx context.Context, projectID, name string) (store.Configuration, error) {
	c, err := one(q.q.GetConfiguration(ctx, db.GetConfigurationParams{ProjectID: projectID, Name: name}))
	return configurationFrom(c), err
}

func (q queries) ListConfigurations(ctx context.Context, projectID string) ([]store.Configuration, error) {
	rows, err := q.q.ListConfigurations(ctx, projectID)
	return mapRows(rows, err, configurationFrom)
}

func (q queries) CountConfigurations(ctx context.Context, projectID string) (int64, error) {
	return one(q.q.CountConfigurations(ctx, projectID))
}

func (q queries) AdvanceConfiguration(ctx context.Context, id, from, to, by string, at time.Time) error {
	n, err := q.q.AdvanceConfiguration(ctx, db.AdvanceConfigurationParams{
		ToRevision: to, UpdatedBy: by, UpdatedAt: toTime(at), ID: id, FromRevision: from,
	})
	if err != nil {
		return mapErr(err)
	}
	if n == 0 {
		return store.ErrConflict
	}
	return nil
}

func (q queries) RenameConfiguration(ctx context.Context, id, name string, at time.Time) error {
	return affected(q.q.RenameConfiguration(ctx, db.RenameConfigurationParams{Name: name, UpdatedAt: toTime(at), ID: id}))
}

func (q queries) DeleteConfiguration(ctx context.Context, id string) error {
	return affected(q.q.DeleteConfiguration(ctx, id))
}

// Audit events

func (q queries) CreateAuditEvent(ctx context.Context, e store.AuditEvent) error {
	return mapErr(q.q.CreateAuditEvent(ctx, db.CreateAuditEventParams{
		ID: e.ID, UserID: nullString(e.UserID), Kind: e.Kind, Target: e.Target, IpPrefix: e.IPPrefix,
		RequestID: e.RequestID, CreatedAt: toTime(e.CreatedAt),
	}))
}

func (q queries) ListAuditEventsOfKindSince(ctx context.Context, kind string, since time.Time) ([]store.AuditEvent, error) {
	rows, err := q.q.ListAuditEventsOfKindSince(ctx, db.ListAuditEventsOfKindSinceParams{Kind: kind, Since: toTime(since)})
	return mapRows(rows, err, func(e db.AuditEvent) store.AuditEvent {
		return store.AuditEvent{ID: e.ID, UserID: e.UserID.String, Kind: e.Kind, Target: e.Target, IPPrefix: e.IpPrefix,
			RequestID: e.RequestID, CreatedAt: fromTime(e.CreatedAt)}
	})
}

// API tokens

// splitList reads a comma-separated column; "" is no items.
func splitList(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, ",")
}

func (q queries) CreateAPIToken(ctx context.Context, t store.APIToken) error {
	err := q.q.CreateAPIToken(ctx, db.CreateAPITokenParams{
		ID: t.ID, UserID: t.UserID, Name: t.Name, SecretHash: t.SecretHash, Scopes: strings.Join(t.Scopes, ","),
		AllSites: t.AllSites, CreatedAt: toTime(t.CreatedAt), ExpiresAt: toTime(t.ExpiresAt), LastUsedAt: toNullTimePtr(t.LastUsedAt),
	})
	if err != nil {
		return mapErr(err)
	}
	for _, s := range t.Sites {
		if err := q.q.AddAPITokenSite(ctx, db.AddAPITokenSiteParams{TokenID: t.ID, SiteID: s.ID}); err != nil {
			return mapErr(err)
		}
	}
	return nil
}

func apiTokenFrom(t db.ApiToken) store.APIToken {
	return store.APIToken{
		ID: t.ID, UserID: t.UserID, Name: t.Name, SecretHash: t.SecretHash, Scopes: splitList(t.Scopes), AllSites: t.AllSites,
		CreatedAt: fromTime(t.CreatedAt), ExpiresAt: fromTime(t.ExpiresAt), LastUsedAt: fromNullTime(t.LastUsedAt),
	}
}

// withSites fills in the sites of a user's tokens.
func (q queries) withSites(ctx context.Context, userID string, list []store.APIToken) ([]store.APIToken, error) {
	rows, err := q.q.ListAPITokenSites(ctx, userID)
	if err != nil {
		return nil, mapErr(err)
	}
	for i := range list {
		for _, r := range rows {
			if r.TokenID == list[i].ID {
				list[i].Sites = append(list[i].Sites, store.SiteRef{ID: r.ID, Name: r.Name})
			}
		}
	}
	return list, nil
}

func (q queries) GetAPIToken(ctx context.Context, id string) (store.APIToken, error) {
	t, err := one(q.q.GetAPIToken(ctx, id))
	if err != nil {
		return store.APIToken{}, err
	}
	list, err := q.withSites(ctx, t.UserID, []store.APIToken{apiTokenFrom(t)})
	if err != nil {
		return store.APIToken{}, err
	}
	return list[0], nil
}

func (q queries) ListAPITokens(ctx context.Context, userID string) ([]store.APIToken, error) {
	rows, err := q.q.ListAPITokens(ctx, userID)
	list, err := mapRows(rows, err, apiTokenFrom)
	if err != nil {
		return nil, err
	}
	return q.withSites(ctx, userID, list)
}

func (q queries) CountAPITokens(ctx context.Context, userID string, now time.Time) (int64, error) {
	return one(q.q.CountAPITokens(ctx, db.CountAPITokensParams{UserID: userID, Now: toTime(now)}))
}

func (q queries) DeleteAPIToken(ctx context.Context, userID, id string) error {
	return affected(q.q.DeleteAPIToken(ctx, db.DeleteAPITokenParams{UserID: userID, ID: id}))
}

func (q queries) TouchAPIToken(ctx context.Context, id string, at time.Time) error {
	return affected(q.q.TouchAPIToken(ctx, db.TouchAPITokenParams{LastUsedAt: toNullTime(at), ID: id}))
}

func (q queries) DeleteExpiredAPITokens(ctx context.Context, now time.Time) error {
	return mapErr(q.q.DeleteExpiredAPITokens(ctx, toTime(now)))
}

// CLI logins

func (q queries) CreateCLILogin(ctx context.Context, l store.CLILogin) error {
	return mapErr(q.q.CreateCLILogin(ctx, db.CreateCLILoginParams{
		DeviceCodeHash: l.DeviceCodeHash, UserCode: l.UserCode, Name: l.Name, IpPrefix: l.IPPrefix,
		CreatedAt: toTime(l.CreatedAt), ExpiresAt: toTime(l.ExpiresAt),
	}))
}

func cliLoginFrom(l db.CliLogin) store.CLILogin {
	return store.CLILogin{
		DeviceCodeHash: l.DeviceCodeHash, UserCode: l.UserCode, Name: l.Name, IPPrefix: l.IpPrefix,
		CreatedAt: fromTime(l.CreatedAt), ExpiresAt: fromTime(l.ExpiresAt), LastPolledAt: fromNullTime(l.LastPolledAt),
		ApprovedBy: l.ApprovedBy.String, Scopes: splitList(l.Scopes), SiteIDs: splitList(l.SiteIds), AllSites: l.AllSites,
		Denied: l.Denied,
	}
}

func (q queries) GetCLILogin(ctx context.Context, deviceCodeHash []byte) (store.CLILogin, error) {
	l, err := one(q.q.GetCLILogin(ctx, deviceCodeHash))
	return cliLoginFrom(l), err
}

func (q queries) GetCLILoginByUserCode(ctx context.Context, userCode string) (store.CLILogin, error) {
	l, err := one(q.q.GetCLILoginByUserCode(ctx, userCode))
	return cliLoginFrom(l), err
}

func (q queries) SetCLILoginPolled(ctx context.Context, deviceCodeHash []byte, at, notAfter time.Time) error {
	return affected(q.q.SetCLILoginPolled(ctx, db.SetCLILoginPolledParams{
		PolledAt: toNullTime(at), DeviceCodeHash: deviceCodeHash, PolledBefore: toNullTime(notAfter),
	}))
}

func (q queries) ApproveCLILogin(ctx context.Context, l store.CLILogin, now time.Time) error {
	return affected(q.q.ApproveCLILogin(ctx, db.ApproveCLILoginParams{
		ApprovedBy: nullString(l.ApprovedBy), Scopes: strings.Join(l.Scopes, ","), SiteIds: strings.Join(l.SiteIDs, ","),
		AllSites: l.AllSites, UserCode: l.UserCode, Now: toTime(now),
	}))
}

func (q queries) DenyCLILogin(ctx context.Context, userCode string, now time.Time) error {
	return affected(q.q.DenyCLILogin(ctx, db.DenyCLILoginParams{UserCode: userCode, Now: toTime(now)}))
}

func (q queries) DeleteCLILogin(ctx context.Context, deviceCodeHash []byte) error {
	return affected(q.q.DeleteCLILogin(ctx, deviceCodeHash))
}

func (q queries) DeleteExpiredCLILogins(ctx context.Context, now time.Time) error {
	return mapErr(q.q.DeleteExpiredCLILogins(ctx, toTime(now)))
}

// Operations

func (q queries) DeleteAllSessions(ctx context.Context) error {
	return mapErr(q.q.DeleteAllSessions(ctx))
}
func (q queries) DeleteAllCeremonies(ctx context.Context) error {
	return mapErr(q.q.DeleteAllCeremonies(ctx))
}
func (q queries) DeleteAllCLILogins(ctx context.Context) error {
	return mapErr(q.q.DeleteAllCLILogins(ctx))
}
func (q queries) DeleteAllAPITokens(ctx context.Context) error {
	return mapErr(q.q.DeleteAllAPITokens(ctx))
}
func (q queries) DeleteAllRecoveryCodes(ctx context.Context) error {
	return mapErr(q.q.DeleteAllRecoveryCodes(ctx))
}
func (q queries) DeleteUnusedInvites(ctx context.Context) error {
	return mapErr(q.q.DeleteUnusedInvites(ctx))
}

func (q queries) ListUsers(ctx context.Context) ([]store.User, error) {
	rows, err := q.q.ListUsers(ctx)
	return mapRows(rows, err, userFrom)
}

func (q queries) ListBlobsPage(ctx context.Context, afterProjectID string, afterSHA []byte, limit int) ([]store.Blob, error) {
	if afterSHA == nil {
		afterSHA = []byte{}
	}
	rows, err := q.q.ListBlobsPage(ctx, db.ListBlobsPageParams{
		AfterProjectID: afterProjectID, AfterSha256: afterSHA, RowLimit: dbLimit(limit),
	})
	return mapRows(rows, err, blobFrom)
}

func (q queries) ListConfigurationHeads(ctx context.Context) ([]store.HeadRef, error) {
	rows, err := q.q.ListConfigurationHeads(ctx)
	return mapRows(rows, err, func(r db.ListConfigurationHeadsRow) store.HeadRef {
		return store.HeadRef{
			ConfigurationID: r.ID, ProjectID: r.ProjectID, Name: r.Name, RevisionID: r.RevisionID,
			RevisionProjectID: r.RevisionProjectID,
		}
	})
}

func (q queries) SumBlobSizesByProject(ctx context.Context) ([]store.ProjectBytes, error) {
	rows, err := q.q.SumBlobSizesByProject(ctx)
	return mapRows(rows, err, func(r db.SumBlobSizesByProjectRow) store.ProjectBytes {
		return store.ProjectBytes{ProjectID: r.ID, BytesUsed: r.BytesUsed, BlobBytes: r.BlobBytes}
	})
}

// Retention

func (q queries) ListRevisionMetaForRetention(ctx context.Context, projectID string) ([]store.RevisionMeta, error) {
	rows, err := q.q.ListRevisionMetaForRetention(ctx, projectID)
	return mapRows(rows, err, func(r db.ListRevisionMetaForRetentionRow) store.RevisionMeta {
		return store.RevisionMeta{
			ID: r.ID, ConfigurationID: r.ConfigurationID, BlobSHA256: r.BlobSha256, Kind: r.Kind,
			CreatedAt: fromTime(r.CreatedAt), Size: r.Size, Pruned: r.PrunedAt.Valid,
		}
	})
}

func (q queries) PruneBlob(ctx context.Context, projectID string, sha []byte, at time.Time) (bool, error) {
	n, err := q.q.PruneBlob(ctx, db.PruneBlobParams{PrunedAt: toNullTime(at), ProjectID: projectID, Sha256: sha})
	return n == 1, mapErr(err)
}

func (q queries) UnpruneBlob(ctx context.Context, b store.Blob) (bool, error) {
	n, err := q.q.UnpruneBlob(ctx, db.UnpruneBlobParams{Bytes: b.Bytes, ProjectID: b.ProjectID, Sha256: b.SHA256})
	return n == 1, mapErr(err)
}

func (q queries) ListProjectsPage(ctx context.Context, afterID string, limit int) ([]string, error) {
	ids, err := q.q.ListProjectsPage(ctx, db.ListProjectsPageParams{AfterID: afterID, RowLimit: dbLimit(limit)})
	return ids, mapErr(err)
}

func (q queries) ListPurgeableProjects(ctx context.Context, deletedBefore time.Time, limit int) ([]string, error) {
	ids, err := q.q.ListPurgeableProjects(ctx, db.ListPurgeableProjectsParams{
		DeletedBefore: toNullTime(deletedBefore), RowLimit: dbLimit(limit),
	})
	return ids, mapErr(err)
}

func (q queries) PurgeProject(ctx context.Context, id string, deletedBefore time.Time) error {
	before := toNullTime(deletedBefore)
	// Children first: configurations name revisions, which name blobs.
	if err := q.q.PurgeProjectConfigurations(ctx, db.PurgeProjectConfigurationsParams{ProjectID: id, DeletedBefore: before}); err != nil {
		return mapErr(err)
	}
	if err := q.q.PurgeProjectRevisions(ctx, db.PurgeProjectRevisionsParams{ProjectID: id, DeletedBefore: before}); err != nil {
		return mapErr(err)
	}
	if err := q.q.PurgeProjectBlobs(ctx, db.PurgeProjectBlobsParams{ProjectID: id, DeletedBefore: before}); err != nil {
		return mapErr(err)
	}
	return affected(q.q.PurgeProject(ctx, db.PurgeProjectParams{ProjectID: id, DeletedBefore: before}))
}

// Asset garbage collection

func (q queries) ListLiveBlobsOfRevisionsSince(ctx context.Context, since time.Time) ([]store.Blob, error) {
	rows, err := q.q.ListLiveBlobsOfRevisionsSince(ctx, toTime(since))
	return mapRows(rows, err, blobFrom)
}

func (q queries) Setting(ctx context.Context, key, value string) (string, error) {
	if err := q.q.InsertSettingIfAbsent(ctx, db.InsertSettingIfAbsentParams{Key: key, Value: value}); err != nil {
		return "", mapErr(err)
	}
	return one(q.q.GetSetting(ctx, key))
}

func (q queries) DeleteSetting(ctx context.Context, key string) error {
	return mapErr(q.q.DeleteSetting(ctx, key))
}
