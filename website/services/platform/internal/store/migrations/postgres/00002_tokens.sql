-- API tokens (the CLI's and automation's credentials) and CLI device logins.

-- +goose Up
CREATE TABLE api_tokens (
    id           TEXT        NOT NULL PRIMARY KEY,
    user_id      TEXT        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name         TEXT        NOT NULL,
    secret_hash  BYTEA       NOT NULL,
    scopes       TEXT        NOT NULL,
    all_sites    BOOLEAN     NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL,
    expires_at   TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ
);
CREATE INDEX api_tokens_user ON api_tokens (user_id, created_at);

CREATE TABLE api_token_sites (
    token_id TEXT NOT NULL REFERENCES api_tokens (id) ON DELETE CASCADE,
    site_id  TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
    PRIMARY KEY (token_id, site_id)
);
CREATE INDEX api_token_sites_site ON api_token_sites (site_id);

-- A CLI login waits here between `pb login` and its approval in the editor.
-- The token is made when the CLI polls after the approval, so no secret is kept.
CREATE TABLE cli_logins (
    device_code_hash BYTEA       NOT NULL PRIMARY KEY,
    user_code        TEXT        NOT NULL UNIQUE,
    name             TEXT        NOT NULL,
    ip_prefix        TEXT        NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL,
    expires_at       TIMESTAMPTZ NOT NULL,
    last_polled_at   TIMESTAMPTZ,
    approved_by      TEXT        REFERENCES users (id) ON DELETE CASCADE,
    scopes           TEXT        NOT NULL,
    site_ids         TEXT        NOT NULL,
    all_sites        BOOLEAN     NOT NULL,
    denied           BOOLEAN     NOT NULL,
    token_id         TEXT
);
CREATE INDEX cli_logins_expires ON cli_logins (expires_at);

-- +goose Down
DROP TABLE cli_logins;
DROP TABLE api_token_sites;
DROP TABLE api_tokens;
