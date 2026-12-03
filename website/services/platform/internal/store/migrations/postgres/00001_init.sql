-- pb-api's first schema, for PostgreSQL. Objects are created unqualified, in
-- the first schema of the connection's search_path.

-- +goose Up
CREATE TABLE users (
    id              TEXT        NOT NULL PRIMARY KEY,
    username        TEXT        NOT NULL UNIQUE,
    display_name    TEXT        NOT NULL,
    webauthn_handle BYTEA       NOT NULL UNIQUE,
    is_admin        BOOLEAN     NOT NULL DEFAULT FALSE,
    quota_bytes     BIGINT      NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    disabled_at     TIMESTAMPTZ
);

CREATE TABLE credentials (
    id              BYTEA       NOT NULL PRIMARY KEY,
    user_id         TEXT        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    public_key      BYTEA       NOT NULL,
    sign_count      BIGINT      NOT NULL,
    aaguid          BYTEA       NOT NULL,
    transports      TEXT        NOT NULL,
    backup_eligible BOOLEAN     NOT NULL,
    backup_state    BOOLEAN     NOT NULL,
    attestation_fmt TEXT        NOT NULL,
    name            TEXT        NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    last_used_at    TIMESTAMPTZ
);
CREATE INDEX credentials_user ON credentials (user_id);

CREATE TABLE recovery_codes (
    id        TEXT        NOT NULL PRIMARY KEY,
    user_id   TEXT        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    code_hash BYTEA       NOT NULL,
    used_at   TIMESTAMPTZ
);
CREATE INDEX recovery_codes_user ON recovery_codes (user_id);

CREATE TABLE webauthn_ceremonies (
    id           TEXT        NOT NULL PRIMARY KEY,
    kind         TEXT        NOT NULL,
    user_id      TEXT        REFERENCES users (id) ON DELETE CASCADE,
    session_data BYTEA       NOT NULL,
    ip           TEXT        NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX webauthn_ceremonies_ip ON webauthn_ceremonies (ip, expires_at);

CREATE TABLE sessions (
    id_hash          BYTEA       NOT NULL PRIMARY KEY,
    user_id          TEXT        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at       TIMESTAMPTZ NOT NULL,
    last_seen_at     TIMESTAMPTZ NOT NULL,
    idle_expires_at  TIMESTAMPTZ NOT NULL,
    expires_at       TIMESTAMPTZ NOT NULL,
    authenticated_at TIMESTAMPTZ NOT NULL,
    recovery         BOOLEAN     NOT NULL,
    user_agent       TEXT        NOT NULL,
    ip_prefix        TEXT        NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE invites (
    code_hash  BYTEA       NOT NULL PRIMARY KEY,
    created_by TEXT        REFERENCES users (id) ON DELETE SET NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used_by    TEXT        REFERENCES users (id) ON DELETE SET NULL,
    used_at    TIMESTAMPTZ
);

CREATE TABLE sites (
    id         TEXT        NOT NULL PRIMARY KEY,
    name       TEXT        NOT NULL UNIQUE,
    created_by TEXT        NOT NULL REFERENCES users (id),
    created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE site_members (
    site_id TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role    TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
    PRIMARY KEY (site_id, user_id)
);
CREATE INDEX site_members_user ON site_members (user_id);

CREATE TABLE projects (
    id         TEXT        NOT NULL PRIMARY KEY,
    owner_id   TEXT        NOT NULL REFERENCES users (id),
    site_id    TEXT        REFERENCES sites (id) ON DELETE SET NULL,
    name       TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    deleted_at TIMESTAMPTZ,
    bytes_used BIGINT      NOT NULL DEFAULT 0
);
CREATE INDEX projects_owner ON projects (owner_id, created_at, id);
CREATE INDEX projects_site ON projects (site_id, created_at, id);

CREATE TABLE document_blobs (
    project_id TEXT   NOT NULL REFERENCES projects (id),
    sha256     BYTEA  NOT NULL,
    bytes      BYTEA  NOT NULL,
    size       BIGINT NOT NULL,
    PRIMARY KEY (project_id, sha256)
);

-- configuration_id has no foreign key: a revision keeps naming the
-- configuration it was pushed to after that configuration is deleted.
CREATE TABLE revisions (
    id               TEXT        NOT NULL PRIMARY KEY,
    project_id       TEXT        NOT NULL REFERENCES projects (id),
    parent_id        TEXT        REFERENCES revisions (id),
    configuration_id TEXT        NOT NULL,
    blob_sha256      BYTEA       NOT NULL,
    size             BIGINT      NOT NULL,
    schema_version   INTEGER     NOT NULL,
    author_id        TEXT        NOT NULL REFERENCES users (id),
    kind             TEXT        NOT NULL CHECK (kind IN ('autosave', 'checkpoint', 'restore', 'import')),
    message          TEXT        NOT NULL,
    restored_from    TEXT        REFERENCES revisions (id),
    idempotency_key  TEXT,
    created_at       TIMESTAMPTZ NOT NULL,
    FOREIGN KEY (project_id, blob_sha256) REFERENCES document_blobs (project_id, sha256),
    UNIQUE (project_id, idempotency_key)
);
CREATE INDEX revisions_project ON revisions (project_id, created_at, id);
CREATE INDEX revisions_configuration ON revisions (configuration_id, created_at, id);

-- Revisions are history: nothing may change one once written.
-- +goose StatementBegin
CREATE FUNCTION revisions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'revisions are append-only';
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER revisions_append_only BEFORE UPDATE ON revisions
    FOR EACH ROW EXECUTE FUNCTION revisions_append_only();

CREATE TABLE configurations (
    id          TEXT        NOT NULL PRIMARY KEY,
    project_id  TEXT        NOT NULL REFERENCES projects (id),
    name        TEXT        NOT NULL,
    revision_id TEXT        NOT NULL REFERENCES revisions (id),
    updated_by  TEXT        NOT NULL REFERENCES users (id),
    updated_at  TIMESTAMPTZ NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE audit_events (
    id         TEXT        NOT NULL PRIMARY KEY,
    user_id    TEXT,
    kind       TEXT        NOT NULL,
    target     TEXT        NOT NULL,
    ip_prefix  TEXT        NOT NULL,
    request_id TEXT        NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX audit_events_user ON audit_events (user_id, created_at);

-- +goose Down
DROP TABLE audit_events;
DROP TABLE configurations;
DROP TRIGGER revisions_append_only ON revisions;
DROP FUNCTION revisions_append_only();
DROP TABLE revisions;
DROP TABLE document_blobs;
DROP TABLE projects;
DROP TABLE site_members;
DROP TABLE sites;
DROP TABLE invites;
DROP TABLE sessions;
DROP TABLE webauthn_ceremonies;
DROP TABLE recovery_codes;
DROP TABLE credentials;
DROP TABLE users;
