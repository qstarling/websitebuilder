-- Domains a site is published at, beside its <site>.<sites domain> address.
-- Any number of accounts may claim a domain, each with its own TXT token, but
-- only one claim is verified at a time: a pending claim never blocks the
-- domain's owner (see site_domains_verified).

-- +goose Up
CREATE TABLE site_domains (
    id            TEXT        NOT NULL PRIMARY KEY,
    site_id       TEXT        NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
    domain        TEXT        NOT NULL,
    token         TEXT        NOT NULL,
    created_by    TEXT        NOT NULL REFERENCES users (id),
    created_at    TIMESTAMPTZ NOT NULL,
    verified_at   TIMESTAMPTZ,
    checked_at    TIMESTAMPTZ,
    failing_since TIMESTAMPTZ,
    lapsed_at     TIMESTAMPTZ,
    problem       TEXT,
    UNIQUE (site_id, domain)
);
CREATE UNIQUE INDEX site_domains_verified ON site_domains (domain) WHERE verified_at IS NOT NULL;
CREATE INDEX site_domains_recheck ON site_domains (verified_at, checked_at);

-- +goose Down
DROP TABLE site_domains;
