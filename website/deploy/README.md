# The platform on one machine

[compose.yaml](compose.yaml) runs the whole platform from the release images, with [Caddy](https://caddyserver.com)
in front getting the HTTPS certificates:

| Service | What it is | Its data (a volume) |
| --- | --- | --- |
| `caddy` | Ports 80 and 443; each name to its service ([Caddyfile](Caddyfile)) | `caddy-data`: the certificates |
| `pb-api` | Accounts, projects and the editor, at `BUILDER_DOMAIN` | `api-data`: the SQLite database |
| `pb-assets` | Uploads, images and models, at `ASSETS_DOMAIN` | `assets-data`: the asset store |
| `pb-host` | The deploy API at `DEPLOY_DOMAIN`, and the sites at `<site>.SITES_DOMAIN` and custom domains | `host-data`: the deploys |
| `keys-init`, `keys-public` | One-shot: make pb-api's signing key on the first start, and give its public key list to pb-host and pb-assets | `signing-key`, `deploy-keys` |
| `postgres` | Only with `--profile postgres` | `postgres-data` |

The images run as a non-root user with no shell. Each checks its own health (`pb-api health` and so on), and Caddy
starts once all three are healthy.

## Start

You need Docker with Compose v2.24 or later, and DNS for the four names pointing at the machine (for sites, a wildcard
`*.SITES_DOMAIN` record).

```sh
cp .env.example .env    # fill it in: the names, ACME_EMAIL, and the secrets (openssl rand -hex 32)
docker compose up -d
docker compose ps       # every service healthy, keys-init and keys-public exited 0
```

Then open `https://BUILDER_DOMAIN` and create the first account at once: whoever signs up first becomes the
administrator, whatever `PB_SIGNUP` says, and the builder is public from the moment Caddy starts. Keep `PB_SIGNUP`
at `invite` or `closed` until then, so that if sign-up refuses you, you know someone was quicker: then
`docker compose down`, delete pb-api's data (the volume `pb_api-data`, or `pb_postgres-data` with PostgreSQL), and
start again. With `PB_SIGNUP=invite`, invite others with `docker compose exec pb-api pb-api invite create`.

**The signing key** is in the `signing-key` volume; `keys-public` writes its public key list for pb-host and
pb-assets (which reload it) each time pb-api starts. It lists only the current key, so after a change of key the
verifiers refuse older tokens at once, and clients get new ones (pb-api's
[OPERATIONS.md](../services/platform/OPERATIONS.md) has the rotation with an overlap, for a setup of your own).

**PostgreSQL** instead of SQLite: set `POSTGRES_PASSWORD` and `PB_API_DATABASE_URL` in `.env` (the example is
there), and start with `docker compose --profile postgres up -d`.

**Previews** (`<deploy>--<site>.SITES_DOMAIN`) need a wildcard certificate, which needs a DNS challenge: see the
end of the [Caddyfile](Caddyfile). Without it, production sites and custom domains still get certificates on
demand: Caddy asks pb-host (`/tls/ask`) for each name first.

**A trial on localhost**, without certificates: [compose.ci.yaml](compose.ci.yaml), as CI runs it, with
`PB_SCHEME=http` and `*.localhost` names; the editor is then at `http://<BUILDER_DOMAIN>:8080`.

## Operate

Run a command in a service's container, beside the running service:

```sh
docker compose exec pb-api pb-api check
docker compose exec pb-assets pb-assets check -store /data
docker compose exec pb-host /nodejs/bin/node /usr/lib/pb-host/dist/bin.js check --root /data
```

- **Back up** each store while it runs. The containers run as user 65532, so make a folder it can write to once
  (`sudo install -d -o 65532 -g 65532 -m 0700 backups`), then, for example nightly:

  ```sh
  day=$(date +%F)
  docker compose run --rm --no-deps -v ./backups:/backup pb-api backup -out /backup/pb-api-$day.db
  docker compose run --rm --no-deps -v ./backups:/backup pb-assets backup -store /data -out /backup/assets-$day
  docker compose run --rm --no-deps -v ./backups:/backup pb-host backup --root /data --out /backup/host-$day
  ```

  Copy them off the machine. Keep a copy of the `signing-key` volume and of `.env` apart from the backups, as
  secrets. Restoring, retention and the rest are in each service's guide: [pb-api](../services/platform/OPERATIONS.md),
  [pb-assets](../services/asset-pipeline/OPERATIONS.md), [pb-host](../apps/host/OPERATIONS.md).
- **Upgrade**: back up, set `PB_VERSION` to the new release in `.env`, then `docker compose pull && docker compose up
  -d`. pb-api applies its migrations as it starts (`-migrate`).
- **Check an image** before running it: `gh attestation verify oci://ghcr.io/qstarling/pb-api:v1.2.3 --owner
  qstarling` (see [RELEASING.md](../RELEASING.md)).
- **Metrics**: set `PB_METRICS_TOKEN`, then scrape `/metrics` on each name with it.
