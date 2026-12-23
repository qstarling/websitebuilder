# Operating pb-host

How to run pb-host in production: install it, back up its store, restore it, check it, upgrade it and monitor it.
Its options and what to set up around it (DNS, TLS, deploy keys) are in the [README](README.md#running-it-for-real);
[`website/deploy`](../../deploy/README.md) runs it with the rest of the platform in Docker.

## Install

Each release ([RELEASING.md](../../RELEASING.md)) has:

- the image `ghcr.io/qstarling/pb-host:<version>`, which serves `--root /data` on port 8790 as a non-root user;
- `pb-host-<version>.tgz`, an npm package with no dependencies: `npm install --global ./pb-host-1.2.3.tgz` puts
  `pb-host` on the path (Node 22 or later).

`pb-host version` prints the release and commit it was built from; `pb_host_build_info{version,commit}` says the same
in the metrics.

One `pb-host` process owns a store. Run it as its own user, owning `--root`, behind a proxy that terminates TLS.

Sites are sent with security headers, each page's Content-Security-Policy from its deploy's `_headers`
([README](README.md#security-headers)). If the proxy in front sets a policy of its own, start pb-host with
`--csp off` so the browser does not enforce both. pb-api's asset garbage collector reads the files deploys link with
a gc token it signs for itself, which pb-host checks with `--deploy-keys`: without the keys the route is off, and the
collector stops if pb-host is configured there but cannot be read. `$PB_HOST_DOMAINS_TOKEN` reads the domain map
only.

## Back up

```sh
install -d -m 0700 /var/backups/pb-host   # once
pb-host backup --root /var/lib/pb-host --out /var/backups/pb-host/$(date +%F)
```

It is safe while pb-host serves, with no lock: it copies each deploy's files and then its record, skips a deploy
that is still being uploaded or that pruning removes meanwhile, and copies each site's `site.json` last, after the
deploy it points to (it fails rather than write a `site.json` without that deploy). Files are named by their hash,
so a backup never holds a half-written one. `--out` must not exist yet; its parent must. The copy is made in
`<out>.partial` and renamed to `<out>` once complete: a backup that did not finish leaves `<out>` empty, which
`check` refuses, and `<out>.partial`, to delete.

The store holds only published sites, which can always be deployed again from their projects; but a backup keeps
their history, the production deploy and the previews. Copy backups off the machine.

## Restore

Stop pb-host, check the backup, and put it in the store's place:

```sh
pb-host check --root /var/backups/pb-host/2026-01-31 --verify
mv /var/lib/pb-host /var/lib/pb-host.old && cp -a /var/backups/pb-host/2026-01-31 /var/lib/pb-host
```

Deploys made after the backup are gone; deploy them again.

## Check

`pb-host check --root <dir>` reads a store, or a backup, and changes nothing. It checks that every deploy record parses
and is named for its id; that every file a finished deploy lists exists with its size (`--verify` also reads each
and compares its SHA-256); that each site's production deploy exists and is finished; and that its history is well
formed. Temporary files older than an hour are warnings, files no deploy lists are notes. It exits 1 on any problem.

Run it after a restore, after an upgrade, and now and then with `--verify` to catch a disk that rots.

## Upgrade

Back up, read the release notes, then replace the package or image and restart. Deploys in progress fail and are
retried by the editor or `pb deploy`. When a release changes the deploy tokens or the key list, upgrade pb-host before
pb-api: verifiers accept the old and the new form. pb-api's image garbage collection needs a pb-host that takes its
hold on deploy finishes (`POST /v1/admin/linked-files/hold`), with its gc token, checked with `--deploy-keys`;
upgrade pb-host first. Until pb-host has it, pb-api's real marks fail and send nothing.

Once a day, for a few seconds, pb-api holds deploy finishes while it marks the images in use (pb-api's
[OPERATIONS.md](../../services/platform/OPERATIONS.md#asset-garbage-collection)): a finish waits for the release,
which pb-host gives itself after 5 minutes at the latest, and one that waits 2 minutes is refused with a 503
`deploy-held`, for the editor or `pb deploy` to retry. The hold's answer says how long it lasts (`holdMs`): pb-api's
mark must be over 30 seconds before then, and when pb-assets does not answer pb-api keeps the hold until that
deadline: finishes are then held back, and refused for retry after 2 minutes, for up to 4.5 minutes. When pb-api's
release does not reach pb-host (pb-api crashed, or the network failed), pb-host keeps the hold until its own 5
minutes are up: deploys can stay blocked for up to 5 minutes. The hold is kept in `gc-hold.json` in the root, so a
pb-host restarted (an upgrade, say) during a mark holds finishes back until it ends; pb-api's release reaches the
restarted host. A backup does not copy it.

## Monitor

`GET /healthz` on the API address answers while the process serves (`pb-host`'s image checks it itself). With
`$PB_HOST_METRICS_TOKEN`, `GET /metrics` serves the metrics listed in pb-api's
[OPERATIONS.md](../../services/platform/OPERATIONS.md#monitor), with the alerts worth having.
