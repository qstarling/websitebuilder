# Operating pb-assets

How to run pb-assets in production: install it, back up its store, restore it, check it, upgrade it and monitor it.
Its flags, tokens and limits are in the [README](README.md); [`website/deploy`](../../deploy/README.md) runs it with
the rest of the platform in Docker.

## Install

Each release ([RELEASING.md](../../RELEASING.md)) has:

- the image `ghcr.io/qstarling/pb-assets:<version>`, which serves `-store /data` on port 8787 as a non-root user;
- `pb-assets_<version>_<os>_<arch>.tar.gz` for Linux and macOS on amd64 and arm64: one static binary, which needs no
  C library (the AVIF and WebP encoders and gltfpack run in WebAssembly).

`pb-assets version` prints the release, commit, build date and Go version; `pb_assets_build_info` says the same in the
metrics.

```sh
pb-assets serve -addr 127.0.0.1:8787 -store /var/lib/pb-assets -public-url https://assets.example.com \
  -allow-origin https://builder.example.com -deploy-keys /etc/pb/deploy-keys.json -log-format json
```

One `pb-assets serve` owns a store. Run it as its own user, owning `-store`, behind a proxy that terminates TLS.

## Back up

```sh
install -d -m 0700 /var/backups/pb-assets   # once
pb-assets backup -store /var/lib/pb-assets -out /var/backups/pb-assets/$(date +%F)
```

It is safe while the server runs. It copies the asset records and the files they name, then takes the garbage
collector's lock (`<store>/.gc-lock`; a mark waits for it meanwhile) and copies the records stored or put back since,
the collector's state and quarantine (`gc/`, with the store's files its records name: those another record named when
the asset was quarantined), and the quota ledger (`ledger.jsonl`, or an older release's
`ledger.json`, converted) up to its last whole line. So every asset is in the backup's store or its quarantine,
never in neither; one quarantined during the first part may be in both, and the store's copy wins. The ledger goes last, so
a restored store mostly counts an upload stored meanwhile without holding it, which overcharges its user a little.
The server records an upload in the ledger just after storing it, though, so a backup that finishes in that instant
can hold the upload without its charge: that user's quota then undercounts by that one upload. Files are named by
their hash and never change, so a backup never holds a half-written one. `-out` must not exist yet; its parent must.
The copy is made in `<out>.partial` and renamed to `<out>` once complete: a backup that did not finish leaves
`<out>` empty, which `check` refuses, and `<out>.partial`, to delete.

Uploaded files are users' own work and cannot be made again: copy the backups off the machine, and keep them as
private as the store.

## Restore

Stop pb-assets, check the backup, and put it in the store's place:

```sh
pb-assets check -store /var/backups/pb-assets/2026-01-31 -verify
mv /var/lib/pb-assets /var/lib/pb-assets.old && cp -a /var/backups/pb-assets/2026-01-31 /var/lib/pb-assets
```

Images uploaded after the backup are gone: documents that use them show them as missing until they are uploaded
again.

## Check

`pb-assets check -store <dir>` reads a store, or a backup, and changes nothing. It checks that every asset record
parses and is named for its id, and that every file it names exists with the hash prefix in its name (`-verify` also
reads each and compares its full SHA-256); the same of every record in the garbage collector's quarantine, whose
files may be in the store's `files/` or any day's of the quarantine, so a backup that checks clean can restore every
quarantined asset; that the ledger parses (a torn last line, from a crash mid-write, is a
warning: the server drops it when it starts); and it warns of temporary files older than an hour. Files no record
names and ledger lines with no asset are notes. It exits 1 on any problem.

Run it after a restore, after an upgrade, and now and then with `-verify` to catch a disk that rots.

## Garbage collection

pb-api sends a mark once a day ([README](README.md#garbage-collection)); pb-assets quarantines owned assets no kept
version uses after 30 days, and deletes them 7 days later. `pb-assets gc status -store <dir>` prints the pinned
pb-api instance, the last mark, the candidates and the quarantine by day. To bring an asset back before it is
deleted, run `pb-assets gc restore -store <dir> <id>`; it then counts as new, with a full grace period. A mark that
names a quarantined asset puts it back by itself. Restore is safe while the server runs: it waits for a mark in
progress (`<store>/.gc-lock`). Watch `pb_assets_gc_quarantined_total` and `pb_assets_gc_deleted_total`.

pb-api's dry-run marks (its default) change nothing here, so the 30 days start only once pb-api sends real marks
(`-assets-gc on`); until then the reports count candidates and never list anything to quarantine.

After any restore of pb-api's database (`pb-api restore`, or `pb-api check -after-restore`), or with a new
database, pb-api's marks carry a new instance id and are refused as `foreign-instance`. Check that it holds every
project (a backup older than the asset store lacks the projects made since, whose assets would then be collected),
then run `pb-assets gc reset-instance -store <dir>`, which is safe while the server runs: the next mark's pb-api is
pinned, and every grace period starts again. The quota still to give back for deleted assets (`unfreed`) is kept.

While a real mark is under way (from pb-api's second look at recent revisions until pb-assets answers, a few seconds
a day), pb-api holds back revision pushes and new projects, and pb-host holds back deploy finishes, so nothing starts
using an asset the mark is about to quarantine or delete; they go on once pb-assets answers. pb-host lets its hold go
after 5 minutes at most, and keeps it across a restart until then. Dry-run marks hold nothing back.

A real mark's token expires at the holds' deadline (pb-api's OPERATIONS.md has how it is set), and pb-assets keeps
to it: it refuses a mark at or past it with a 409 `too-late`, and stops one under way there (waiting for the store's
lock behind a backup, say), before its next quarantine, day of the quarantine to delete (and again before that day's
copies go, once `state.json` is written for it), or write of `state.json`,
answering `too-late` with how many it quarantined and deleted. It stops too when pb-api gives up on the request. A
mark stopped before its first write of `state.json` leaves it as it was; the next mark makes its sightings again.
One stopped after that, even with nothing deleted yet (the deadline passed while the write for its first day to
delete waited on the disk), keeps what those steps wrote: `state.json` is written before each day of the
quarantine is removed, and again as its quota is given back, so it may hold the assets whose quota is still to give
back (`unfreed`). Those writes are not rolled back, and need not be: the next mark gives back what is left. The hosts' clocks must agree to
within a few seconds (run NTP). Dry runs ignore the deadline.

pb-api reaches pb-assets and pb-host over compose's internal network, in plain http (`-assets-gc-assets-url
http://pb-assets:8787`, `-assets-gc-host-url http://pb-host:8790`). The mark's token is signed for pb-assets alone,
for the `gc` action alone, and expires in 5 minutes; pb-host's is another such token, for pb-host. Only
the containers on that network can see them. When the services run on different machines, give pb-api their https
addresses instead: it takes plain http only for a name without a dot, or a loopback or private address.

## Upgrade

Back up, read the release notes, then replace the binary or image and restart. Uploads in progress fail: the
editor shows the error, and the user uploads the file again once the server is back. When a release changes the upload tokens or the key list, upgrade pb-assets before pb-api:
verifiers accept the old and the new form. The marks' deadline needs both upgraded: a pb-assets before it checks the
token's expiry only when a mark arrives, and a pb-api before it lets its holds go as its request ends; neither breaks
the other, so upgrade pb-assets first.

**No way back past the first real collection.** Before a real mark first quarantines an asset, pb-assets writes the
store's format, `1`, to `<store>/store-format` (backups copy it). From this release on, pb-assets refuses to start,
back up, check or run a `gc` command on a store of a newer format than it reads, naming the format. Releases before
this one do not look: they would start on such a store, read the ledger's quota releases as new charges (every
deleted asset's quota would be charged again) and fail to find quarantined assets. So once `store-format` exists,
going back to a release before this one means restoring a backup taken before the upgrade (and losing the uploads
since), not just replacing the binary. Until then (dry-run marks only, the default) the binary can be swapped back.

## Monitor

`GET /healthz` answers while the server serves; `pb-assets health -addr 127.0.0.1:8787` checks it from the same
machine (the image's health check). With `$PB_ASSETS_METRICS_TOKEN`, `GET /metrics` serves the metrics listed in
pb-api's [OPERATIONS.md](../platform/OPERATIONS.md#monitor), with the alerts worth having. Watch the store's disk too:
uploads fail when it is full.
