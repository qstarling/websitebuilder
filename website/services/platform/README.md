# Platform API

`pb-api` is the platform's account and project service. It has:

- accounts that sign in with passkeys (WebAuthn), recovery codes and sessions;
- sites with their owners and editors, and the custom domains they are published at;
- projects whose site documents are kept as an append-only history of revisions, with named configurations
  (`main`, `draft`, …) pointing at their latest revision;
- API tokens for the CLI and automation, with a device login for `pb login`;
- short-lived, signed deploy and upload tokens, which pb-host and pb-assets check with pb-api's public key alone.

It is written in Go, as `website/website_overview` plans, and stores its data in SQLite (one node) or PostgreSQL.

```sh
cd website/services/platform
export PB_API_SECRET=$(openssl rand -hex 32)
go run ./cmd/pb-api migrate up                                 # create or update the database (sqlite:./pb-api.db)
go run ./cmd/pb-api serve -dev                                 # http://localhost:8791, for local development
go run ./cmd/pb-api serve -public-url https://builder.example.com -migrate
go run ./cmd/pb-api invite create -days 7                      # an invite code, for -signup invite
go run ./cmd/pb-api user disable alice                         # disable an account and end its sessions
go run ./cmd/pb-api user recovery-codes alice                  # print new recovery codes (an account with no passkey)
go run ./cmd/pb-api keys generate -out signing.pem > keys.json # the token signing key, and its public key list
                                                               # (-if-missing: keep the key already there)
go run ./cmd/pb-api keys public -out keys.json old.pem signing.pem # the public key list of several signing keys
go run ./cmd/pb-api site claim -name blog -owner alice         # a site already on pb-host, owned by alice here
go run ./cmd/pb-api backup -out backups/$(date +%F).db         # a consistent copy of the SQLite database, mode 0600
go run ./cmd/pb-api restore -from backups/2026-12-01.db -force # with pb-api stopped; ends restored credentials, lists users to review
go run ./cmd/pb-api check                                      # check the database (SQLite or PostgreSQL)
go run ./cmd/pb-api check -after-restore                       # after pg_restore: end restored credentials, review, check
go run ./cmd/pb-api retention run -dry-run                     # what retention would prune and purge now
go run ./cmd/pb-api assets gc -out live.json                   # the assets every kept document uses, as pb-assets is sent them
go run ./cmd/pb-load -url https://staging.example.com -users 20 # an editor-like load test, see OPERATIONS.md#capacity
go run ./cmd/pb-api version -json                              # the build's version, commit, date and Go version
go run ./cmd/pb-api health -addr 127.0.0.1:8791                # exit 0 if the pb-api there answers /healthz
```

Releases ship pb-api and pb-load as binaries and as an image ([RELEASING.md](../../RELEASING.md)). Deploying them,
backups, restores, retention, monitoring, upgrades and capacity are in [OPERATIONS.md](OPERATIONS.md).

## Configuration

Settings that are not secret are flags (`pb-api serve -h` lists them all):

| Flag | Default | |
| --- | --- | --- |
| `-addr` | `127.0.0.1:8791` | Address to listen on. |
| `-public-url` | (required; `http://localhost:<port>` with `-dev`) | The origin the editor and the API are reached at. Must be `https://`, except for localhost with `-dev`. |
| `-rp-id`, `-rp-name` | the public URL's host | The WebAuthn relying party. Passkeys are bound to the RP ID. |
| `-allow-origin` | | Another origin allowed to call the API and run passkey ceremonies, such as a development server (repeatable). |
| `-sites-url` | | Where published sites are served. See [Published sites](#published-sites). Custom domains need it: without it their routes answer `503 not-configured`. |
| `-dns-resolver` | the system's | The DNS server (`host:port`) that custom-domain checks ask for TXT records. See [Custom domains](#custom-domains). |
| `-domain-cname`, `-domain-address` | | What owners are told to point a custom domain at: a host for a CNAME, and IP addresses for an apex's A or AAAA records (`-domain-address` is repeatable). Shown only; pb-api does not check these records. |
| `-signup` | `invite` | `open`, `invite` (needs an invite code) or `closed`. The first account is always allowed, and becomes the admin. |
| `-max-document-mb`, `-quota-mb`, `-max-projects` | 2, 500, 100 | The largest document, an account's storage, and the projects an account may own. |
| `-limit` | | A rate limit, `<bucket>=<N>/<s\|m\|h>`, such as `project-push=720/h` (repeatable). The buckets and their defaults are under [Security](#security) and in [OPERATIONS.md](OPERATIONS.md#configure); an unknown or repeated bucket is refused. |
| `-retention`, `-retain-all`, `-retain-daily`, `-purge-deleted-after` | `on`, `14d`, `180d`, `30d` | Prune old autosaves' documents and purge deleted projects; see [OPERATIONS.md](OPERATIONS.md#retention). Durations take a `d` suffix; `0` keeps forever. |
| `-assets-gc`, `-assets-gc-every` | `dry-run`, `24h` | Send pb-assets the assets still in use, so it collects the rest: `off`, `dry-run` (pb-assets only reports) or `on`. See [OPERATIONS.md](OPERATIONS.md#asset-garbage-collection). |
| `-assets-gc-assets-url`, `-assets-gc-host-url` | `-assets-url`, `-host-url` | pb-assets' and pb-host's addresses as pb-api reaches them, such as `http://pb-assets:8787` on an internal network. |
| `-db-max-conns` | 20 | The most connections to PostgreSQL, per node. |
| `-trusted-proxy` | | CIDRs of reverse proxies whose `X-Forwarded-For` is believed. |
| `-editor-dir`, `-assets-url`, `-host-url` | | Serve the built editor at `/`, its page with `<meta name="pb-api" content="/api/v1">` (replacing any a build wrote), which turns on the editor's accounts and sync. Its Content-Security-Policy lets it reach pb-assets and pb-host at those origins (any localhost port too with `-dev`). `-host-url` and `-assets-url` are also returned with deploy and upload tokens: without them (or a signing key) those endpoints answer `503 not-configured`. They must be https, but for localhost with `-dev`. |
| `-publish-keys` | | A JSON public key list (`pb-api keys public old.pem`) that `GET /api/v1/deploy-keys` lists after the active signing key's: the retiring or next key of a rotation. It may not hold the active key, and each kid must be its key's. |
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
| `PB_API_HOST_TOKEN` | The bearer token pb-host reads the custom-domain map with (`GET /api/v1/host/domains`), and pb-api reads pb-host's linked files with (pb-host's `PB_HOST_DOMAINS_TOKEN`). Unset, the map answers 404. |
| `PB_API_SIGNING_KEY_FILE` | The Ed25519 key (PKCS #8 PEM) that signs deploy and upload tokens, from `pb-api keys generate`, which writes it with mode 0600 and prints the public key list for pb-host and pb-assets. Unset, no such tokens are issued. |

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
- **Sites**: `GET|POST /sites`, `GET|DELETE /sites/{name}` (the detail lists the members), `PUT|DELETE
  /sites/{name}/members/{username}` (owners; `PUT` of a username with no account is `404 unknown-user`, apart from
  the site's own `404 not-found`), and `POST /sites/{name}/leave` (any member) → `204`. A site keeps an owner:
  demoting, removing or the leaving of its last one is `409 last-owner`.
- **Custom domains** (see [Custom domains](#custom-domains)): `GET /sites/{name}/domains` (members) →
  `{items: [domain]}`; `POST /sites/{name}/domains {domain}` (owners) → `201 domain`, or `400 bad-request`, `422
  domain-not-allowed`, `409 domain-taken` (this site has it), `409 domain-in-use` (another site is verified for it),
  `403 quota-exceeded`; `POST /sites/{name}/domains/{domain}/verify` (owners) checks the TXT record now → `200
  domain`, `409 domain-in-use`, or `429 checked-recently` within 10 s of the last check; `DELETE
  /sites/{name}/domains/{domain}` (owners) → `204`. `{domain}` in a path is the A-label. A domain is `{domain,
  displayDomain, status: "pending"|"verified"|"lapsed", primary, txt: {name, value}, target: {cname?, addresses?},
  createdAt, verifiedAt, checkedAt, failingSince, lapsedAt, problem}`, where `problem` is null, `txt-missing`,
  `txt-mismatch` or `dns-unavailable`.
- **Host**: `GET /host/domains`, with `Authorization: Bearer $PB_API_HOST_TOKEN`: every verified domain and its
  site, `{items: [{domain, site}]}`, each site's primary domain first, with a strong `ETag` (`304` for a matching
  `If-None-Match`). pb-host polls it.
- **Projects**:
  - `GET|POST /projects` and `GET|PATCH|DELETE /projects/{id}`; each listed project says whether you own it
    (`owner`);
  - the trash, for browser sessions only: `GET /projects/deleted` lists your deleted projects, latest deleted first,
    as `{id, name, siteId, deletedAt, purgeAt, bytesUsed}` (`purgeAt` is null when retention never purges), and
    `POST /projects/{id}/restore` (the owner only; anyone else gets `404`) → `200 project`, or `403 quota-exceeded`
    when the project limit is full. A project whose site is gone, or whose owner has left the site, comes back as
    the owner's own (`siteId: null`). Deleted projects still count toward storage until they are purged;
  - `/projects/{id}/configurations[/{name}]`;
  - `GET …/configurations/{name}/document`, with `ETag: "rev_…"`;
  - `POST …/configurations/{name}/revisions` and `…/restore`;
  - `GET /projects/{id}/revisions[/{rid}[/document]]`.
- **API tokens**: `GET /account/tokens`; `POST /account/tokens` `{name, scopes, sites | allSites, expiresInDays}`
  (sudo), which answers `201 {token, apiToken}`, the token shown this once; `DELETE /account/tokens/{id}`; and
  `DELETE /account/tokens/current`, with the token itself (`pb logout`).
- **CLI login** (a device flow, RFC 8628 in JSON): `POST /cli/login {name}` → `{deviceCode, userCode,
  verificationUrl, interval: 5, expiresIn: 600}`; `POST /cli/login/poll {deviceCode}` → `428
  authorization-pending`, `429 slow-down`, `403 access-denied`, `410 expired-token`, or `200 {token, user,
  apiToken}`; `GET /cli/login/{code}` (what the approval screen shows: the login's name, time and address); `POST
  /cli/login/approve {userCode, scopes, sites | allSites}` or `{userCode, deny: true}` (sudo). The token is made by
  the poll that follows the approval, so the database never holds its secret.
- **Deploy and upload tokens**: `POST /sites/{site}/deploy-tokens {access: "read"|"deploy"|"production",
  projectId?, revisionId?}` (`production: true` is the same as `access: "production"`) → `201 {token, expiresAt,
  hostUrl, access}`; `POST /upload-tokens {}` → `201 {token, expiresAt, assetsUrl}`; `GET /deploy-keys`, the public
  keys as `{items: [{kid, publicKey}]}`.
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
- Old autosave documents may be pruned ([retention](OPERATIONS.md#retention)): the revision stays in the history with
  `"pruned": true`, and its document and a restore of it answer `410 revision-pruned`. Pushing the same document
  again stores it again.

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
- **API tokens** are `pbt_<8-character id>_<43-character secret>`; the database keeps the id and the secret's
  SHA-256. A token has scopes (`deploy`, `promote`, `projects:read`, `projects:write`), its sites or `allSites`
  (every site its user is a member of, now or later, and their projects in no site; an empty list is refused, `422
  sites-required`), and an expiry (90 days by default, at most 365). An account has at most 20. Sent as
  `Authorization: Bearer pbt_…`, it replaces the session: the cookie is ignored and there is no CSRF check, since
  browsers never send it unasked. A token reaches only the routes whose policy names one of its scopes (`403
  token-not-allowed` or `insufficient-scope` otherwise; never sudo routes), and only its sites: anything else is
  `404`. A wrong, expired or revoked token is `401 invalid-token`. Its last use is recorded. `projects:write` opens
  only `POST …/configurations/{name}/revisions` (`pb push`) and does not imply `projects:read`. A token pushes
  `kind: "import"` only (`400 bad-request` otherwise), so its pushes stay in history, and each is audited as
  `revision-push-token` with the revision as target.
- **Deploy and upload tokens** are `pbdt1.<base64url payload>.<base64url Ed25519 signature>`, the signature over
  `pbdt1.` and the encoded payload; the algorithm is fixed by the prefix. The payload is `{kid, iss: "pb-api", aud:
  "pb-host"|"pb-assets", sub, site?, act, iat, nbf, exp, jti, rev?, qb?}`, valid 15 minutes. `act` is `read`,
  `read, deploy` or `read, deploy, promote` for a site (production needs the site's owner role and, from an API
  token, the `promote` scope), `upload` with `qb`, the user's quota, or `gc` for pb-api itself (`sub: "pb-api"`,
  valid 5 minutes), which sends pb-assets its garbage collection marks. `internal/tokens` signs and verifies them;
  `testdata/vectors.json` (`go test ./internal/tokens -update` writes it) is run by this verifier, pb-host's and
  pb-assets', so they agree. A token may hold only base64url characters and its two dots, and its payload must be
  exactly what the signer writes (Go's `json.Marshal` of the claims, in their order, printable ASCII without `\`,
  `<`, `>` or `&`, numbers at most 2^53-1): any other spelling of keys, number form, whitespace, `null` or unknown
  field is malformed, so no verifier reads a payload its own way. The `kid` is the first 16 hex digits of the public key's SHA-256, so a new key can be
  added beside the old one.
- **Authorization** is in one place (`internal/authz`): every route declares who may use it, and a test fails if a
  route is missing from the authorization matrix.
  - A project is reached by its owner and its site's members, and once deleted by its owner only; a site by its
    members.
  - Something you cannot see is `404`, never `403`.
- **Limits**:
  - sign-up 5 an hour per IP;
  - sign-in 30 a minute per IP, with at most 20 unfinished ceremonies;
  - recovery 5 per 15 minutes per username and 20 an hour per IP;
  - 600 requests a minute per account, and 360 pushes an hour per project (the editor pushes at most every 10 s);
  - 60 deploy tokens and 60 upload tokens an hour per account;
  - CLI logins 10 an hour per IP; polls 60 a minute per IP, and one per 5 seconds per login (`429 slow-down`);
    looking up or answering a login by its user code 30 an hour per IP and per account, found or not;
  - adding and checking custom domains 30 an hour per account, and one check per 10 seconds per domain; at most 8
    DNS lookups at once per node, each given 5 seconds;
  - adding site members or changing their roles 60 an hour per account, the username found or not (`404` says
    there is no such user, as sign-up's `409 username-taken` already does).

  Each limit holds per node, in memory. Quotas: 100 projects, 10 sites, 5 domains per site (pending, verified or
  lapsed), 20 configurations per project, 20 passkeys, 500 MiB per owner.
- **Logs**: one JSON line per request (request ID, method, route pattern, status, duration, size and user ID), plus
  audit events (token creation and revocation, CLI logins approved or denied, every deploy and upload token issued,
  revisions pushed with an API token, custom domains added, verified, removed and lapsed, site members added,
  changed, removed or leaving, projects deleted and restored).
  Headers, query strings and bodies are never logged; a test searches the logs of every endpoint for cookies, CSRF
  tokens, recovery codes, device codes and every API, deploy and upload token (and fails on any `pbt_` or `pbdt1.`).

### Published sites

A published site runs its author's scripts. On the editor's own site, its requests would count as same-site and get
past `SameSite=Lax`, and it could set cookies for the editor's domain. So `serve` refuses a `-sites-url` with the same
registrable domain (eTLD+1, by the public suffix list) as `-public-url`. Serve sites from a domain of their own, such
as `example-sites.net` for `builder.example.com`.

### Custom domains

A site's owner can publish it at domains of their own as well as `<site>.<sites domain>`.

- **Names.** A domain is stored as its A-label (IDNA 2008, UTS #46 non-transitional; input that would need mapping
  is refused), with its Unicode form shown beside it. Refused: URLs, ports, wildcards, `_`, IP addresses, single
  labels, a numeric last label, public suffixes (`co.uk`, `github.io`, by the public suffix list), names under
  `.localhost`, `.local`, `.internal`, `.test`, `.example`, `.invalid` and `.onion`, the platform's own hosts
  (`-public-url`, `-sites-url`, `-host-url`, `-assets-url`) and names under them, and, unless
  `-allow-same-site-sites`, anything on the editor's registrable domain. `website/testdata/domains/cases.json` is
  the corpus this check and pb-host's both run.
- **Proof.** Each claim has its own random token; the owner adds `TXT _pb-verify.<domain>` with the value
  `pb-verify=<token>`, and "verify" looks it up (a CNAME on `_pb-verify` is followed). Any number of sites may claim
  a domain while it is pending, so a claim never blocks the domain's real owner; the first to prove it is verified,
  and the others get `409 domain-in-use`. Claims not verified within 7 days are deleted.
- **Rechecks.** Every 5 minutes, `serve` rechecks up to 50 verified domains last checked over a day ago. A check
  (this recheck, or "verify") that finds the record gone (or no longer matching) starts a 72-hour grace period; a
  DNS failure (timeout, SERVFAIL) only sets `problem`. A check that finds it gone after the grace lapses the domain:
  it leaves the map, so pb-host stops serving it (a domain also given to pb-host with `--custom-domain` stays
  served), an audit event `domain-lapse` is written, and the owner can verify it again. So an expired or sold domain
  is released. Only the latest check of a domain records what it found.
- Deleting a site deletes its domains. pb-api never fetches anything from a claimed domain; it only reads its TXT
  record.

## Development

```sh
go test -race ./...                 # SQLite always; PostgreSQL when PB_API_TEST_POSTGRES_URL is set
PB_API_TEST_POSTGRES_URL='postgres://pb:pb@localhost:5432/pb?sslmode=disable' go test -race ./...
go generate ./...                   # after changing queries, migrations or website/schema
```

- PostgreSQL tests create a schema per test, and drop it after. They skip without `PB_API_TEST_POSTGRES_URL`, unless
  `PB_API_REQUIRE_POSTGRES=1`, as in CI.
- `internal/ops`' restore test dumps a schema with `pg_dump` and restores it with `pg_restore`. It uses the local tools
  when their major version is the server's, or the command prefix in `PB_API_TEST_PG_TOOLS` (such as
  `docker exec -i <container>`); with neither it skips, unless `PB_API_REQUIRE_PG_TOOLS=1`, as in CI.
- The queries are SQL, per dialect, in `internal/store/sqlitestore/queries.sql` and
  `internal/store/pgstore/queries.sql`; the migrations are in `internal/store/migrations/{sqlite,postgres}` (goose).
- `go generate` runs sqlc v1.31.1 to turn the queries into Go, copies the SQLite adapter to PostgreSQL's, and copies
  `website/schema/*.json` into `internal/docschema/schemas`. CI fails if any generated file differs.
- `internal/store/storetest` is the conformance suite both stores pass.
- `internal/loadtest`'s `TestLoadSmoke` runs 8 editor-like users for 15 s against an in-process server on each
  database, and fails on any 5xx or lost push; it prints its latency table (and adds it to the GitHub job summary).
  `-short` skips it.
