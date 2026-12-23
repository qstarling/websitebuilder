# Asset pipeline

`pb-assets` turns an uploaded image into the files a fast site needs: the same picture at several widths, in AVIF,
WebP and a JPEG (or PNG, for images with transparency) fallback, each named by its content hash so it can be cached
forever. It turns an uploaded 3D model (glTF or GLB) into one small, self-contained GLB (see [3D models](#3d-models)).
It is written in Go, as `website/website_overview` plans:

```sh
cd website/services/asset-pipeline
go run ./cmd/pb-assets serve                           # the upload API the editor talks to, on http://127.0.0.1:8787
go run ./cmd/pb-assets add photo.jpg logo.png chair.glb # process files into the store and print their AssetRefs as JSON
go run ./cmd/pb-assets check -verify                   # check the store, changing nothing
mkdir -p backups                                       # once: backup makes -out, not its parent
go run ./cmd/pb-assets backup -out backups/$(date +%F) # copy it, safe while the server runs
go run ./cmd/pb-assets gc status                       # the garbage collector's candidates and quarantine
go run ./cmd/pb-assets version                         # the build's version, commit, date and Go version
go run ./cmd/pb-assets health                          # exit 0 if the server on 127.0.0.1:8787 answers /healthz
```

Releases ship it as binaries and an image ([RELEASING.md](../../RELEASING.md)); installing, backing up, restoring,
checking and upgrading it are in [OPERATIONS.md](OPERATIONS.md). `serve` and `add` keep their output in a store folder (`-store`, default `./asset-store`):

```
asset-store/files/hero-640w.3f9a1c2b7d4e.avif   encoded images, named <name>-<width>w.<first 12 hex of SHA-256>.<ext>
asset-store/files/helmet.3a3c9a0f0fde.glb       optimised models, named <name>.<first 12 hex of SHA-256>.glb
asset-store/assets/img-<16 hex>.json            what each uploaded image was turned into
asset-store/assets/mdl-<16 hex>.json            what each uploaded model was turned into
```

## What happens to an upload

1. **The format is read from the bytes**, not the file name or `Content-Type`. JPEG, PNG, GIF, WebP and AVIF are
   accepted. SVG is refused, because an SVG can carry scripts.
2. **The size is checked from the header before decoding**: at most 50 megapixels and 16,384 px on a side
   (`-max-pixels`), and 25 MB per upload (`-max-upload-mb`), so a tiny file that claims to be enormous never gets
   its pixels allocated.
3. **JPEGs are turned upright** from their EXIF orientation. Only the pixels are kept, so EXIF data, GPS positions
   and colour profiles are dropped. Animated GIF, WebP and AVIF images keep their first frame (a GIF frame smaller
   than its canvas is drawn onto a transparent canvas of the full size).
4. **Widths**: every step of the ladder 320, 640, 960, 1280, 1920 and 2560 px (`-widths`) that is clearly smaller
   than the image (under 90% of it), plus the largest, capped at the image's own width. Images are never enlarged.
   No variant has more than 2560 × 2560 pixels, so a tall image's ladder tops out narrower (a 2000 × 8000 image's
   at 1280 wide): the AVIF encoder needs about 170 bytes for every pixel it encodes. Resizing uses a Catmull-Rom
   filter in premultiplied alpha, a few rows at a time.
5. **Formats**: AVIF (quality 60) and WebP (quality 80) at every width (`-formats`), plus JPEG (quality 82) or, when
   any pixel is transparent, PNG.
6. **Identity**: the asset id is `img-` plus the first 16 hex digits of the upload's SHA-256. Uploading the same image
   again returns the stored asset without re-encoding it, unless the widths, formats or quality changed.

The AVIF and WebP encoders are libavif and libwebp compiled to WebAssembly and run by
[wazero](https://wazero.io) ([gen2brain/avif](https://github.com/gen2brain/avif),
[gen2brain/webp](https://github.com/gen2brain/webp)), so the service builds with plain `go build`: no cgo and no
system libraries. AVIF is the slow part, about 10 seconds for a 6-megapixel photo; when `libavif` and `libwebp` are
installed, the same packages load them instead and run much faster.

## 3D models

A model upload is untrusted input to a C++ optimiser, so it is checked thoroughly first, and the optimiser runs in a
sandbox.

1. **Checks, all before the optimiser sees a byte** (`internal/model`, `model.Check`), in this order:
   - The format comes from the bytes: the GLB magic `glTF`, or a JSON object for a `.gltf`.
   - At most 50 MB (`-max-model-mb`). A GLB's header length must be the file's size, and its JSON and binary chunks
     must fill it exactly.
   - The JSON is at most 4 MB (not counting embedded `data:` URIs), nests at most 64 levels deep, and has at most
     100,000 objects and arrays, all checked by a scan before it is decoded, so decoding takes at most about 100 MB.
   - Only embedded data: a `.gltf` must carry its buffers and images as `data:` URIs. Any other URI names a file that
     was not uploaded (or a server to fetch), and is refused. A `data:` URI must hold the bytes it claims before it is
     decoded.
   - Every buffer view must lie inside its buffer and every accessor (sparse ones included) inside its buffer view,
     without any sum that could wrap. Every index must refer to something that exists, texture references inside
     material extensions (such as `KHR_materials_clearcoat`) included, every `texCoord` must be 0 to 15, and the nodes
     must form trees.
   - At most 2M triangles stored, 4M triangles drawn by any scene (a mesh counts once for each node that shows it;
     a scene must list each root node once), 1M vertices, 64 textures and 1000 nodes.
   - Every texture is PNG, JPEG or WebP by its bytes, and is probed like an uploaded image before any pixels are
     decoded: at most 4096 × 4096 pixels (or 8192 on a side) each, since textures are written at most 2048 on a side,
     and 128M pixels for all distinct images together, since each is decoded and encoded again. Images with the same
     bytes are counted, re-encoded and stored once.
   - Every extension in `extensionsRequired` is on the allowlist: `KHR_materials_*`, `KHR_texture_transform`,
     `KHR_mesh_quantization`, `EXT_meshopt_compression` and `EXT_texture_webp`. Draco (`KHR_draco_mesh_compression`)
     and KTX2 (`KHR_texture_basisu`) are refused by name, with a message saying how to export the model instead.
   - Every extension in `extensionsUsed` is on the allowlist too, which also takes `KHR_lights_punctual`,
     `EXT_mesh_gpu_instancing` and `KHR_xmp_json_ld`. Any other is refused, naming it, rather than dropped: a used
     extension is optional to a viewer, but dropping one (a vendor's material, say) would publish a model that looks
     different from the one exported, and an asset has nowhere to say so.
2. **One GLB**: every buffer and image is packed into the binary chunk.
3. **Textures** are re-encoded with the image code, at most 2048 px on a side. Only the pixels are kept, so EXIF and
   GPS data go; EXIF orientation is not applied, because texture coordinates address the pixels as stored.
   - Colour textures (base colour, emissive, sheen colour, specular colour) become JPEG, or PNG when any pixel is
     transparent, or with `-model-webp` WebP through `EXT_texture_webp`.
   - Every other slot (normals, metallic-roughness, occlusion, clearcoat and other extension maps) holds data that
     lossy compression would distort. Such an image becomes PNG, or lossless WebP with `-model-webp`. A JPEG one that
     needs no scaling keeps its image data as it is, without its metadata segments. An image used for both counts as
     data.
4. **Geometry**: [gltfpack](https://github.com/zeux/meshoptimizer/tree/master/gltf) quantises vertices
   (`KHR_mesh_quantization`) and compresses them with `EXT_meshopt_compression` (`-cc`), keeps named nodes (`-kn`)
   so a scene can address them, and with `-model-simplify 0.5` simplifies meshes towards half their triangles.
5. **The output is checked again**, as strictly as an upload.

gltfpack is compiled to WebAssembly (WASI) and run by [wazero](https://wazero.io), like the AVIF and WebP encoders, so
the service still builds with plain `go build`, and a model that trips a bug in gltfpack can only reach the module's
own memory. Each run gets a fresh instance with a memory cap (`-model-memory-mb`, default 512), a deadline after
which wazero stops it (`-model-timeout`, default 2m), a new temporary folder as its whole filesystem, and no
environment, network, clock or randomness. A model over either limit is refused as too complex.

**Accepted risk: disk writes in the sandbox are not capped.** Only gltfpack's output is capped (100 MB, when it is read
back). A module that a model had taken over could keep writing files in its temporary folder until its deadline: at
most the disk's write speed times `-model-timeout`, for each model being processed at once (`-concurrency`). Point
`TMPDIR` at a size-limited filesystem, such as a tmpfs mounted with `size=`, or a volume of its own. The folder is
removed after every run, whether it succeeded or not.

A model waits for room in the same memory budget as images, weighed from its size, its largest texture and the whole
gltfpack memory cap, since a hostile model can use all of it: at least 576 MB, so the default 2 GB budget runs three
models at once. The largest model the checks accept (56 MB, 2M triangles, simplified by half) needs between 320 and
384 MB of it and takes 30 seconds.

| Sample | In | Out | Time |
| --- | --- | --- | --- |
| DamagedHelmet (Khronos sample; 15k triangles, five 2048² textures) | 3.77 MB | 2.47 MB, JPEG textures | 1.5 s |
| the same, `-model-webp` | 3.77 MB | 1.41 MB | 9.4 s |
| a UV sphere of 979k triangles, no textures | 27.5 MB | 2.85 MB | 6.8 s |

The asset id is `mdl-` plus the first 16 hex digits of the upload's SHA-256, and its AssetRef carries a `model` object:

```json
{
  "id": "mdl-a1e3b04de97b11de",
  "type": "model",
  "url": "http://127.0.0.1:8787/files/helmet.3a3c9a0f0fde.glb",
  "hash": "sha256:a1e3b04de97b11de…",
  "mimeType": "model/gltf-binary",
  "model": {
    "file": "helmet.3a3c9a0f0fde.glb", "bytes": 2472660, "sha256": "3a3c9a0f0fdec18f…",
    "triangles": 15452, "vertices": 14342, "textures": 5,
    "bounds": { "min": [-0.947, -0.901, -1.187], "max": [0.943, 0.901, 0.813] },
    "extensions": ["EXT_meshopt_compression", "KHR_mesh_quantization", "KHR_texture_transform"]
  },
  "metadata": { "originalName": "helmet.glb", "originalFormat": "glb", "originalBytes": 3773916 }
}
```

`bounds` is the default scene's axis-aligned box after node transforms (quantisation moves part of the geometry's
scale into them), and every coordinate must lie within ±1,000,000. `extensions` are the GLB's `extensionsUsed`;
gltfpack adds `KHR_texture_transform` when it quantises texture coordinates.

### Where gltfpack.wasm comes from

`internal/model/gltfpack/gltfpack.wasm` (324,544 bytes, SHA-256
`f39ae7c20d4bebe4118d6c6cf78a3656a7752d8c8ede46115b61a784e6eae7df`) is built by `scripts/build-gltfpack.sh` from
meshoptimizer's tag `v1.3` (commit `9e1f07b159d3cb777f1c67ed31fc11fd117986f4`, MIT licence, shipped next to it as
`LICENSE.md`) with wasi-sdk 32 (`wasi-sdk-32.0-x86_64-linux.tar.gz`, SHA-256
`55fc523ebfbc98f69d1034fcfcb83d1ff5610cd9ab7eceef6cd097a30ba4ef93`), the release meshoptimizer's own npm build uses.
The build is reproducible: running the script again gives the same bytes, and a test pins the checksum. It differs
from upstream's `gltf/library.wasm` only in being a WASI command (`_start`) that imports the standard
`wasi_snapshot_preview1` functions. The `.wasm` in the gltfpack npm package does not run under wazero: it is a
library that imports renamed WASI functions (`path_open32`, `fd_seek32`) only its own JavaScript host provides.

## The HTTP API

| Request | Answer |
| --- | --- |
| `POST /v1/assets` with the image or model as the `file` field of a multipart form, or as the raw body (`?name=photo.jpg`), and the header `X-PB-Upload: 1` | `201` with the AssetRef, or `200` if the file was already there |
| `GET /v1/assets/{id}` | The AssetRef |
| `GET /files/{name}` | The file, with `Cache-Control: public, max-age=31536000, immutable` and an `ETag`. A `.glb` also has `Access-Control-Allow-Origin: *`, since 3D viewers fetch it from whatever site it is published on. |
| `GET /healthz` | `ok` |
| `GET /metrics` | Prometheus metrics (below), with the token when one is set |
| `POST /v1/admin/gc` | pb-api's mark, with a gc token and deploy keys ([Garbage collection](#garbage-collection)): the report |

Errors are JSON, `{"error": {"code": "...", "message": "..."}}`, with codes `unsupported-format` (415), `too-large`
(413), `too-many-pixels` and `corrupt` (422), `corrupt-model`, `model-too-complex` and `unsupported-extension` (422,
for models), `unauthorized` (401), `forbidden-origin` and `missing-upload-header`
(403), `bad-host` (421) and `bad-request` (400). The messages are written to be shown to the person uploading.

```sh
curl -H 'X-PB-Upload: 1' -F file=@photo.jpg http://127.0.0.1:8787/v1/assets
```

### Logs, request IDs and metrics

Every answer has an `X-Request-ID` header: the client's own, when it sent one of 1 to 128 letters, digits and
`-_.:/` (so a proxy's ID ties its log to this one), or else a new random one. Each request is logged once, with that
ID, its method, matched route, path, status, size and time, and each line an upload writes carries the same ID.
`-log-format json` writes one JSON object a line instead of `key=value` text. Logs never hold the token, headers or
query strings.

`GET /metrics` answers in the Prometheus text format: `pb_assets_http_requests_total` by route and status,
`pb_assets_http_request_duration_seconds` (a histogram) by route, the uploads waiting for a turn and being processed
(`pb_assets_uploads_waiting`, `pb_assets_uploads_active`), the memory budget's size, use and queue
(`pb_assets_memory_budget_bytes`, `..._used_bytes`, `..._waiting`) and how long uploads waited for it
(`pb_assets_memory_budget_wait_seconds`, by image or model), and with deploy keys, the keys in use
(`pb_assets_deploy_keys`), the key file's failed reloads (`pb_assets_deploy_keys_reload_failures_total`) and the garbage
collector's candidates and work (`pb_assets_gc_candidates`, `pb_assets_gc_quarantined_total`, `pb_assets_gc_deleted_total`). It needs the token when one is set, as a scraper's
bearer token. The exposition is written by hand (`internal/observe`): a few counters, gauges and histograms do not
warrant the Prometheus client library and its dozen modules.

### Who can upload

Every web page open in your browser can reach `127.0.0.1`, and CORS does not stop a page from sending a form there
(it only hides the answer). So an upload is refused unless all of these hold:

- **Its `Origin`, when it has one, is in `-allow-origin`** (by default the editor's dev server, `http://localhost:5173`
  and `http://127.0.0.1:5173`). Browsers send `Origin` with every cross-site POST; curl sends none.
- **It has the header `X-PB-Upload: 1`.** A form cannot send headers, and a script on another site can only after
  the browser asks the server first, which it answers only for the allowed origins.
- **Its `Host` is a loopback name, `-public-url`'s host, or in `-allow-host`.** This applies to every request, and
  stops DNS rebinding (another site's name pointed at your machine). Pass `-allow-host 192.168.1.20` to reach the
  server by another name or address, or `-allow-host '*'` behind a proxy that checks it.
- **It has an upload token from pb-api, or the token, when either is configured** (`Authorization: Bearer <token>`;
  see below). Reading never needs one: `GET /files/*` and `GET /v1/assets/{id}` stay public, since the files end up on
  public sites and their names are content hashes, which nobody can guess before the file is published. The server
  refuses to listen on anything but a loopback address, or to allow every origin (`-allow-origin '*'`), without a
  token or deploy keys unless given `-allow-no-token`.

### Upload tokens and quotas

With `-deploy-keys` (or `$PB_ASSETS_DEPLOY_KEYS`), pb-api's public key list from `pb-api keys generate` or
`keys public` (or `GET /api/v1/deploy-keys`' `{"items": [...]}`; each kid must be its key's), uploads take
pb-api's upload tokens (`pbdt1.…`, see pb-api's README), which the editor gets for whoever is signed in. A token must
be signed by one of the keys, for `aud` `pb-assets`, unexpired (60 seconds of skew), with `act` `upload`. The upload
then counts against its user (`sub`) and their quota (`qb`):

- **A ledger** in the store folder, `ledger.jsonl`, records the size of every distinct file each user uploaded, by the
  upload's SHA-256, so the same file counts once however often it is sent. An upload that would pass the quota is
  refused with `403 quota-exceeded` before it is processed. Reserving, recording and releasing happen under one lock,
  and a reservation counts until it is recorded (stored) or released (refused), so two uploads racing for the last
  bytes cannot both get them. A second upload of a file that is still being processed joins the first one's
  reservation: whichever stores the file records it, and the bytes stay reserved until both have ended.
- The ledger is one JSON line per file, `{"sub":"usr_…","sha256":"<64 hex>","bytes":N}`, appended in one write and
  synced as each upload is stored, so an upload costs the same however long the ledger is. When the garbage collector
  (below) deletes an asset, a line with `"freed":true` gives its bytes back; lines are read in order, so a file
  freed and uploaded again counts once. An older pb-assets reads a freed line as a repeat and ignores it, so a
  downgrade only overcharges. Lines are never removed, so it never needs compacting; at about 100 bytes a line, a million uploads take about
  100 MB, read once at start. A last line cut short by a crash is cut off at start, with a warning; a bad line anywhere
  else stops the server from starting, naming the line. M3's `ledger.json` is converted the first time, and kept as
  `ledger.json.migrated`. Only one pb-assets process may use a store folder: the ledger takes no lock.
- **At most 600 uploads an hour** per user (`-uploads-per-hour`; `429 rate-limited`, with `Retry-After`), enough to
  import a site with a few hundred images.
- The key file is read every 30 seconds and used again when its content changes, so a key rotation needs no
  restart; a file that cannot be read or parsed keeps the last keys, and is logged and counted once per broken
  content or error.
- Refusals are `401 token-expired`, `401 token-invalid` or `403 not-allowed`. A token signed with a key the file no
  longer lists (after a rotation) is answered `401 token-expired`, so the client asks pb-api for a new one. Log lines of an upload carry its `sub`
  and `jti`, never the token. This verifier is pb-api's, in `internal/uploadtoken`, and runs pb-api's shared vectors.

### Garbage collection

With deploy keys, pb-api marks the assets still in use (`POST /v1/admin/gc`, with a pbdt1 token for `aud`
`pb-assets`, `act` `gc` and `sub` `pb-api`, gzipped JSON): every asset id, upload hash and file name any kept
version of any project uses, and every file pb-host's deploys link. pb-assets then collects only **owned** assets,
those some user's quota holds in the ledger; ones made with `add` or the legacy token are never collected.

- An owned asset that is not in the mark, and was uploaded or restored more than `-gc-grace` (30d) ago, becomes a
  candidate. One still a candidate `-gc-grace` later is quarantined: its record, and the files no other record
  names, move to `gc/quarantine/<date>/`, and it is no longer served. Uploading it again sets its record's time to
  now, before the upload is answered, so its grace period starts again even across a restart; an upload in
  progress, or one that begins during the mark, keeps it where it is too. When marks are more than `-gc-max-gap` (72h) apart, every candidate starts again, so missed
  runs never shorten the grace period.
- A quarantined asset is deleted `-gc-quarantine` (7d) after its day, and its quota freed. The quota is noted as
  owed (`unfreed` in `gc/state.json`, kept, even by `gc reset-instance`, until it is given back), then the day's
  folder is removed and synced, and only then is the quota given back: a purge stopped part way leaves no copy to
  restore whose charge was released, and the next mark gives back what it did not. Freeing waits under the
  ledger's lock for any upload of the same file: while one is under way, or the asset is quarantined again on a later
  day, the charge stays, and a later mark frees it unless that upload stored the asset again.
  `pb-assets gc restore <id>` puts it back meanwhile, and so does a mark that names it; `pb-assets gc status` lists
  the state.
- An asset is in the mark when its id, its upload hash or one of its files is. Files are matched by their content
  hash and extension, ignoring the slug, so a name pb-api's text scan ran on from the text before it still counts.
  The files pb-host's deploys link come `scoped`, by site with the site's members and the users who made its kept deploys: they keep an asset only when one
  of those users holds it in the ledger, so one site's published text cannot keep another user's asset or bring it
  back from the quarantine.
  A file a record stored during the mark names is never moved: uploads wait while the collector moves files.
- A mark is refused (`409`) when its live set is empty (`empty-live-set`), when it comes from another pb-api than the
  first one the store saw (`foreign-instance`: the id is kept in `gc/state.json`; `pb-assets gc reset-instance` takes a new one), or when it would quarantine more
  than `-gc-max-fraction` (10%) of owned assets, rounded down (`too-many`), unless pb-api forces it: a store with
  fewer than 10 owned assets quarantines only with a forced mark. A dry-run mark changes nothing
  and reports what it would do.
- Files no record names (an earlier version of an asset) are never deleted. `gc/events.jsonl` logs each quarantine,
  delete, restore and reset. A mark holds `<store>/.gc-lock`, which `gc restore`, `gc reset-instance` and `backup` wait for,
  so they are safe while the server runs.

`$PB_ASSETS_TOKEN`, the legacy single token, still works beside the keys, with no quota; the server warns about it at
start. With keys and no legacy token, `/metrics` needs `$PB_ASSETS_METRICS_TOKEN`.

### Memory and CPU

At most `-concurrency` uploads (default 2) are read and processed at once; more wait before their bodies are read.
Processing then waits for room in a memory budget (`-memory-budget-mb`, default 2048), weighed by an estimate from
the image's header: about 12 bytes per source pixel to decode, plus about 170 per pixel of the largest variant for
AVIF (25 without it). The largest image the defaults accept is estimated at 1.7 GB, so such images take turns while
small ones run side by side; one larger than the whole budget runs alone. The server also sets Go's soft memory limit
to the budget plus 512 MB, unless `$GOMEMLIMIT` is set. Two uploads of a 7000 × 7000 PNG (150 KB each) at once peak
at about 1.8 GB.

Each image still takes real CPU: that 7000 × 7000 PNG takes about 15 seconds of it, most of it the AVIF encoder.

File URLs in AssetRefs are `<public-url>/files/<name>`, where `-public-url` defaults to `http://<addr>`. Set it to
the address the server is reached at when it runs behind a proxy or on a host of its own.

## The AssetRef

What the API returns is an `AssetRef` from `website/schema/site-document.schema.json`, ready to go in a document's
`assets`. A test (`internal/pipeline/schema_test.go`) fails if it stops fitting the schema.

Each variant's `sha256` is its file's full SHA-256 (the name carries only the first 12 hex digits), which publishing
checks a bundled copy against. Asset records stored before the field existed get it from their files when read.

```json
{
  "id": "img-630b6c43f279a001",
  "type": "image",
  "url": "http://127.0.0.1:8787/files/hero-2560w.493faccae758.jpg",
  "hash": "sha256:630b6c43…",
  "mimeType": "image/jpeg",
  "width": 3000,
  "height": 2000,
  "variants": [
    { "url": "http://127.0.0.1:8787/files/hero-320w.72cf508c0384.avif", "file": "hero-320w.72cf508c0384.avif",
      "mimeType": "image/avif", "width": 320, "height": 213, "bytes": 12133, "sha256": "72cf508c0384…" }
  ],
  "metadata": { "originalName": "hero.jpg", "originalFormat": "jpeg", "originalBytes": 533284 }
}
```

## Layout

| Package | What it does |
| --- | --- |
| `internal/imaging` | Format sniffing, bounded decoding, EXIF orientation, resizing, encoding |
| `internal/pipeline` | One upload in, every variant out: the width ladder, file names, fingerprints, AssetRefs |
| `internal/model` | glTF/GLB validation, normalising to one GLB, texture re-encoding, model AssetRefs |
| `internal/model/gltfpack` | gltfpack in its wazero sandbox, and the embedded `.wasm` |
| `internal/store` | The content-addressed folder: atomic writes, immutable files, per-asset locking |
| `internal/server` | The HTTP API, CORS, the tokens, the quota ledger and limits |
| `internal/gc` | Garbage collection: candidates, quarantine, deletion and restore |
| `internal/uploadtoken` | Checks pb-api's upload tokens |
| `cmd/pb-assets` | The command line |

Run the checks with `gofmt -l .`, `go vet ./...` and `go test -race ./...`; CI runs them on every pull request.
