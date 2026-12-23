-- Queries for PostgreSQL; sqlitestore/queries.sql has the same ones for SQLite.

-- name: CreateUser :exec
INSERT INTO users (id, username, display_name, webauthn_handle, is_admin, quota_bytes, created_at, disabled_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8);

-- name: GetUser :one
SELECT * FROM users WHERE id = $1;

-- name: GetUserByUsername :one
SELECT * FROM users WHERE username = $1;

-- name: GetUserByHandle :one
SELECT * FROM users WHERE webauthn_handle = $1;

-- name: CountUsers :one
SELECT COUNT(*) FROM users;

-- name: UpdateUserDisplayName :execrows
UPDATE users SET display_name = $1 WHERE id = $2;

-- name: DisableUser :execrows
UPDATE users SET disabled_at = $1 WHERE id = $2;

-- name: CreateCredential :exec
INSERT INTO credentials (id, user_id, public_key, sign_count, aaguid, transports, backup_eligible, backup_state,
                         attestation_fmt, name, created_at, last_used_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12);

-- name: GetCredential :one
SELECT * FROM credentials WHERE id = $1;

-- name: ListCredentials :many
SELECT * FROM credentials WHERE user_id = $1 ORDER BY created_at, id;

-- name: CountCredentials :one
SELECT COUNT(*) FROM credentials WHERE user_id = $1;

-- name: UpdateCredentialUse :execrows
UPDATE credentials SET sign_count = $1, backup_state = $2, last_used_at = $3 WHERE id = $4;

-- name: RenameCredential :execrows
UPDATE credentials SET name = $1 WHERE user_id = $2 AND id = $3;

-- name: DeleteCredential :execrows
DELETE FROM credentials WHERE user_id = $1 AND id = $2;

-- name: CreateRecoveryCode :exec
INSERT INTO recovery_codes (id, user_id, code_hash, used_at) VALUES ($1, $2, $3, $4);

-- name: ListUnusedRecoveryCodes :many
SELECT * FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL ORDER BY id;

-- name: UseRecoveryCode :execrows
UPDATE recovery_codes SET used_at = $1 WHERE id = $2 AND used_at IS NULL;

-- name: DeleteRecoveryCodes :exec
DELETE FROM recovery_codes WHERE user_id = $1;

-- name: CreateCeremony :exec
INSERT INTO webauthn_ceremonies (id, kind, user_id, session_data, ip, expires_at) VALUES ($1, $2, $3, $4, $5, $6);

-- name: TakeCeremony :one
DELETE FROM webauthn_ceremonies WHERE id = $1 RETURNING *;

-- name: CountOpenCeremonies :one
SELECT COUNT(*) FROM webauthn_ceremonies WHERE ip = $1 AND expires_at > $2;

-- name: DeleteExpiredCeremonies :exec
DELETE FROM webauthn_ceremonies WHERE expires_at <= $1;

-- name: CreateSession :exec
INSERT INTO sessions (id_hash, user_id, created_at, last_seen_at, idle_expires_at, expires_at, authenticated_at,
                      recovery, user_agent, ip_prefix)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);

-- name: GetSession :one
SELECT * FROM sessions WHERE id_hash = $1;

-- name: TouchSession :execrows
UPDATE sessions SET last_seen_at = $1, idle_expires_at = $2 WHERE id_hash = $3;

-- name: ListSessions :many
SELECT * FROM sessions
WHERE user_id = sqlc.arg(user_id) AND idle_expires_at > sqlc.arg(now) AND expires_at > sqlc.arg(now)
ORDER BY created_at DESC, id_hash;

-- name: DeleteSession :exec
DELETE FROM sessions WHERE id_hash = $1;

-- name: DeleteUserSessions :exec
DELETE FROM sessions WHERE user_id = $1;

-- name: DeleteOtherSessions :exec
DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2;

-- name: DeleteExpiredSessions :exec
DELETE FROM sessions WHERE idle_expires_at <= sqlc.arg(now) OR expires_at <= sqlc.arg(now);

-- name: CreateInvite :exec
INSERT INTO invites (code_hash, created_by, expires_at, used_by, used_at) VALUES ($1, $2, $3, $4, $5);

-- name: GetInvite :one
SELECT * FROM invites WHERE code_hash = $1;

-- name: UseInvite :execrows
UPDATE invites SET used_by = sqlc.arg(used_by), used_at = sqlc.arg(now)
WHERE code_hash = sqlc.arg(code_hash) AND used_at IS NULL AND expires_at > sqlc.arg(now);

-- name: CreateSite :exec
INSERT INTO sites (id, name, created_by, created_at) VALUES ($1, $2, $3, $4);

-- name: GetSite :one
SELECT * FROM sites WHERE id = $1;

-- name: GetSiteByName :one
SELECT * FROM sites WHERE name = $1;

-- name: ListSitesForUser :many
SELECT s.id, s.name, s.created_by, s.created_at, m.role
FROM sites s JOIN site_members m ON m.site_id = s.id
WHERE m.user_id = $1
ORDER BY s.name;

-- name: CountSitesCreatedBy :one
SELECT COUNT(*) FROM sites WHERE created_by = $1;

-- name: DeleteSite :execrows
DELETE FROM sites WHERE id = $1;

-- name: PutSiteMember :exec
INSERT INTO site_members (site_id, user_id, role) VALUES ($1, $2, $3)
ON CONFLICT (site_id, user_id) DO UPDATE SET role = excluded.role;

-- name: GetSiteRole :one
SELECT role FROM site_members WHERE site_id = $1 AND user_id = $2;

-- name: ListSiteMembers :many
SELECT m.site_id, m.user_id, u.username, m.role
FROM site_members m JOIN users u ON u.id = m.user_id
WHERE m.site_id = $1
ORDER BY u.username;

-- name: CountSiteOwners :one
SELECT COUNT(*) FROM site_members WHERE site_id = $1 AND role = 'owner';

-- name: DeleteSiteMember :execrows
DELETE FROM site_members WHERE site_id = $1 AND user_id = $2;

-- name: CreateProject :exec
INSERT INTO projects (id, owner_id, site_id, name, created_at, updated_at, deleted_at, bytes_used)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8);

-- name: GetProject :one
SELECT * FROM projects WHERE id = $1 AND deleted_at IS NULL;

-- name: ListProjectsForUser :many
SELECT p.id, p.owner_id, p.site_id, p.name, p.created_at, p.updated_at, p.deleted_at, p.bytes_used,
       CAST(COALESCE((SELECT json_agg(json_build_object('name', c.name, 'revisionId', c.revision_id, 'updatedAt', c.updated_at))
                FROM configurations c WHERE c.project_id = p.id), '[]') AS TEXT) AS configurations
FROM projects p
WHERE p.deleted_at IS NULL
  AND (p.owner_id = sqlc.arg(user_id)
       OR p.site_id IN (SELECT m.site_id FROM site_members m WHERE m.user_id = sqlc.arg(user_id)))
  AND (p.created_at < sqlc.arg(before_created_at)
       OR (p.created_at = sqlc.arg(before_created_at) AND p.id < sqlc.arg(before_id)))
ORDER BY p.created_at DESC, p.id DESC
LIMIT sqlc.arg(row_limit);

-- name: CountOwnedProjects :one
SELECT COUNT(*) FROM projects WHERE owner_id = $1 AND deleted_at IS NULL;

-- name: SumOwnedBytes :one
SELECT CAST(COALESCE(SUM(bytes_used), 0) AS BIGINT) FROM projects WHERE owner_id = $1;

-- Each update of a project sets only what it changes, so concurrent ones
-- (a push touching updated_at, a rename, the owner moving it out of a site)
-- never write back each other's stale values.

-- name: TouchProject :execrows
UPDATE projects SET updated_at = $1 WHERE id = $2 AND deleted_at IS NULL;

-- name: RenameProject :execrows
UPDATE projects SET name = $1, updated_at = $2 WHERE id = $3 AND deleted_at IS NULL;

-- name: MoveProject :execrows
UPDATE projects SET site_id = $1, updated_at = $2 WHERE id = $3 AND deleted_at IS NULL;

-- name: DeleteProject :execrows
UPDATE projects SET deleted_at = $1 WHERE id = $2 AND deleted_at IS NULL;

-- name: GetDeletedProject :one
SELECT * FROM projects WHERE id = $1 AND deleted_at IS NOT NULL;

-- name: ListDeletedProjects :many
SELECT * FROM projects
WHERE owner_id = sqlc.arg(owner_id) AND deleted_at IS NOT NULL
  AND (deleted_at < sqlc.arg(before_deleted_at)
       OR (deleted_at = sqlc.arg(before_deleted_at) AND id < sqlc.arg(before_id)))
ORDER BY deleted_at DESC, id DESC
LIMIT sqlc.arg(row_limit);

-- name: RestoreProject :execrows
UPDATE projects SET deleted_at = NULL, site_id = $1, updated_at = $2 WHERE id = $3 AND deleted_at IS NOT NULL;

-- name: AddProjectBytes :execrows
UPDATE projects SET bytes_used = bytes_used + $1 WHERE id = $2;

-- name: PutBlob :execrows
INSERT INTO document_blobs (project_id, sha256, bytes, size) VALUES ($1, $2, $3, $4)
ON CONFLICT (project_id, sha256) DO NOTHING;

-- name: GetBlob :one
SELECT * FROM document_blobs WHERE project_id = $1 AND sha256 = $2;

-- name: CreateRevision :exec
INSERT INTO revisions (id, project_id, parent_id, configuration_id, blob_sha256, size, schema_version, author_id, kind,
                       message, restored_from, idempotency_key, created_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13);

-- A revision is read with its blob's pruned_at: pruned, its document is gone.

-- name: GetRevision :one
SELECT sqlc.embed(r), b.pruned_at
FROM revisions r JOIN document_blobs b ON b.project_id = r.project_id AND b.sha256 = r.blob_sha256
WHERE r.project_id = $1 AND r.id = $2;

-- name: GetRevisionByIdempotencyKey :one
SELECT * FROM revisions WHERE project_id = $1 AND idempotency_key = $2;

-- name: GetCreationByIdempotencyKey :one
SELECT r.* FROM revisions r JOIN projects p ON p.id = r.project_id
WHERE p.owner_id = $1 AND r.idempotency_key = $2 AND r.parent_id IS NULL;

-- name: ListRevisions :many
SELECT sqlc.embed(r), b.pruned_at
FROM revisions r JOIN document_blobs b ON b.project_id = r.project_id AND b.sha256 = r.blob_sha256
WHERE r.project_id = sqlc.arg(project_id)
  AND (sqlc.arg(configuration_id)::text = '' OR r.configuration_id = sqlc.arg(configuration_id))
  AND (r.created_at < sqlc.arg(before_created_at)
       OR (r.created_at = sqlc.arg(before_created_at) AND r.id < sqlc.arg(before_id)))
ORDER BY r.created_at DESC, r.id DESC
LIMIT sqlc.arg(row_limit);

-- name: CreateConfiguration :exec
INSERT INTO configurations (id, project_id, name, revision_id, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6);

-- name: GetConfiguration :one
SELECT * FROM configurations WHERE project_id = $1 AND name = $2;

-- name: ListConfigurations :many
SELECT * FROM configurations WHERE project_id = $1 ORDER BY name;

-- name: CountConfigurations :one
SELECT COUNT(*) FROM configurations WHERE project_id = $1;

-- name: AdvanceConfiguration :execrows
UPDATE configurations SET revision_id = sqlc.arg(to_revision), updated_by = sqlc.arg(updated_by),
                          updated_at = sqlc.arg(updated_at)
WHERE id = sqlc.arg(id) AND revision_id = sqlc.arg(from_revision);

-- name: RenameConfiguration :execrows
UPDATE configurations SET name = $1, updated_at = $2 WHERE id = $3;

-- name: DeleteConfiguration :execrows
DELETE FROM configurations WHERE id = $1;

-- name: CreateAuditEvent :exec
INSERT INTO audit_events (id, user_id, kind, target, ip_prefix, request_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7);

-- name: ListAuditEventsOfKindSince :many
SELECT * FROM audit_events WHERE kind = sqlc.arg(kind) AND created_at >= sqlc.arg(since) ORDER BY created_at, id;

-- name: LockKey :exec
-- Held until the transaction ends: transactions that lock the same key run
-- one at a time. The key is hashed to the lock's 64-bit number.
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(key)::text, 0));

-- name: LockSchemaKey :exec
-- LockKey for this schema's database alone: two pb-api databases in one
-- PostgreSQL server, or two tests, do not wait for each other.
SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || sqlc.arg(key)::text, 0));

-- name: LockSchemaKeyShared :exec
-- LockSchemaKey shared: held with others that lock the key shared, never
-- with one that locks it alone.
SELECT pg_advisory_xact_lock_shared(hashtextextended(current_schema() || ':' || sqlc.arg(key)::text, 0));

-- name: LockSchemaKeySession :exec
-- LockSchemaKey held by the connection, across its transactions, until
-- UnlockSchemaKeySession or the connection ends.
SELECT pg_advisory_lock(hashtextextended(current_schema() || ':' || sqlc.arg(key)::text, 0));

-- name: UnlockSchemaKeySession :exec
SELECT pg_advisory_unlock(hashtextextended(current_schema() || ':' || sqlc.arg(key)::text, 0));

-- name: CreateAPIToken :exec
INSERT INTO api_tokens (id, user_id, name, secret_hash, scopes, all_sites, created_at, expires_at, last_used_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);

-- name: AddAPITokenSite :exec
INSERT INTO api_token_sites (token_id, site_id) VALUES ($1, $2);

-- name: GetAPIToken :one
SELECT * FROM api_tokens WHERE id = $1;

-- name: ListAPITokens :many
SELECT * FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC, id DESC;

-- name: ListAPITokenSites :many
SELECT ts.token_id, s.id, s.name
FROM api_token_sites ts JOIN sites s ON s.id = ts.site_id JOIN api_tokens t ON t.id = ts.token_id
WHERE t.user_id = $1
ORDER BY s.name;

-- name: CountAPITokens :one
SELECT COUNT(*) FROM api_tokens WHERE user_id = sqlc.arg(user_id) AND expires_at > sqlc.arg(now);

-- name: DeleteAPIToken :execrows
DELETE FROM api_tokens WHERE user_id = $1 AND id = $2;

-- name: TouchAPIToken :execrows
UPDATE api_tokens SET last_used_at = $1 WHERE id = $2;

-- name: DeleteExpiredAPITokens :exec
DELETE FROM api_tokens WHERE expires_at <= $1;

-- name: CreateCLILogin :exec
INSERT INTO cli_logins (device_code_hash, user_code, name, ip_prefix, created_at, expires_at, last_polled_at, approved_by,
                        scopes, site_ids, all_sites, denied, token_id)
VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, '', '', FALSE, FALSE, NULL);

-- name: GetCLILogin :one
SELECT * FROM cli_logins WHERE device_code_hash = $1;

-- name: GetCLILoginByUserCode :one
SELECT * FROM cli_logins WHERE user_code = $1;

-- name: SetCLILoginPolled :execrows
UPDATE cli_logins SET last_polled_at = sqlc.arg(polled_at)
WHERE device_code_hash = sqlc.arg(device_code_hash)
  AND (last_polled_at IS NULL OR last_polled_at <= sqlc.arg(polled_before));

-- name: ApproveCLILogin :execrows
UPDATE cli_logins SET approved_by = sqlc.arg(approved_by), scopes = sqlc.arg(scopes), site_ids = sqlc.arg(site_ids),
                      all_sites = sqlc.arg(all_sites)
WHERE user_code = sqlc.arg(user_code) AND approved_by IS NULL AND NOT denied AND expires_at > sqlc.arg(now);

-- name: DenyCLILogin :execrows
UPDATE cli_logins SET denied = TRUE
WHERE user_code = sqlc.arg(user_code) AND approved_by IS NULL AND NOT denied AND expires_at > sqlc.arg(now);

-- name: DeleteCLILogin :execrows
DELETE FROM cli_logins WHERE device_code_hash = $1;

-- name: DeleteExpiredCLILogins :exec
DELETE FROM cli_logins WHERE expires_at <= $1;

-- Site domains.

-- name: CreateSiteDomain :exec
INSERT INTO site_domains (id, site_id, domain, token, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6);

-- name: ListSiteDomains :many
SELECT * FROM site_domains WHERE site_id = $1 ORDER BY created_at, domain;

-- name: GetSiteDomain :one
SELECT * FROM site_domains WHERE site_id = $1 AND domain = $2;

-- name: GetVerifiedSiteDomain :one
SELECT * FROM site_domains WHERE domain = $1 AND verified_at IS NOT NULL;

-- name: CountSiteDomains :one
SELECT COUNT(*) FROM site_domains WHERE site_id = $1;

-- name: DeleteSiteDomain :execrows
DELETE FROM site_domains WHERE site_id = $1 AND domain = $2;

-- name: SetSiteDomainChecked :execrows
UPDATE site_domains SET checked_at = sqlc.arg(checked_at)
WHERE id = sqlc.arg(id) AND (checked_at IS NULL OR checked_at <= sqlc.arg(checked_before));

-- name: MarkSiteDomainVerified :execrows
UPDATE site_domains SET verified_at = COALESCE(verified_at, sqlc.arg(now)), failing_since = NULL, lapsed_at = NULL, problem = NULL
WHERE id = sqlc.arg(id) AND checked_at = sqlc.arg(now);

-- name: MarkSiteDomainProblem :execrows
UPDATE site_domains SET failing_since = COALESCE(failing_since, sqlc.narg(failing_since)), problem = sqlc.arg(problem)
WHERE id = sqlc.arg(id) AND checked_at = sqlc.arg(now);

-- name: LapseSiteDomain :execrows
UPDATE site_domains SET verified_at = NULL, lapsed_at = sqlc.arg(now)
WHERE id = sqlc.arg(id) AND checked_at = sqlc.arg(now) AND verified_at IS NOT NULL AND failing_since <= sqlc.arg(failing_before);

-- name: ListDomainsToRecheck :many
SELECT * FROM site_domains
WHERE verified_at IS NOT NULL AND (checked_at IS NULL OR checked_at < sqlc.arg(checked_before))
ORDER BY checked_at, id
LIMIT sqlc.arg(row_limit);

-- name: DeleteStalePendingDomains :exec
DELETE FROM site_domains WHERE verified_at IS NULL AND lapsed_at IS NULL AND created_at < $1;

-- name: ListVerifiedDomainMap :many
SELECT d.domain, s.name AS site
FROM site_domains d JOIN sites s ON s.id = d.site_id
WHERE d.verified_at IS NOT NULL
ORDER BY s.name, d.verified_at, d.domain;

-- Operations: restoring a backup, and checking a database.

-- name: DeleteAllSessions :exec
DELETE FROM sessions;

-- name: DeleteAllCeremonies :exec
DELETE FROM webauthn_ceremonies;

-- name: DeleteAllCLILogins :exec
DELETE FROM cli_logins;

-- name: DeleteAllAPITokens :exec
DELETE FROM api_tokens;

-- name: DeleteAllRecoveryCodes :exec
DELETE FROM recovery_codes;

-- name: DeleteUnusedInvites :exec
DELETE FROM invites WHERE used_at IS NULL;

-- name: ListUsers :many
SELECT * FROM users ORDER BY username;

-- name: ListBlobsPage :many
SELECT * FROM document_blobs
WHERE project_id > sqlc.arg(after_project_id)
   OR (project_id = sqlc.arg(after_project_id) AND sha256 > sqlc.arg(after_sha256))
ORDER BY project_id, sha256
LIMIT sqlc.arg(row_limit);

-- name: ListLiveBlobsOfRevisionsSince :many
SELECT DISTINCT b.* FROM revisions r
JOIN document_blobs b ON b.project_id = r.project_id AND b.sha256 = r.blob_sha256
WHERE r.created_at >= sqlc.arg(since) AND b.pruned_at IS NULL
ORDER BY b.project_id, b.sha256;

-- name: ListConfigurationHeads :many
SELECT c.id, c.project_id, c.name, c.revision_id, CAST(COALESCE(r.project_id, '') AS TEXT) AS revision_project_id
FROM configurations c LEFT JOIN revisions r ON r.id = c.revision_id
ORDER BY c.id;

-- name: SumBlobSizesByProject :many
SELECT p.id, p.bytes_used, CAST(COALESCE(SUM(b.size), 0) AS BIGINT) AS blob_bytes
FROM projects p LEFT JOIN document_blobs b ON b.project_id = p.id AND b.pruned_at IS NULL
GROUP BY p.id, p.bytes_used
ORDER BY p.id;

-- Retention: pruning old autosaves' documents, and purging deleted projects.

-- name: ListRevisionMetaForRetention :many
SELECT r.id, r.configuration_id, r.blob_sha256, r.kind, r.created_at, b.size, b.pruned_at
FROM revisions r JOIN document_blobs b ON b.project_id = r.project_id AND b.sha256 = r.blob_sha256
WHERE r.project_id = $1;

-- name: PruneBlob :execrows
UPDATE document_blobs SET bytes = ''::bytea, pruned_at = sqlc.arg(pruned_at)
WHERE project_id = sqlc.arg(project_id) AND sha256 = sqlc.arg(sha256) AND pruned_at IS NULL;

-- name: UnpruneBlob :execrows
UPDATE document_blobs SET bytes = sqlc.arg(bytes), pruned_at = NULL
WHERE project_id = sqlc.arg(project_id) AND sha256 = sqlc.arg(sha256) AND pruned_at IS NOT NULL;

-- name: ListProjectsPage :many
SELECT id FROM projects WHERE id > sqlc.arg(after_id) ORDER BY id LIMIT sqlc.arg(row_limit);

-- name: ListPurgeableProjects :many
SELECT id FROM projects WHERE deleted_at < sqlc.arg(deleted_before) ORDER BY id LIMIT sqlc.arg(row_limit);

-- Each purge statement removes rows only of a project deleted before
-- deleted_before, so a purge of any other project changes nothing.

-- name: PurgeProjectConfigurations :exec
DELETE FROM configurations
WHERE project_id IN (SELECT p.id FROM projects p WHERE p.id = sqlc.arg(project_id) AND p.deleted_at < sqlc.arg(deleted_before));

-- name: PurgeProjectRevisions :exec
DELETE FROM revisions
WHERE project_id IN (SELECT p.id FROM projects p WHERE p.id = sqlc.arg(project_id) AND p.deleted_at < sqlc.arg(deleted_before));

-- name: PurgeProjectBlobs :exec
DELETE FROM document_blobs
WHERE project_id IN (SELECT p.id FROM projects p WHERE p.id = sqlc.arg(project_id) AND p.deleted_at < sqlc.arg(deleted_before));

-- name: PurgeProject :execrows
DELETE FROM projects WHERE id = sqlc.arg(project_id) AND deleted_at < sqlc.arg(deleted_before);

-- name: InsertSettingIfAbsent :exec
INSERT INTO settings (key, value) VALUES (sqlc.arg(key), sqlc.arg(value)) ON CONFLICT (key) DO NOTHING;

-- name: GetSetting :one
SELECT value FROM settings WHERE key = sqlc.arg(key);

-- name: DeleteSetting :exec
DELETE FROM settings WHERE key = sqlc.arg(key);
