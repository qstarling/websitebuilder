# Operating pb-api

How to run pb-api in production: deploy it, configure it, back it up, restore it, and rotate its keys and secrets.
The flags and variables themselves are in the [README](README.md#configuration).

## Deploy

**One node, SQLite.** One pb-api process owns one database file. Put it behind a reverse proxy that terminates TLS,
and keep pb-api on the loopback address:

```sh
pb-api serve -public-url https://builder.example.com -sites-url https://example-sites.net \
  -host-url https://deploy.example-sites.net -assets-url https://assets.example.com \
  -editor-dir /srv/pb-editor -trusted-proxy 127.0.0.1/32 -migrate
```

- `-trusted-proxy` names the proxy, so pb-api believes its `X-Forwarded-For` (the rate limits and logs use the
  client's address). Without it every request seems to come from the proxy.
- `-host-url` and `-assets-url` must be https: pb-api hands out tokens for them, and the editor and `pb` send those
  tokens there.

A systemd unit:

```ini
[Unit]
Description=pb-api
After=network-online.target

[Service]
User=pb-api
WorkingDirectory=/var/lib/pb-api
Environment=PB_API_DATABASE_URL=sqlite:/var/lib/pb-api/pb-api.db
Environment=PB_API_SECRET_FILE=/etc/pb-api/secret
Environment=PB_API_SIGNING_KEY_FILE=/etc/pb-api/signing.pem
EnvironmentFile=/etc/pb-api/metrics.env
ExecStart=/usr/local/bin/pb-api serve -public-url https://builder.example.com -trusted-proxy 127.0.0.1/32 -migrate
Restart=on-failure
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/pb-api

[Install]
WantedBy=multi-user.target
```

The secret, the signing key and `metrics.env` (`PB_API_METRICS_TOKEN=…`) are readable by the `pb-api` user only.

**Several nodes, PostgreSQL.** Every node gets the same `PB_API_DATABASE_URL`, `PB_API_SECRET` and signing key.

- Run `pb-api migrate up` once, as a deploy step, and start the nodes without `-migrate`. They refuse to start
  while a migration is pending.
- The rate limits are kept in memory, per node: with three nodes, a client spread over all three gets up to three
  times each limit.

## Configure

Every flag and variable is in the README's [Configuration](README.md#configuration) tables (`pb-api serve -h` lists
the flags too). Secrets are read only from the environment, never from flags.

## Back up

The database holds every account, site, project and revision. pb-api does not hold its secrets in it, so back them
up apart from it.

**SQLite.** `pb-api backup` writes a consistent copy while pb-api runs (SQLite's `VACUUM INTO`). It checks the copy
and writes it with mode 0600. It never overwrites a file; on a file system without hard links (vfat, some CIFS mounts) it copies into a new file
instead. Run it as the `pb-api` user, which owns the database, so the backup is that user's and the database's
`-wal` and `-shm` files never become root's (which would stop pb-api writing). A nightly line for
`/etc/cron.d/pb-api` (`%` must be escaped in crontab; `/var/backups/pb-api` belongs to `pb-api`, mode 0700):

```
17 3 * * * pb-api PB_API_DATABASE_URL=sqlite:/var/lib/pb-api/pb-api.db /usr/local/bin/pb-api backup -out /var/backups/pb-api/$(date +\%F).db
```

**PostgreSQL.** pb-api leaves PostgreSQL to its own tools, and `pb-api backup` prints the command:

```sh
pg_dump -Fc --no-owner -f /var/backups/pb-api/$(date +%F).dump "$PB_API_DATABASE_URL"
```

**Retention of backups.**

- Keep, for example, the daily backups for 14 days and one a week for 8 weeks: `find /var/backups/pb-api -name '*.db'
  -mtime +14 -delete`, after copying the Sunday ones aside.
- Copy them off the machine.
- A backup holds what the database holds: the hashes of session and API tokens, the users' passkey public keys and
  their documents. Keep them as private as the database.
- Restore one now and then (below) on a spare machine: a backup that has never been restored is a hope.

**Secrets.** Back these up on their own, in a password manager or a secrets store, not beside the database backups:

- `PB_API_SECRET` (or the file `PB_API_SECRET_FILE` names). If it is lost, make a new one (see Rotate); it costs
  nothing but a retried request.
- The signing key (`PB_API_SIGNING_KEY_FILE`). If it is lost, do not look for a copy: rotate to a new key as after a
  compromise (see Rotate). Deploys pause until pb-host and pb-assets have the new public key.
- `PB_API_METRICS_TOKEN`, which can simply be replaced.

pb-api's backups do not include pb-host's sites or pb-assets' files; back up their folders too.

[litestream](https://litestream.io) can stream a SQLite database to object storage, for point-in-time recovery
between nightly backups. pb-api works with it, but does not need it, and its tests do not cover it.

## Restore

A restored backup brings back every credential as it was when it was taken, including those used or revoked since.
So every restore, in one transaction:

- ends every session, WebAuthn ceremony and CLI login (everyone signs in again);
- deletes every recovery code, since a code used after the backup comes back unused and nothing tells which;
- deletes every unused invite, for the same reason (make new ones with `pb-api invite create`);
- records the restore in the audit log, naming all of that.

What it cannot put right by itself, it lists for you to review. A user disabled since the backup is active again,
and a passkey removed since is back; deleting them all would lock everyone out. The review has one line per user:
username, admin, active or the date disabled, the recovery codes invalidated, and the passkeys with their newest
use (`-review-verbose` lists each passkey). Then:

- Users marked `NO PASSKEY: cannot sign in` come first. With their codes gone they have no way in: run
  `pb-api user recovery-codes <username>`, which prints a new set once, and give it to them over a trusted channel.
  They sign in with a code and add a passkey.
- Disable again anyone disabled since the backup: `pb-api user disable <username>`.
- Tell users to remove any passkey they had removed, and to make new recovery codes (Account, New recovery codes).

API tokens are kept, since deleting them breaks every CI pipeline until someone runs `pb login` again. Pass
`-revoke-api-tokens` to delete them too after any restore that follows a suspected compromise, and whenever you
cannot tell whether a token was revoked after the backup was taken.

**SQLite.** Stop pb-api first. `restore` refuses a database that something has open (`the database is in use: stop
pb-api first`), but that is a backstop, not a reason to skip the stop.

```sh
systemctl stop pb-api
pb-api restore -from /var/backups/pb-api/2026-12-01.db -force   # [-revoke-api-tokens]
systemctl start pb-api
```

1. `restore` copies the backup next to the database and works on the copy: it checks its integrity, refuses a backup
   from a newer pb-api, applies the migrations a backup from an older one lacks, and ends the restored sessions.
2. It refuses to replace an existing database without `-force`, or one that is in use.
3. It moves the copy into place, so the database there never holds the backup's sessions live, even after a crash
   halfway, and prints the review and the `check` report. It exits 1 if the report has a problem.

**PostgreSQL.** Stop every node, then:

```sh
pg_restore --no-owner --clean --if-exists -d "$PB_API_DATABASE_URL" /var/backups/pb-api/2026-12-01.dump
pb-api migrate up                         # only for a backup from an older pb-api
pb-api check -after-restore               # [-revoke-api-tokens] [-review-verbose]
```

**`pb-api check`** works on either database, at any time. It counts each table's rows and reports:

- blobs whose bytes do not match their SHA-256;
- revisions whose blob is missing;
- configurations whose head is missing or belongs to another project;
- projects whose recorded storage is not the size of their blobs.

It prints `no problems found` and exits 0, or lists each problem and exits 1. `-after-restore` first ends the
credentials and prints the review as above; run it once after each restore of PostgreSQL.

## Rotate

**The signing key.** pb-host and pb-assets read their key files again within 30 s of a change, and a deploy or
upload token lives 15 minutes (plus a minute of clock skew). `pb-api keys generate` prints these steps too.

1. `pb-api keys generate -out /etc/pb-api/signing-2.pem`.
2. Make the verifiers' key files list both keys: `pb-api keys public /etc/pb-api/signing.pem
   /etc/pb-api/signing-2.pem > keys.json`, then copy it to pb-host's `--deploy-keys` and pb-assets' `-deploy-keys`
   files. After 30 s, check that `pb_host_deploy_keys` and `pb_assets_deploy_keys` are 2, and that
   `pb_host_deploy_keys_reload_failures_total` and `pb_assets_deploy_keys_reload_failures_total` have not grown.
3. Point `PB_API_SIGNING_KEY_FILE` at the new key, publish the old one (`pb-api keys public /etc/pb-api/signing.pem >
   /etc/pb-api/publish.json`, then `-publish-keys /etc/pb-api/publish.json`), and restart pb-api, one node at a
   time. pb-api logs `signing with kid=…, publishing kids=[…]`, and `pb_api_signing_key_info` shows the new kid.
4. Wait at least 16 minutes, so every token signed with the old key has expired; an hour is comfortable. Then
   remove the old key from the verifiers' files and from `-publish-keys`, and delete it.

After a **compromise**, or when the key is lost, skip the waits: put only the new key in the verifiers' files, and
start pb-api with it and without `-publish-keys`.

- The verifiers refuse tokens signed with the old key at once. They answer `401 token-expired` (the metric's reason
  is `unknown-key`), so `pb` and the editor ask pb-api for a new token and carry on.
- Expect `pb_host_auth_failures_total{reason="unknown-key"}` to rise for 15 minutes after a rotation; after that it
  means a client holds a token nobody signs any more.

**`PB_API_SECRET`.** It is only the key of the CSRF tokens: sessions, API tokens and deploy tokens do not depend on
it. Make a new one (`openssl rand -hex 32`), set it on every node, and restart them together. Nobody has to sign in
again: an open editor's next change gets `403 csrf-failed`, and the editor reads the new CSRF token and sends the
change again. Other clients of the session API must do the same.

**`PB_API_METRICS_TOKEN`.** Set the new token in pb-api and in the scraper's configuration, then restart pb-api.
Scrapes fail with 401 between the two changes.
