# Asset pipeline

`pb-assets` turns an uploaded image into the files a fast site needs: the same picture at several widths, in AVIF,
WebP and a JPEG (or PNG, for images with transparency) fallback, each named by its content hash so it can be cached
forever. It is written in Go, as `website/website_overview` plans, and has two commands:

```sh
cd website/services/asset-pipeline
go run ./cmd/pb-assets serve                 # the upload API the editor talks to, on http://127.0.0.1:8787
go run ./cmd/pb-assets add photo.jpg logo.png # process files into the store and print their AssetRefs as JSON
```

Both keep their output in a store folder (`-store`, default `./asset-store`):

```
asset-store/files/hero-640w.3f9a1c2b7d4e.avif   encoded images, named <name>-<width>w.<first 12 hex of SHA-256>.<ext>
asset-store/assets/img-<16 hex>.json            what each uploaded image was turned into
```

## What happens to an upload

1. **The format is read from the bytes**, not the file name or `Content-Type`. JPEG, PNG, GIF, WebP and AVIF are
   accepted. SVG is refused, because an SVG can carry scripts.
2. **The size is checked from the header before decoding**: at most 50 megapixels and 16,384 px on a side
   (`-max-pixels`), and 25 MB per upload (`-max-upload-mb`), so a tiny file that claims to be enormous never gets
   its pixels allocated.
3. **JPEGs are turned upright** from their EXIF orientation. Only the pixels are kept, so EXIF data, GPS positions
   and colour profiles are dropped. Animated GIF, WebP and AVIF images keep their first frame.
4. **Widths**: every step of the ladder 320, 640, 960, 1280, 1920 and 2560 px (`-widths`) that is clearly smaller
   than the image (under 90% of it), plus the largest, capped at the image's own width. Images are never enlarged.
   Resizing uses a Catmull-Rom filter in premultiplied alpha.
5. **Formats**: AVIF (quality 60) and WebP (quality 80) at every width (`-formats`), plus JPEG (quality 82) or, when
   any pixel is transparent, PNG.
6. **Identity**: the asset id is `img-` plus the first 16 hex digits of the upload's SHA-256. Uploading the same image
   again returns the stored asset without re-encoding it, unless the widths, formats or quality changed.

The AVIF and WebP encoders are libavif and libwebp compiled to WebAssembly and run by
[wazero](https://wazero.io) ([gen2brain/avif](https://github.com/gen2brain/avif),
[gen2brain/webp](https://github.com/gen2brain/webp)), so the service builds with plain `go build`: no cgo and no
system libraries. AVIF is the slow part, about 10 seconds for a 6-megapixel photo; when `libavif` and `libwebp` are
installed, the same packages load them instead and run much faster.

## The HTTP API

| Request | Answer |
| --- | --- |
| `POST /v1/assets` with the image as the `file` field of a multipart form, or as the raw body (`?name=photo.jpg`) | `201` with the AssetRef, or `200` if the image was already there |
| `GET /v1/assets/{id}` | The AssetRef |
| `GET /files/{name}` | The file, with `Cache-Control: public, max-age=31536000, immutable` and an `ETag` |
| `GET /healthz` | `ok` |

Errors are JSON, `{"error": {"code": "...", "message": "..."}}`, with codes `unsupported-format` (415), `too-large`
(413), `too-many-pixels` and `corrupt` (422), `unauthorized` (401) and `bad-request` (400). The messages are written
to be shown to the person uploading.

Uploads need a token when `$PB_ASSETS_TOKEN` is set (`Authorization: Bearer <token>`); reading never does, since the
files end up on a public site. The server refuses to listen on anything but a loopback address without a token
unless given `-allow-no-token`. Browser access is limited to the origins in `-allow-origin` (by default the editor's
dev server, `http://localhost:5173`). At most `-concurrency` images (default 2) are processed at once; more wait.

File URLs in AssetRefs are `<public-url>/files/<name>`, where `-public-url` defaults to `http://<addr>`. Set it to
the address the server is reached at when it runs behind a proxy or on a host of its own.

## The AssetRef

What the API returns is an `AssetRef` from `website/schema/site-document.schema.json`, ready to go in a document's
`assets`. A test (`internal/pipeline/schema_test.go`) fails if it stops fitting the schema.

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
      "mimeType": "image/avif", "width": 320, "height": 213, "bytes": 12133 }
  ],
  "metadata": { "originalName": "hero.jpg", "originalFormat": "jpeg", "originalBytes": 533284 }
}
```

## Layout

| Package | What it does |
| --- | --- |
| `internal/imaging` | Format sniffing, bounded decoding, EXIF orientation, resizing, encoding |
| `internal/pipeline` | One upload in, every variant out: the width ladder, file names, fingerprints, AssetRefs |
| `internal/store` | The content-addressed folder: atomic writes, immutable files, per-asset locking |
| `internal/server` | The HTTP API, CORS, the upload token and limits |
| `cmd/pb-assets` | The command line |

Run the checks with `gofmt -l .`, `go vet ./...` and `go test -race ./...`; CI runs them on every pull request.
