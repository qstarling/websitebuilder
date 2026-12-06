# Platform API

`pb-api` is the platform's account and project service. It has:

- accounts that sign in with passkeys (WebAuthn), recovery codes and sessions;
- sites with their owners and editors;
- projects whose site documents are kept as an append-only history of revisions, with named configurations
  (`main`, `draft`, …) pointing at their latest revision.

It is written in Go, as `website/website_overview` plans, and stores its data in SQLite (one node) or PostgreSQL.

```sh
cd website/services/platform
export PB_API_SECRET=$(openssl rand -hex 32)
go run ./cmd/pb-api migrate up                                 # create or update the database (sqlite:./pb-api.db)
go run ./cmd/pb-api serve -dev                                 # http://localhost:8791, for local development
go run ./cmd/pb-api serve -public-url https://builder.example.com -migrate
go run ./cmd/pb-api invite create -days 7                      # an invite code, for -signup invite
go run ./cmd/pb-api user disable alice                         # disable an account and end its sessions
```

## Configuration

Settings that are not secret are flags (`pb-api serve -h` lists them all):

| Flag | Default | |
| --- | --- | --- |
| `-addr` | `127.0.0.1:8791` | Address to listen on. |
| `-public-url` | (required; `http://localhost:<port>` with `-dev`) | The origin the editor and the API are reached at. Must be `https://`, except for localhost with `-dev`. |
| `-rp-id`, `-rp-name` | the public URL's host | The WebAuthn relying party. Passkeys are bound to the RP ID. |
| `-allow-origin` | | Another origin allowed to call the API and run passkey ceremonies, such as a development server (repeatable). |
| `-sites-url` | | Where published sites are served. See [Published sites](#published-sites). |
| `-signup` | `invite` | `open`, `invite` (needs an invite code) or `closed`. The first account is always allowed, and becomes the admin. |
| `-max-document-mb`, `-quota-mb`, `-max-projects` | 2, 500, 100 | The largest document, an account's storage, and the projects an account may own. |
| `-trusted-proxy` | | CIDRs of reverse proxies whose `X-Forwarded-For` is believed. |
| `-editor-dir`, `-assets-url`, `-host-url` | | Serve the built editor at `/`, its page with `<meta name="pb-api" content="/api/v1">` (replacing any a build wrote), which turns on the editor's accounts and sync. Its Content-Security-Policy lets it reach pb-assets and pb-host at those origins (any localhost port too with `-dev`). |
| `-migrate` | off | Apply pending migrations at start. Without it, `serve` refuses to start while any are pending. |
| `-dev` | off | Allow an `http://localhost` public URL, and the non-`Secure` `pb_session` cookie that needs. |
| `-allow-same-site-sites` | off | Let `-sites-url` share a registrable domain with `-public-url` (unsafe). |
| `-log-format`, `-log-level` | `json`, `info` | |

Secrets come only from the environment, so they never show in a process listing:

| Variable | |
| --- | --- |
| `PB_API_DATABASE_URL` | `sqlite:./pb-api.db` (default), or `postgres://user:password@host/db`. |
| `PB_API_SECRET` or `PB_API_SECRET_FILE` | 32 random bytes as hex or base64: the key of the CSRF tokens. |
| `PB_API_METRICS_TOKEN` | The bearer token `GET /metrics` needs. Unset, `/metrics` answers 404. |

## The API

Everything is JSON under `/api/v1`. Errors are `{"error": {"code": "kebab-case", "message": "…"}}`. Lists are
`{"items": [...], "nextCursor": "…"}`, newest first, with `?limit=` (default 50, at most 200) and `?cursor=`.

- **Session and sign-in**: `GET /session`, which answers 200 either way: the session, or `{"user": null,
  "signupMode": "open"|"invite"|"closed"}` when signed out (`open` while there is no account yet), so the editor
  learns whether to offer sign-up without a failed request; `POST /auth/register/begin|finish`, `/auth/login/begin|finish` (discoverable
  passkeys), `/auth/reauth/begin|finish`, `/auth/recover` and `/auth/logout`. Each ceremony's begin returns
  `{ceremonyId, options}`. The client passes `options` to `navigator.credentials`, then sends `{ceremonyId,
  credential}` to the finish.
- **Account**: `GET|PATCH /account`; `/account/passkeys` (list, `begin`/`finish` to add, rename, delete);
  `POST /account/recovery-codes`; `/account/sessions` (list, end one, or `DELETE ?others=1`).
- **Sites**: `GET|POST /sites`, `GET|DELETE /sites/{name}`, `PUT|DELETE /sites/{name}/members/{username}`.
- **Projects**:
  - `GET|POST /projects` and `GET|PATCH|DELETE /projects/{id}`;
  - `/projects/{id}/configurations[/{name}]`;
  - `GET …/configurations/{name}/document`, with `ETag: "rev_…"`;
  - `POST …/configurations/{name}/revisions` and `…/restore`;
  - `GET /projects/{id}/revisions[/{rid}[/document]]`.
- **Operations**: `GET /healthz`, `GET /readyz` (the database answers) and `GET /metrics` (Prometheus text, with
  `Authorization: Bearer $PB_API_METRICS_TOKEN`).

### Saving a document

A push sends `{"document": …, "kind": "autosave"|"checkpoint"|"import", "message": "…"}`. Its `If-Match` header
names the revision the change is based on, the `ETag` the client last read.

- If the configuration's head has moved on, the push is refused with `412 head-moved`, which says who moved it. Of
  two pushes from the same head, exactly one succeeds.
- Without `If-Match` the answer is `428 if-match-required`.
- An `Idempotency-Key` header makes a retry safe: the same key returns the first answer, even after the head has moved.
- Restoring an old revision adds a new revision with the old document. History is never rewritten: no query updates
  a revision, and a database trigger refuses it.

Documents are checked exactly as the editor checks them: the JSON schemas in `website/schema`, then
`packages/document`'s semantic checks, nothing stricter.

- A document is at most 2 MiB of valid UTF-8, nested at most 64 deep, and not compressed. A refused document gets
  `422 invalid-document`, listing up to 50 issues.
- Patterns and formats follow Ajv's JavaScript semantics. For example, `\s` also matches a non-breaking space, and a
  `date-time` may use a space instead of `T`.
- `website/testdata/documents` is a corpus that the Go tests and `packages/document/src/parity.test.ts` both run, so
  the two validators agree on every file.

The server stores the exact bytes it was sent, and serves them back.

## Security

- **Passkeys**:
  - no attestation; discoverable credentials with user verification required; ES256, EdDSA or RS256;
  - origins exactly the public URL and `-allow-origin`, and never in a cross-origin iframe;
  - a signature counter that goes backwards is logged and audited, not refused, because synced passkeys report 0.
- **Recovery**: ten codes like `abcd-efgh-ijkl-mnop` (80 bits each), stored hashed, each usable once. A code gives a
  session of at most an hour, which can only add a passkey, manage passkeys and recovery codes, or sign out.
- **Sessions**:
  - a `__Host-pb_session` cookie (HttpOnly, Secure, SameSite=Lax) holding a 256-bit token; the database keeps only
    its SHA-256;
  - a session ends after 7 days unused or 30 days in all, and gets a new ID at every sign-in and reauthentication;
  - adding or removing a passkey and new recovery codes need a passkey check within the last 15 minutes
    (`403 reauth-required`).
- **CSRF**: every unsafe request must come from an allowed `Origin`, with `Sec-Fetch-Site: same-origin` when the
  browser sends it, and must send its body as `application/json`. With a session cookie it also needs `X-PB-CSRF`,
  the `csrfToken` from `GET /session`.
- **Authorization** is in one place (`internal/authz`): every route declares who may use it, and a test fails if a
  route is missing from the authorization matrix.
  - A project is reached by its owner and its site's members; a site by its members.
  - Something you cannot see is `404`, never `403`.
- **Limits**:
  - sign-up 5 an hour per IP;
  - sign-in 30 a minute per IP, with at most 20 unfinished ceremonies;
  - recovery 5 per 15 minutes per username and 20 an hour per IP;
  - 600 requests a minute per account, and 120 pushes an hour per project.

  Each limit holds per node, in memory. Quotas: 100 projects, 10 sites, 20 configurations per project, 20 passkeys,
  500 MiB per owner.
- **Logs**: one JSON line per request (request ID, method, route pattern, status, duration, size and user ID), plus
  audit events. Headers, query strings and bodies are never logged; a test searches the logs of every endpoint for
  cookies, CSRF tokens and recovery codes.

### Published sites

A published site runs its author's scripts. On the editor's own site, its requests would count as same-site and get
past `SameSite=Lax`, and it could set cookies for the editor's domain. So `serve` refuses a `-sites-url` with the same
registrable domain (eTLD+1, by the public suffix list) as `-public-url`. Serve sites from a domain of their own, such
as `example-sites.net` for `builder.example.com`.

## Development

```sh
go test -race ./...                 # SQLite always; PostgreSQL when PB_API_TEST_POSTGRES_URL is set
PB_API_TEST_POSTGRES_URL='postgres://pb:pb@localhost:5432/pb?sslmode=disable' go test -race ./...
go generate ./...                   # after changing queries, migrations or website/schema
```

- PostgreSQL tests create a schema per test, and drop it after. They skip without `PB_API_TEST_POSTGRES_URL`, unless
  `PB_API_REQUIRE_POSTGRES=1`, as in CI.
- The queries are SQL, per dialect, in `internal/store/sqlitestore/queries.sql` and
  `internal/store/pgstore/queries.sql`; the migrations are in `internal/store/migrations/{sqlite,postgres}` (goose).
- `go generate` runs sqlc v1.31.1 to turn the queries into Go, copies the SQLite adapter to PostgreSQL's, and copies
  `website/schema/*.json` into `internal/docschema/schemas`. CI fails if any generated file differs.
- `internal/store/storetest` is the conformance suite both stores pass.
