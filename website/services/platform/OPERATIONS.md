# Operating pb-api

How to run pb-api in production: deploy it, configure it, back it up, restore it, rotate its keys and secrets, keep its
history in check, monitor it, upgrade it, and size it.
The flags and variables themselves are in the [README](README.md#configuration).

## Deploy

**From a release.** Each release ([RELEASING.md](../../RELEASING.md)) has `pb-api_<version>_<os>_<arch>.tar.gz` (pb-api
and pb-load, static binaries for Linux and macOS), `pb-editor-<version>.tar.gz` (the editor, for `-editor-dir`) and
the image `ghcr.io/qstarling/pb-api:<version>`, which holds the editor and serves on port 8791 as a non-root user,
with `/data` for the SQLite database. [`website/deploy`](../../deploy/README.md) runs the image with pb-assets, pb-host
and Caddy in front. `pb-api version` prints what a binary is; `pb_api_build_info{version,commit,goversion}` says it in
the metrics.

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

**Rate limits.** Each `-limit <bucket>=<N>/<s|m|h>` replaces one bucket's rate; repeat the flag for several. An unknown
or repeated bucket stops pb-api at startup. The limits are per node (see Deploy), and a refusal answers `429` with
`Retry-After` and counts in `pb_api_rate_limited_total{bucket}`.

| Bucket | Default | Counted per | What it limits |
| --- | --- | --- | --- |
| `register` | 5/h | client address | starting a sign-up |
| `login` | 30/m | client address | starting a sign-in |
| `recover-ip` | 20/h | client address | recovery-code sign-ins |
| `recover-username` | 5 per 15 min | username | recovery-code sign-ins |
| `user` | 600/m | user | every signed-in request |
| `project-push` | 360/h | project | pushes and restores |
| `deploy-token` | 60/h | user | deploy tokens for pb-host |
| `upload-token` | 60/h | user | upload tokens for pb-assets |
| `cli-login` | 10/h | client address | starting `pb login` |
| `cli-poll` | 60/m | client address | `pb login` waiting for approval |
| `cli-code` | 30/h | client address, and user | looking up and approving a `pb login` code |
| `domain` | 30/h | user | adding custom domains and checking their TXT records |
| `site-member` | 60/h | user | adding site members and changing their roles, found or not |

Why the defaults are what they are:

- `project-push` 360/h is one push every 10 s, the editor's own minimum spacing, so an editor never hits it; two
  editors on one project share it.
- `user` 600/m is ten requests a second, well above what an editor sends.
- `deploy-token` and `upload-token` 60/h: a token lasts 15 minutes and the clients reuse it, so a deploy or an
  import needs a few an hour.
- The sign-in limits stay low on purpose: they slow down guessing and sign-up spam.
- A document is at most 2 MiB, as in the editor; pb-assets takes 600 uploads an hour (`-uploads-per-hour`).

A load test needs some of these raised: see [Capacity](#capacity).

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
- `PB_API_METRICS_TOKEN` and `PB_API_HOST_TOKEN` (the domain map's), which can simply be replaced.

pb-api's backups do not include pb-host's sites or pb-assets' files: back them up with their own `backup` commands
([pb-host](../../apps/host/OPERATIONS.md), [pb-assets](../asset-pipeline/OPERATIONS.md)).

[litestream](https://litestream.io) can stream a SQLite database to object storage, for point-in-time recovery
between nightly backups. pb-api works with it, but does not need it, and its tests do not cover it.

## Restore

A restored backup brings back every credential as it was when it was taken, including those used or revoked since.
So every restore, in one transaction:

- ends every session, WebAuthn ceremony and CLI login (everyone signs in again);
- deletes every recovery code, since a code used after the backup comes back unused and nothing tells which;
- deletes every unused invite, for the same reason (make new ones with `pb-api invite create`);
- forgets the asset garbage collection's instance id, so pb-assets refuses this database's marks
  (`foreign-instance`) until you have checked it holds every project (below);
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

**`PB_API_HOST_TOKEN`.** The same, with pb-host's copy: until both have the new token pb-host keeps serving its last
map, and new or removed domains wait.

## Retention

Revisions are never deleted or changed: the history keeps every one. What retention removes is the *document* of an
old autosave, which is most of the storage. With the defaults (`-retention on -retain-all 14d -retain-daily 180d`):

- every revision of the last 14 days keeps its document;
- from 14 to 180 days, each configuration keeps the newest autosave of each UTC day;
- after 180 days, only checkpoints, imports, restores and each configuration's head keep theirs.

A document that a kept revision also uses is never pruned. A pruned revision stays in the history marked `pruned`;
opening or restoring it answers `410 revision-pruned`, and the editor shows it as Pruned. Pushing the same document
again brings it back, and its owner's quota is charged again. The quota counts unpruned documents only.

Deleted projects are purged, with all their configurations, revisions and documents, 30 days after their deletion
(`-purge-deleted-after 30d`); each purge is an audit event `project-purge`. Until then the owner can restore one
from the editor's trash (`POST /projects/{id}/restore`, an audit event `project-restore`), even past its purge time
if the sweep has not reached it yet; the trash shows when each will be purged. A deleted project's documents still
count toward its owner's storage quota.

`serve` does this in the background, 50 projects every 5 minutes, one transaction per project. To see what it would
do, or to do it at once:

```sh
pb-api retention run -dry-run   # prints each project's revisions and bytes to prune, and the projects to purge
pb-api retention run            # does it
```

`retention run` takes the same retention flags as `serve`. `-retention off` stops both pruning and purging; `0` for a
duration keeps forever. `-retain-daily` cannot be shorter than `-retain-all`. A pruned document is gone from the
database: only a backup taken before the prune still has it.

Pruning does not shrink a SQLite file: the pages it frees are reused by later writes. `pb-api backup` (`VACUUM INTO`)
writes a compacted copy, which `pb-api restore` can put in its place.

## Asset garbage collection

pb-assets keeps every uploaded image and model until pb-api tells it which are still in use. Once a day
(`-assets-gc-every 24h`, the first a few minutes after start) pb-api sends it a mark: every asset id, upload hash
and file name in any unpruned document of any project not yet purged, trashed ones included, a second look at the
revisions pushed while it read, and every file pb-host's deploys link (`GET /v1/admin/linked-files` on
`-assets-gc-host-url`, with a gc token for pb-host, below). pb-host lists those by site, with who made each kept
deploy (its deploy token's user), and each site's count only for the assets the quota of its members, or of the users
who made its kept deploys, holds (`scoped` in the mark), so text one site publishes cannot keep another user's
unused asset, or bring it back from the quarantine, and a deploy keeps its maker's assets after they leave the site.
A deploy with no maker on record (made with pb-host's legacy token, or before pb-host recorded them) and a site
pb-api does not know (deployed with the legacy token, or deleted since) count for everyone's. pb-host keeps the deploys
of a site deleted here, so a name taken again has its old deploys: pb-host lists each kept deploy's time, and the files
of those made before the site's `created_at`, or made with a deploy token issued before it (a former deployer's token
for the name may still be valid; pb-host records each deploy's token `iat`), count for everyone's too, and give their
makers no say over the new site's other files unless they have deployed to it since with a token issued since. Deploys listed in a shape pb-api does not know (a pb-host of another
release) count all the site's files for everyone's. If pb-host is configured but does not answer, nothing is sent.
The mark carries this database's instance id (kept in the `settings` table); pb-assets takes marks from the first
instance it sees only, so a staging pb-api cannot collect production's assets. Every restore (`pb-api
restore`, or `pb-api check -after-restore` after PostgreSQL's) forgets the id, and a new database has none, so the
next mark carries a new one, which pb-assets refuses (`foreign-instance`): a backup lacks the projects made since it
was taken, whose assets would otherwise be collected. Check that the database holds every project, then run
`pb-assets gc reset-instance` (its [OPERATIONS.md](../asset-pipeline/OPERATIONS.md#garbage-collection)). Each mark is
an audit event `assets-gc` with its counts, why pb-assets refused it, or that it failed (a mark that fails part way may
have changed some assets), ending `mark <jti>`: pb-assets logs the same jti with the mark. The audit log is
append-only, so a real mark is also written once pushes are held for it (below), as `dry-run false: started,
mark <jti>`, and is not sent when that write fails, and its outcome is written before they are let through; one that is then not sent (pb-host did not answer, say) ends
`dry-run false: not sent, <why>`. A `started` event with no other `assets-gc` event of its jti, or with only `dry-run
false: abandoned` (below), is a mark pb-api lost track of (it crashed or was stopped, or the second write failed): look the jti up in pb-assets' log, where `gc mark` (with
its counts), `gc mark refused`, `gc mark stopped at its deadline` or `gc mark failed` says what it did, and no line
means it never reached pb-assets; `pb-assets gc status` and its `gc/events.jsonl` show what changed:

```sql
SELECT s.created_at, s.target FROM audit_events s
WHERE s.kind = 'assets-gc' AND s.target LIKE '%: started, mark %'
  AND NOT EXISTS (SELECT 1 FROM audit_events o WHERE o.kind = 'assets-gc' AND o.id <> s.id
                  AND o.target LIKE '%, mark ' || substr(s.target, 30) AND o.target NOT LIKE '%: abandoned, mark %');
```

pb-assets quarantines an uploaded asset no mark has named for 30 days, and deletes it 7 days later (its
[OPERATIONS.md](../asset-pipeline/OPERATIONS.md#garbage-collection) says how to look and restore). `-assets-gc` is
`dry-run` by default: pb-assets logs what it would do, and changes nothing. Watch a few of its reports
(`gc mark` in its log), then set `-assets-gc on`. `-assets-gc on` needs `-assets-url` (or `-assets-gc-assets-url`), a
signing key, and pb-host run with `--deploy-keys` when `-host-url` is set; in `dry-run`, a missing one turns it off with a log
line.

```sh
pb-api assets gc -out live.json                               # write the live set, send nothing
pb-api assets gc -dry-run -assets-url http://pb-assets:8787   # what pb-assets would quarantine and delete
pb-api assets gc -force -assets-url http://pb-assets:8787 -host-url http://pb-host:8790
                                                              # once, past pb-assets' 10% limit, after checking
```

A mark that is not a dry run needs `-host-url`, or `-host-url none` when there is no pb-host: without pb-host's
linked files, the assets only published sites use would be collected. Each run signs two gc tokens with the signing
key (`sub` pb-api, no site, the `gc` action alone; pb-api never signs that action into a user's deploy or upload
token): one for pb-assets, which expires in 5 minutes (a real mark's sooner, at its deadline, below), and one for
pb-host's linked files, hold and release, which expires in 6. `PB_API_HOST_TOKEN` is the domain map's alone. In
compose, pb-api reaches both over the internal network in plain http. Plain http is accepted only for a name without a dot (a compose service) or a loopback or
private address; give https addresses when they run on other machines.

A mark that is not a dry run pauses, for a few seconds a day, the writes that could add a use the mark misses:
revision pushes and restores, new projects, new and deleted sites, `pb-api site claim` and member changes (a new member's assets
count for the site's deploys) wait for it (a PostgreSQL advisory lock, `asset-refs`, which they take
shared and the mark exclusively; on SQLite a lock on the file `<db>-asset-refs.lock`, which `pb-api assets gc` in
another process takes too), and so do deploy finishes on pb-host (`POST /v1/admin/linked-files/hold` and
`/release`). The pause covers only the second look at recent revisions, pb-host's list and pb-assets' answer, not the
full scan; the request is answered once it ends. pb-host ends its hold by itself after 5 minutes, so a pb-api that
crashes cannot stop deploys for longer, keeps it across its own restart until then, and refuses a finish that
waited 2 minutes with a 503 `deploy-held`, for the editor to retry. A finish that waited behind a real mark can go
live linking an asset that no kept revision uses, already due for deletion, which the mark deleted: that link is
broken. Publishing again does not bring the asset back, as it does not upload assets to pb-assets: restore it from a
pb-assets backup, or upload it again in the editor and replace it in the page, then publish. Dry runs and `-out` pause nothing.

The pause has a deadline, so that a mark pb-assets is slow to run (waiting behind a backup, say) cannot change assets
once new uses are let through: 5 minutes from its `started` event, written once pushes are held, or pb-host's hold (its answer says how long),
whichever ends first, less 30 seconds. It is the mark's token's expiry. pb-assets refuses a real mark that reaches it
at or past it (409 `too-late`, audited as refused), and stops one under way there, before its next quarantine, day
of the quarantine to delete, or state write, answering `too-late` with how many it did; the next mark goes on from
there. When pb-assets gives no answer (the request timed out, the connection broke, or pb-api was stopped), pb-api
keeps both holds until the deadline has passed, since the mark may still be under way. A pb-api told to stop
(SIGTERM) waits for that before it exits, so a stop during a real mark can take up to 5 minutes: give it that long
before it is killed (compose's `stop_grace_period: 6m` for pb-api does; under systemd, `TimeoutStopSec=6min`). The 30 seconds are for the
step pb-assets is in to end, and for the clocks of pb-api's and pb-assets' hosts, which must agree to within a few
seconds: run NTP on both. A pb-api that crashes drops its hold on pushes at once, and pb-host's ends by itself. A
mark writes both its events while it holds pushes, so a `started` event of the last 5 minutes with no other is a
mark lost that way: each of the writes above looks for one once it has its shared hold, and, until 5 minutes after
that event, past the mark's deadline, every node refuses them with a 503 `asset-gc-recovering` whose `Retry-After`
is the seconds left (the editor's project sync tries again by itself, on its own backoff rather than `Retry-After`;
other refused writes, such as a new site, need the user to do them again then, and the `pb` CLI and `pb-api site
claim` print the refusal, to run again then). A real mark is refused too, once it has its exclusive hold and before
it asks pb-host for a hold, which would replace the lost mark's: `pb-api assets gc` fails, saying when to run it
again, and the scheduled mark logs that and runs at its next time. A pb-api started again audits such a mark
`dry-run false: abandoned, mark <jti>` once that time has passed; pb-host keeps its own hold across its restart. A mark whose outcome could not be written (the database
failed) has the writes refused the same way, until its deadline; and the refusal goes by the `started` event's time,
so the nodes' clocks must agree too.

Known gaps: a site published with linked assets and hosted elsewhere than pb-host is protected only while a kept
revision uses its assets (the publish dialog says so). A site's deploys keep the assets of its members and of the
users who made its kept deploys: an asset a deploy uses whose uploader is neither (another member deployed it, and
the uploader has left the site, or owns a project in it without being a member), and whose documents are pruned or
purged, is collected. Deploys made before pb-host recorded their maker count for everyone's assets, as before
scoping, until they are pruned (production never is); redeploy a site to scope it. Documents are not scoped: any
kept document, of any user, keeps an asset it names. A pruned revision's document is gone, so assets only it used
are collected; pushing it again later from an editor's local history brings back a document whose images may be
gone, unless `pb-assets gc restore` brings them back first.

## Custom domains

Owners add domains to their sites in the editor and prove them with a TXT record (see the README's [Custom
domains](README.md#custom-domains)). To turn them on:

- set `-sites-url` (the refusal rules need it);
- set `PB_API_HOST_TOKEN` to a random secret (`openssl rand -hex 32`), and run pb-host with `--domains
  https://<pb-api>/api/v1/host/domains` and the same token in `PB_HOST_DOMAINS_TOKEN`, so it reads the map every
  30 s (see Rotate);
- set `-domain-cname` and/or `-domain-address` to what owners should point their domains at;
- optionally `-dns-resolver host:port`: a resolver with a short negative-cache TTL lets a record that was just added
  be found sooner. Otherwise a check made before the record existed can be cached as missing for up to the zone's SOA
  minimum TTL.

`serve` rechecks up to 50 verified domains every 5 minutes, each about once a day, 4 at a time. A domain whose record
has been missing for 72 hours lapses at its next check, a recheck or an owner's "Check now": pb-api logs a warning
(`custom domain lapsed`) and writes an audit event `domain-lapse`, and pb-host drops it from the map on its next poll. Several nodes may recheck at once; each recheck
claims its domain first, so none is checked twice. Pending claims older than 7 days are deleted by the same sweep.

## Monitor

Each service answers `GET /healthz` (the process is up) and `GET /metrics` (Prometheus text, with its token), and
has a `health` command that checks `/healthz` for a container's health check (pb-api's and pb-assets'
`health -addr host:port`). pb-api also answers `GET /readyz`, which is 200 only while the database answers: use it
for the load balancer. Each service's metrics include a `*_build_info` gauge whose labels name the version running.

Audit events are rows of `audit_events`, each with its `kind`, the user who acted and a `target`. Those a request
makes are also log lines with `"msg":"audit"`. The others are rows only: a scheduled purge's `project-purge` (the sweep
logs `"msg":"retention"`, with the purged project IDs in `projectsPurged`), a `domain-lapse` (logged as
`custom domain lapsed`), `assets-gc` (logged as `asset garbage collection`), and those of the `pb-api` admin
commands. A site membership change (`site-member-put`,
`site-member-delete`, and `site-member-leave` when a member leaves) targets `<site ID>:<user ID>`, the member it
changed.

| Service | Metrics |
| --- | --- |
| pb-api | `pb_api_http_requests_total{route,status}`, `pb_api_http_request_duration_seconds{route}`, `pb_api_rate_limited_total{bucket}`, `pb_api_auth_events_total{kind,result}`, `pb_api_revisions_created_total`, `pb_api_document_validation_seconds`, `pb_api_signed_tokens_issued_total{audience}`, `pb_api_signing_key_info{kid}`, `pb_api_db_open_connections`, `pb_api_revisions_pruned_total`, `pb_api_projects_purged_total`, `pb_api_domain_checks_total{result}`, `pb_api_domains_lapsed_total` |
| pb-host | `pb_host_http_requests_total{route,status}`, `pb_host_http_request_duration_seconds{route}`, `pb_host_auth_failures_total{reason}`, `pb_host_deploy_keys`, `pb_host_deploy_keys_reload_failures_total` |
| pb-assets | `pb_assets_http_requests_total{route,status}`, `pb_assets_http_request_duration_seconds{route}`, `pb_assets_uploads_waiting`, `pb_assets_uploads_active`, `pb_assets_memory_budget_bytes`, `pb_assets_memory_budget_used_bytes`, `pb_assets_memory_budget_waiting`, `pb_assets_memory_budget_wait_seconds`, `pb_assets_deploy_keys`, `pb_assets_deploy_keys_reload_failures_total`, `pb_assets_gc_candidates`, `pb_assets_gc_quarantined_total`, `pb_assets_gc_deleted_total` |

Alerts worth having:

- **5xx.** `sum(rate(pb_api_http_requests_total{status=~"5.."}[5m])) / sum(rate(pb_api_http_requests_total[5m])) >
  0.01`, and the same for pb-host and pb-assets. A 5xx is always a bug or an outage; the logs carry the request ID.
- **Readiness.** `/readyz` failing for more than a minute: the database is down or full.
- **Rate limits.** A spike in `rate(pb_api_rate_limited_total[15m])`: an attack on `register`, `login` or `recover-*`,
  or, on `project-push` or `user`, a client in a loop or a limit too low for real use.
- **Key reloads.** `increase(pb_host_deploy_keys_reload_failures_total[10m]) > 0` or the pb-assets one: a verifier
  is still on its old key list, and will refuse tokens from a new key.
- **Unknown keys.** `pb_host_auth_failures_total{reason="unknown-key"}` rising more than 15 minutes after a key
  rotation: a verifier missed the new key, or a client keeps an old token.
- **Retention.** `pb_api_projects_purged_total` jumping far above the usual deletions, or
  `pb_api_revisions_pruned_total` not moving for days on a busy server (retention off, or failing: see the logs).
- **Domains.** `pb_api_domain_checks_total{result="unavailable"}` rising: the resolver is failing, and rechecks are
  not happening (verified domains stay verified meanwhile). Any `pb_api_domains_lapsed_total` increase is a site
  that stopped being served at its domain: the log names it.
- **Connections.** `pb_api_db_open_connections` at `-db-max-conns` for minutes: PostgreSQL is the bottleneck.

## Upgrade

1. Back up (see Back up). pb-api has no command to undo a migration, and none of its down migrations is meant for
   a production database: the way back is the backup.
2. Read the release notes. When a release changes the tokens, the key list or the deploy protocol, update the
   verifiers (pb-host and pb-assets) first: they accept the old and the new form, so pb-api can follow.
3. `pb-api migrate status` with the new binary lists the migrations it would apply.
4. One node: restart with the new binary and `serve -migrate`. Several nodes: run `pb-api migrate up` once with the
   new binary, then replace the nodes one at a time. Nodes already running keep serving during the rollout, since
   migrations so far only add tables, columns and indexes; a release that needs more says so. A node does not start
   while a migration is pending.
   A release that bumps the document's `schemaVersion` (13 adds locked blocks) is the exception: each pb-api accepts
   only its own version, so while old and new nodes both serve, a save that reaches the other kind is refused with a
   422, which the 5xx rate does not show. Cut every pb-api node and the editor over together, in one window with
   saves paused. `pb` is installed apart from the editor: CLI users and automation upgrade it to a release of the
   same version before they push again. Once saves resume, users reload any editor tab left open and look for "Not
   synced": an old tab's save gets a 422 it does not retry, but keeps its work on the device and syncs after the
   reload. A tab that says its changes are kept in this tab only (the browser's storage is full or unavailable) holds
   its latest edits in memory, possibly for several projects: open and export each one needed before reloading. The
   reload opens the older saved copy; once the browser has storage again, bring the latest edits back with Import.
   A save that committed just before the cutover but whose answer was lost is refused after the reload (409
   `idempotency-key-reused`) rather than acknowledged; the work is kept, and the next pull offers both versions.
   Once a node has stored a revision in the new version, the old editor (and old `pb`) cannot open it, even one with
   no locked block, so rolling back the binaries is not enough. The only ways back are rolling forward, which
   keeps those revisions, or restoring the backup from step 1, which loses everything saved since.
5. `pb-api check` afterwards, and watch the 5xx rate (and the 422 rate after a document-version bump).

Asset garbage collection (this release) needs pb-host's linked-files routes, which take pb-api's gc token for pb-host
and so need pb-host's `--deploy-keys`, and pb-assets' marks: upgrade pb-host and pb-assets first, then pb-api.
Until then a mark is not sent (`pb-host's linked files` or `pb-assets` in the error and the audit log), and the next
run, once all are upgraded, sends it. Collection never goes ahead without pb-host's list.

## Capacity

A baseline from `pb-load` against `pb-api serve` on SQLite, with pb-api held to one CPU (`taskset -c 0`,
`GOMAXPROCS=1`, Xeon 2.3 GHz) and pb-load on others, 32 KiB documents, rate limits raised:

| Load | Pushes | Push p50 / p95 / p99 | Other reads p95 | Errors |
| --- | --- | --- | --- | --- |
| 50 users, one push every 10 s (the editor's most), 60 s | 300 (5/s) | 3 ms / 23 ms / 37 ms | ≤ 13 ms | none |
| 20 users, no pause, 120 s | 60,430 (500/s) | 9 ms / 27 ms / 770 ms | 21 ms | none |

So one CPU serves about 500 pushes a second, about 5,000 editors pushing as often as the editor allows; in practice
editors push far less often. The p99 of the saturated run comes from SQLite's write lock and WAL checkpoints.

Under a steady load SQLite's own checkpoints never find a moment without readers, so its write-ahead log (the
`-wal` file) would grow without end: by about 3 GB a minute in this run. `serve` therefore truncates it every 5
seconds, retrying for up to 2 s while other checkpoints are running, and trying again 5 s later when readers keep it
from finishing. In the saturated run the WAL stayed under 100 MB and was empty once the load stopped. Watch the
`-wal` file's size on a busy server, and move to PostgreSQL when writes are steady at hundreds a second.

To measure your own server, run pb-load against a staging copy (its users and projects stay behind):

```sh
# on the server being measured (project-push and user only for -push-every below 10s)
pb-api serve … -signup open -limit register=1000/m -limit project-push=100000/h -limit user=100000/m
pb-load -url https://staging.example.com -users 50 -duration 2m                 # the editor's cadence
pb-load -url https://staging.example.com -users 20 -duration 1m -push-every 0   # as fast as it goes
```

`-doc-bytes` sets the document size (32 KiB by default), `-deploy-tokens` adds a site and a deploy token every 20
pushes, and `-invite CODE -users 1` works with `-signup invite`. It prints each route's count, latency percentiles
and statuses, and exits 1 if a user stopped on an error.
