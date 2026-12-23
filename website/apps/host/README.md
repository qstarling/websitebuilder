# Host

`pb-host` hosts the sites you publish, with a preview address for every deploy. It is the "Publisher API" half of
the publishing and preview infrastructure in [`website_overview`](../../website_overview), in TypeScript, and needs no
account with any hosting company: run it on your own computer, a small server or a container, behind whatever proxy
or CDN you like.

```sh
pnpm --filter @portfolio-blog/host build
node apps/host/dist/bin.js serve          # http://localhost:8790, keeping deploys in ./host-store
node apps/host/dist/bin.js check --verify # check the store, changing nothing
mkdir -p backups                          # once: backup makes --out, not its parent
node apps/host/dist/bin.js backup --out backups/$(date +%F)  # copy it, safe while it serves
node apps/host/dist/bin.js version        # the release and commit it was built from
```

Releases ship it as an npm package and an image ([RELEASING.md](../../RELEASING.md)); installing, backing up,
restoring, checking and upgrading it are in [OPERATIONS.md](OPERATIONS.md).

Then deploy from the editor's publish dialog (**Deploy preview** or **Deploy live**), or from the command line:

```sh
node apps/cli/dist/bin.js deploy my-site.json --site blog          # a preview
node apps/cli/dist/bin.js deploy my-site.json --site blog --prod   # live
node apps/cli/dist/bin.js deploys --site blog                      # list them
node apps/cli/dist/bin.js promote <deploy-id> --site blog          # make one live (promote, or roll back)
```

## Addresses

Each site is served at a subdomain of the host's domain, and each deploy at a subdomain of its own:

| What | Address (local defaults) |
| --- | --- |
| A site's production deploy | `http://<site>.localhost:8790` |
| One deploy (a preview) | `http://<deploy id>--<site>.localhost:8790` |
| The deploy API | `http://localhost:8790` (and `127.0.0.1`) |

Chrome, Edge and Firefox send every `*.localhost` name to this computer, so this works locally with no DNS set up. (curl and some
other tools do not: use `curl -H 'Host: blog.localhost' http://127.0.0.1:8790/`.)

Subdomains, rather than paths like `/previews/<id>/`, keep every preview at the root of its own address, so the
site's links work unchanged, and keep each site and preview on its own origin, so one cannot read another's storage
or cookies. Previews are served with `X-Robots-Tag: noindex` and a `robots.txt` that disallows everything, so search
engines do not index them next to the real site.

A deploy never changes once it is finished, so its preview always shows the same site. Production is a pointer to
one deploy: **promoting** a preview and **rolling back** to an earlier deploy are the same thing (`pb promote`, or
**Make it live** in the editor), and take effect at once.

Pages are published for the site's production address (the sitemap, RSS feed and `robots.txt` name it), unless you
give another with `--site-url` or the dialog's **Site address**. That address must not have a path, since the host
serves every site at the root of its address.

## Running it for real

With pb-api ([`website/services/platform`](../../services/platform/README.md)), deploys carry pb-api's short-lived
deploy tokens, each for one user and one site, and the host needs only pb-api's public keys:

```sh
pb-api keys generate -out /etc/pb/signing.pem > /etc/pb/deploy-keys.json
node apps/host/dist/bin.js serve --deploy-keys /etc/pb/deploy-keys.json \
  --addr 0.0.0.0:8790 --root /var/lib/pb-host --sites-url https://sites.example.com --api-url https://deploy.example.com \
  --allow-origin https://editor.example.com
```

Without pb-api, the legacy single token still works (and can be set beside the keys, for clients not moved yet; the
host warns that it bypasses the per-site checks):

```sh
export PB_HOST_TOKEN="$(openssl rand -hex 32)"     # keep it secret; give it to whoever may deploy
node apps/host/dist/bin.js serve \
  --addr 0.0.0.0:8790 \
  --root /var/lib/pb-host \
  --sites-url https://sites.example.com \
  --api-url https://deploy.example.com \
  --allow-origin https://editor.example.com \
  --custom-domain www.example.com=blog
```

| Option | Default | What it does |
| --- | --- | --- |
| `--addr` | `127.0.0.1:8790` | Where to listen |
| `--root` | `./host-store` | Where to keep deploys |
| `--sites-url` | `http://localhost:<port>` | Sites are served at `<site>.<host of this URL>`; its scheme and port are used in the addresses the host reports |
| `--api-url` | `--sites-url` | Where the deploy API is reached; loopback names always reach it |
| `--allow-origin` | `http://localhost:5173`, `http://127.0.0.1:5173` | Browser origins (the editor) that may use the API; repeatable |
| `--custom-domain` | | `<host>=<site>`: also serve a site's production deploy at your own domain; repeatable |
| `--keep-deploys` | `20` | Finished deploys kept per site, besides production; older ones are deleted |
| `--max-file-mb` / `--max-deploy-mb` | `100` / `1024` | Largest file, and largest deploy |
| `--deploy-keys` | `$PB_HOST_DEPLOY_KEYS` | pb-api's public keys, `[{ "kid", "publicKey" }]` as `pb-api keys generate` or `keys public` prints them, or `GET /api/v1/deploy-keys`' `{ "items": [...] }`: accept its deploy tokens. Each kid must be its key's. The file is read every 30 seconds and used again when its content changes, so a key rotation needs no restart; a file that cannot be read or parsed keeps the last keys, and is counted once per broken content or error |
| `--domains` | `$PB_HOST_DOMAINS` | The custom domains pb-api has verified: its `GET /api/v1/host/domains`, or a file of the same JSON. See [Custom domains from pb-api](#custom-domains-from-pb-api) |
| `--allow-no-token` | | Listen beyond this computer without a token or deploy keys (when a proxy in front checks who deploys) |

What you set up around it, with any provider:

- **DNS**: a wildcard record, `*.sites.example.com`, pointing at the host (and a record for each custom domain).
- **TLS**: a wildcard certificate for `*.sites.example.com`, in whatever terminates HTTPS in front of the host
  (Caddy, nginx, a load balancer, a CDN). The proxy must pass the original `Host` header through; the host serves by it.
- **Deploy keys** from pb-api, or **the legacy token** in `$PB_HOST_TOKEN`, never on the command line. Signed in to
  pb-api, the CLI and the editor get deploy tokens themselves and keep them in memory. Without pb-api, the CLI reads
  `$PB_HOST_TOKEN`, and the editor asks for it in the publish dialog and keeps it in the browser's local storage, like
  the asset server's token. `$PB_HOST_METRICS_TOKEN`, when set, also reads `/metrics`; with deploy keys and no legacy
  token it is the only way to.
- **The API on its own domain** (`--api-url`) is a good idea: no site can then share a parent domain with it.

### Custom domains from pb-api

Site owners add their own domains in the editor, and pb-api verifies them by DNS. The host serves them by polling
pb-api's map, every 30 seconds, with the host token pb-api was given in `$PB_API_HOST_TOKEN`:

```sh
export PB_HOST_DOMAINS_TOKEN="…"     # pb-api's $PB_API_HOST_TOKEN; never on the command line
node apps/host/dist/bin.js serve --domains https://deploy.example.com/api/v1/host/domains …
```

- The URL must be `https`, unless pb-api is on this computer or at an internal name without a dot (`http://pb-api:8080`,
  in a container network): the token travels with every request.
- Each poll sends the last answer's ETag, so an unchanged map costs pb-api a `304`. An answer must come within 10
  seconds and be at most 1 MiB.
- When pb-api cannot be reached, or answers something that is not a map, the last good map stays in use, and the
  failure is logged and counted once. The last good map is also kept in `<root>/domains-cache.json`, so a host that
  starts while pb-api is down serves the domains it served before (or none, logging why).
- `--domains` also takes a file of the same JSON (`{"items":[{"domain":"www.example.com","site":"blog"}]}`), read
  like `--deploy-keys`; it must be readable at the start.
- A domain becomes the site's production address when it is the site's first in the map (its primary domain), unless
  the site has a `--custom-domain`. A `--custom-domain` wins over the map's entry for the same name.
- Each entry is checked again: a domain name in lowercase A-labels and a valid site name, and not the sites domain,
  one of its subdomains, or the API's address. Entries that fail are skipped and counted.

### Certificates on demand: `/tls/ask`

A proxy that gets certificates as names are first visited (Caddy's on-demand TLS) must ask first, or anyone could
make it request certificates for any name pointed at it. `GET /tls/ask?domain=<host>` answers `200` for a name the
host serves at a fixed address: a `--custom-domain`, a domain in the map, and `<site>.<sites domain>` once the site
has a production deploy. Everything else gets `404`, previews included: there is no bound on them, and a certificate
each would soon reach Let's Encrypt's rate limits, so they need the wildcard certificate.

The ask is answered on the API address, and at the host's **internal** names: any IP address or name without a dot
(`pb-host`, as another container reaches it). Those answer only `/healthz`, `/tls/ask` and `/metrics` (with its
token), and `404` to anything else; sites' names always have a dot. With Caddy in the same container network:

```
{
	on_demand_tls {
		ask http://pb-host:8790/tls/ask
	}
}

https:// {
	tls {
		on_demand
	}
	reverse_proxy pb-host:8790
}
```

The ask refuses the API address and previews, so those need certificates of their own: a site block for the API
address, and one for `*.<sites domain>` with a wildcard certificate (DNS challenge).

Nothing here is specific to a provider. Deploying to a static hosting service instead stays possible with
`pb publish --out <dir>` and that service's own tools.

### Security headers

Every page of a site is sent with `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`,
`X-Frame-Options: SAMEORIGIN`, `Cross-Origin-Opener-Policy: same-origin`,
`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()` and a `Content-Security-Policy`.

The policy comes from the deploy itself. The publisher writes a `_headers` file (the syntax Netlify and Cloudflare
Pages read, so `pb publish --out` to them gets the same policies) with one block per page, at the exact path it is
served at (`/`, `/about/`, `/404.html`). Text pages get `script-src 'self'`; pages with a 3D scene also get
`'wasm-unsafe-eval'` (the viewer and three.js's meshopt decoder are WebAssembly), `blob:` in `img-src` and
`connect-src` (embedded textures), and in `connect-src` the asset servers their models are linked from.

When a deploy is finished the host reads `_headers`, keeps **only `Content-Security-Policy`**, and stores each page's
policy in the deploy record. Any other header (`Set-Cookie`, CORS headers, ...) is dropped with a warning, which the
finish answer lists (`deploy.warnings`) and the log records: a cookie set for the parent sites domain would reach every
other user's site. Wildcard and placeholder rules are dropped too. `_headers` itself is never served.

Pages without a policy of their own (deploys made before this, a deploy without `_headers`), and every file that is not
an HTML page, whatever `_headers` says for it, get the host's default, which lets a 3D scene run and fetch models from any https server:

    default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' https: blob:;
    font-src 'self' https:; media-src 'self' https:; connect-src 'self' https: blob:; manifest-src 'self'; base-uri 'self';
    form-action 'self'; frame-ancestors 'self'; object-src 'none'; upgrade-insecure-requests

`--csp default` sends the default for every page, and `--csp off` sends none (with a proxy that sets its own). When
`--sites-url` is http (development, or the compose trial), `upgrade-insecure-requests` is left out, or the page's
requests would go to an https address nothing answers, and every `https:` source also allows `http:`, so images and
models linked from an http asset server load.

When `--sites-url` is https, every answer also carries `Strict-Transport-Security: max-age=31536000`, without
`includeSubDomains` or `preload`: a custom apex domain would otherwise force https on its owner's other subdomains.
`--hsts-max-age <seconds>` changes it; `0` sends none.

The host serves `.wasm` as `application/wasm`, so the viewer compiles the module while it downloads, and `.glb` as
`model/gltf-binary`.

## The API

Every request needs `Authorization: Bearer <token>`: a deploy token from pb-api, or the legacy token, when the host
has keys or a token. Every request that changes something needs the header `X-PB-Deploy: 1`, which a form on
another website cannot send.

A deploy token (`pbdt1.…`, see pb-api's README) is checked with the deploy keys (Ed25519, by `node:crypto`): its
signature, `aud` `pb-host`, `exp` and `nbf` with 60 seconds of skew, and then that its `site` is the site in the path
and its `act` allows the route's action. pb-host's tests run pb-api's shared token vectors. A token signed with a key
the file does not list (an old key, after a rotation) is answered as an expired one, `401 token-expired`, so clients ask
pb-api for a new token once; it is counted as `unknown-key`.

| Route | Action |
| --- | --- |
| `GET` a site or its deploys | `read` |
| `POST` deploys | `deploy`, and `promote` when `production` is true (checked once the body is read) |
| `PUT` a file | `deploy` |
| `POST` finish | `deploy`, and `promote` for a deploy started for production |
| `POST` production | `promote` |

A refused token is `401 token-expired` (get a new one; the publisher does so once, by itself) or `401
token-invalid`, or `403 wrong-site` or `403 not-allowed`; a missing or wrong legacy token is `401 unauthorized`.
The legacy token may do everything on every site. A browser may call the API
only from an origin in `--allow-origin`; a request from any other origin is refused, and sites' own addresses never
reach the API.

| Request | Answer |
| --- | --- |
| `GET /v1/sites/{site}` | `{ site, productionUrl, production }` (production is the live deploy, or null) |
| `GET /v1/sites/{site}/deploys` | `{ deploys }`, newest first |
| `POST /v1/sites/{site}/deploys` with `{ files: [{ path, sha256, size }], production }` | `201 { deploy, missing }`: the hashes to upload |
| `PUT /v1/sites/{site}/deploys/{id}/files/{sha256}` with the file as the body | `204` |
| `POST /v1/sites/{site}/deploys/{id}/finish` | `{ deploy }`; `409` with `missing` if files are still missing |
| `POST /v1/sites/{site}/production` with `{ deploy }` | the site, now serving that deploy |
| `GET /healthz` | `ok` |
| `GET /metrics` | Prometheus metrics (below) |
| `GET /tls/ask?domain=<host>` | `ok`, or `404` for a name the host does not serve at a fixed address ([above](#certificates-on-demand-tlsask)); needs no token |
| `GET /v1/admin/linked-files` with pb-api's gc token | `{ files, sites }`: the asset pipeline's file names that any kept deploy's pages, feeds and scripts mention, in all and by site (each `{ files, deployers, unscoped, byDeployer }`), for pb-api's asset garbage collector: each site's keep only the assets of its members and of the users who made its kept deploys (their deploy tokens' `sub`, recorded since this release), and those of a deploy with no such user (the legacy token, or made before) keep everyone's; `byDeployer` has each user's kept deploys that link any, oldest first, as `[{ at, issuedAt, files }]` (when it was made, when its deploy token was issued, recorded since this release, and the files it links that none of their earlier ones does), and pb-api counts the files of those made to the name, or made with a token issued, before the site it knows was made (a name deleted and taken again keeps its deploys here, and a former deployer's token for the name may still be valid) for everyone's, and gives their makers a say over the site only for a deploy made since with a token issued since (a pb-api before this shape refuses the answer, so upgrade the two together); `404` without `--deploy-keys`. The token is pb-api's own (`sub` pb-api, no site, `act` `["gc"]`, signed per run): no deploy token reaches it. Also at the host's internal names, never at a site's address |

A deploy lists its files by content hash first, and only the files the host does not have are uploaded, so an
unchanged image is never sent twice. Each upload must have exactly the size and SHA-256 the deploy listed, and only
hashes a pending deploy lists are accepted, so nothing else can be stored. Errors are JSON,
`{"error": {"code": "...", "message": "..."}}`, with messages written to be shown as they are.

Site names are 1 to 49 lowercase letters, digits and single hyphens (so `<deploy id>--<site>` fits in one DNS label).
File paths are plain relative names: no `.` or `..` segments, no backslashes, colons or other special characters.

## Logs, request IDs and metrics

Every answer, sites' included, has an `X-Request-ID` header: the client's own when it sent one of 1 to 128 letters,
digits and `-_.:/` (so a proxy's log and this one share it), or else a new random one. The host logs to stderr one
JSON object a line: one per request (`"msg": "request"`, with `request_id`, `method`, `host`, `path`, `route`,
`status` and `duration_ms`; a client that left before the answer is logged with status 499), and one per deploy
started or finished, production change and internal error. API entries also say how the request was authorised
(`auth`: `deploy-token`, `legacy-token` or `open`) and, for a deploy token, its user and ID (`sub`, `jti`). Entries
never hold a token, other headers or query strings.

`GET /metrics` on the API address answers in the Prometheus text format, and needs the token like the rest of the API:
`pb_host_http_requests_total` by route and status, `pb_host_http_request_duration_seconds`, a histogram by route,
`pb_host_auth_failures_total` by reason (`expired`, `unknown-key`, `bad-signature`, `wrong-site`, `not-allowed`,
`missing`, …), `pb_host_tls_ask_total` by answer (`yes`, `no`), with deploy keys, `pb_host_deploy_keys` (the keys in
use) and `pb_host_deploy_keys_reload_failures_total`, and with `--domains`, `pb_host_domains` (the map's domains
served), `pb_host_domains_reload_failures_total` and `pb_host_domains_rejected_total` (entries skipped, counted once
per map).
A route is a fixed name (`GET /v1/sites/:site/deploys`, `GET /tls/ask`, `site` for every site file, `unknown-host`,
`api` for an unknown API path, `internal` for any other path at an internal name), so no client can add labels. It is written by hand (`src/observe.ts`), as the host has no runtime
dependencies.

## Storage

```
host-store/blobs/<2 hex>/<sha256>            every file of every deploy, once
host-store/sites/<site>/deploys/<id>.json    one deploy: its files (path -> hash, size) and its state
host-store/sites/<site>/site.json            the production deploy, and the history of changes to it
```

Records are written to a temporary file and renamed into place. A request's path is only ever looked up in a deploy's
file list, never joined onto a folder, and only validated site names, deploy ids and hashes become paths on disk.
Unfinished deploys are dropped after an hour; files no deploy lists are deleted once they are an hour old. One
`pb-host` process owns a root folder; to run several, give each its own.
