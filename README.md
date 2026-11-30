# websitebuilder

A web builder for a portfolio blog: a visual editor that saves sites as JSON documents, a renderer that turns those
documents into HTML and CSS, a Rust layout solver compiled to WebAssembly, and a publisher that writes the result out as
a static site.

Everything lives in [`website/`](website/), a pnpm + Turborepo monorepo with one Rust crate.

## What exists today

| Path | Package | What it does |
| --- | --- | --- |
| `website/schema/` | | JSON Schemas for the site document, posts and projects, and theme tokens. The single source of truth for the data model. |
| `website/packages/schema-ts/` | `@portfolio-blog/schema-ts` | Generates TypeScript types and runtime validators from the schemas (`pnpm run generate`). |
| `website/packages/document/` | `@portfolio-blog/document` | The `SiteDocument` model: factories, node and post/project helpers, validation, (de)serialization and migrations. |
| `website/packages/renderer/` | `@portfolio-blog/renderer` | Renders a page to HTML and CSS: design tokens as custom properties, per-breakpoint layout as media queries. Also renders post and project pages (Markdown bodies), their listing pages, and a page per tag, and animations as CSS keyframes. |
| `website/crates/layout-solver/` | (Rust crate) | Computes where every node's box lands at any width, using the same rules the renderer writes as CSS. |
| `website/packages/layout/` | `@portfolio-blog/layout` | The layout solver built to WebAssembly, with a typed API for solving, hit-testing and snapping. |
| `website/packages/publisher/` | `@portfolio-blog/publisher` | Turns a document into the files of a static site (pages, published posts and projects, listing and tag pages, sitemap, RSS feed, robots.txt) and packs them into a zip. Adds the small in-view animation script only to sites that use it. |
| `website/apps/editor/` | `@portfolio-blog/editor` | The visual editor (SolidJS + Vite): keep several projects in the browser, edit pages, layout, styles (fonts, colors, spacing, borders, shadows; per breakpoint), the theme (every design token group, with a live canvas) and reusable components, animations (timelines, keyframes and what starts them, played on the canvas), write blog posts and portfolio projects, preview, and download the published site. |
| `website/apps/cli/` | `@portfolio-blog/cli` | The `pb` command: `pb publish <document.json> --out <dir>` writes a site to disk; `pb deploy`, `pb deploys` and `pb promote` send it to a host. |
| `website/apps/host/` | `@portfolio-blog/host` | `pb-host`: hosts published sites, each at its own subdomain, with a preview address for every deploy, and promotes or rolls back production. See its [README](website/apps/host/README.md). |
| `website/services/asset-pipeline/` | (Go module) | `pb-assets`: turns uploaded images into responsive AVIF, WebP and JPEG/PNG variants named by their content hash, validates uploaded glTF/GLB models and optimises them into one meshopt-compressed GLB, and serves the upload API the editor uses. See its [README](website/services/asset-pipeline/README.md). |

[`website/website_overview`](website/website_overview) describes the **target architecture** for the whole platform.
Parts of it are not built yet: the 3D and interaction layer, and the Go security and infrastructure layer (the host
has a single deploy token, not accounts).

## Getting started

You need Node 22, pnpm (the version is pinned in `website/package.json`; `corepack enable` picks it up) and Rust via
[rustup](https://rustup.rs), which installs the toolchain and `wasm32-unknown-unknown` target pinned in
`website/rust-toolchain.toml` on first use.

```sh
cd website
pnpm install
pnpm run build      # builds every package, including the Wasm solver
pnpm run test
pnpm run lint
pnpm run coverage   # the tests again, with a coverage table per package (HTML report in coverage/)
```

Run the editor:

```sh
pnpm --filter @portfolio-blog/editor dev
```

Publish a document from the command line:

```sh
pnpm --filter @portfolio-blog/cli build
node apps/cli/dist/bin.js publish my-site.json --out dist-site --site-url https://example.com
```

The CLI only writes inside `--out`, refuses to follow symlinks that lead outside it, and removes files an earlier
publish wrote that are no longer produced.

## Hosting and previews

`pb-host` ([`website/apps/host`](website/apps/host/README.md)) serves published sites. Every deploy gets a preview
address of its own, and production is whichever deploy you make live, so promoting a preview and rolling back are the
same step:

```sh
pnpm --filter @portfolio-blog/host build
node apps/host/dist/bin.js serve                                  # sites at http://<site>.localhost:8790

node apps/cli/dist/bin.js deploy my-site.json --site blog         # prints the preview's address
node apps/cli/dist/bin.js promote <deploy-id> --site blog         # makes it live at http://blog.localhost:8790
node apps/cli/dist/bin.js deploy my-site.json --site blog --prod  # deploy straight to production
```

In the editor, the publish dialog's **Host** section takes the site name, the host's address and its deploy token;
**Deploy preview** and **Deploy live** send the site there, and **Make it live** promotes the preview it shows. Images
are copied into the deploy. To run the host on a server, set `$PB_HOST_TOKEN` and point a wildcard DNS name at it;
its README lists the options.

## Posts and projects

Blog posts and projects live in the document's `content` (see `website/schema/content.schema.json`). Each item has a
title, a route, an optional excerpt, tags and cover image, and a Markdown `body`. An item without `publishedAt` is a
draft: it stays in the document but is not published. Each collection can have a listing page (`postsListing`,
`projectsListing`) that lists its published items, newest first.

The publisher writes one page per published item and one per listing, adds them to `sitemap.xml` with their dates,
and fails (writing nothing) if an item's route clashes with a page or another item. Markdown is rendered by the
renderer's own small, safe renderer: raw HTML in a body is shown as text, links go through the same URL checks as
the rest of the site, and images (in the body or as a cover) must be absolute `https://` addresses; only image
elements on pages go through the asset pipeline so far.

A collection with a listing page also gets tag pages: `<listing>/tags` lists every tag of its published items, and
`<listing>/tags/<slug>` lists the items with that tag (`Web Dev` becomes `/blog/tags/web-dev`; tags that differ only
in case or punctuation share a page). Tags on posts link to their pages. Tags used only on drafts get no page.

When the site's address is known (`--site-url` on the CLI, or "Site address" in the editor's publish dialog) and the
posts have a listing page, the publisher also writes `feed.xml`, an RSS 2.0 feed of the 20 newest posts with their
excerpts and tags, and every page links to it from its `<head>`.

## Animations

A document's `animations` are timelines: a type (`fade`, `slide`, `scale`, `rotate` or `custom`), keyframes at
times from 0 to 1, a duration, a delay and an easing. A node plays timelines through its `animations` list, each
with a trigger: `load` (when the page loads), `hover` (while hovered) or `in-view` (the first time it scrolls into
view), and optionally a number of plays or `infinite`. A preset whose keyframes are empty plays its built-in motion.

The renderer writes each timeline as a CSS `@keyframes` rule and each node's animations as `animation` rules, all
inside `@media screen and (prefers-reduced-motion: no-preference)`, so visitors who ask for reduced motion see none
and a printed page shows everything as it is. Hover animations also need `(hover: hover)`, since on a touch screen
`:hover` sticks after a tap. Keyframes
may only animate opacity, `translate`, `scale`, `rotate`, `transform`, `filter`, colours and `box-shadow`, and their
values pass the same checks as styles. `load` and `hover` are plain CSS. `in-view` needs
`assets/in-view.<hash>.js`, which the publisher writes, and links from the pages that use it, only when some page
does; it is an external file, so a `script-src 'self'` policy allows it. Pages load it in their head, before the first
paint, so nothing is painted and then snapped back to its first keyframe. Elements are only held at their first
keyframe once the script runs, so with JavaScript off, or if the script fails to load, everything is shown, unanimated.

In the editor, the **Animation** section of an element's properties adds a new or existing timeline, picks what
starts it, and opens the timeline to edit its type, timing and keyframes. The canvas holds the page's animations
still while you edit; **Play**, and every change to a timeline, plays it on the selected element. A timeline can
play on many elements; deleting it removes it from all of them.

## Images

Image elements get their pictures from the asset pipeline (`website/services/asset-pipeline`, in Go):

```sh
cd website/services/asset-pipeline
go run ./cmd/pb-assets serve      # http://127.0.0.1:8787, keeping files in ./asset-store
```

It takes uploads only from the editor: from the origins in `-allow-origin` (by default the dev server,
`http://localhost:5173`), with a header a form on another website cannot send. If the editor runs at another address,
start the server with `-allow-origin <that address>`.

In the editor, select an image element and use **Upload image…**. The pipeline makes AVIF, WebP and JPEG (or PNG)
copies at up to six widths and returns an asset that lists them; the element then shows it from the document's
`assets`. The renderer writes such an image as a `<picture>` with a `srcset` per format and a `sizes` taken from the
element's width at each breakpoint, so a browser fetches the smallest file that is sharp at the size it is shown.
The `<img>` gets `width` and `height`, so the page does not jump when it loads.

When publishing, the images can be copied into the site (`assets/<file>`) or left on the asset server:

- In the editor's publish dialog, **Include images in the site** (on by default) fetches them from the asset server
  into the zip.
- `pb publish doc.json --out site --asset-store website/services/asset-pipeline/asset-store` copies them from the
  store; `--bundle-assets` downloads them instead.

Every copied file is checked against the hash in its name, and if any is missing or wrong nothing is written. Without
bundling, pages link to the asset server, and publishing warns when that is `localhost`, which visitors cannot reach.

## Working on it

- Change the data model in `website/schema/*.json`, then run `pnpm run generate`. CI fails if the generated files are
  stale (`pnpm run generate:check`).
- The renderer and the layout solver must agree. `packages/layout/src/parity.test.ts` lays out rendered pages in
  Chromium and compares every box with the solver; it needs `pnpm --filter @portfolio-blog/layout exec playwright
  install chromium` once.
- Rust checks: `cargo fmt --all --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked`,
  run from `website/`.
- Go checks for the asset pipeline: `gofmt -l .`, `go vet ./...` and `go test -race ./...`, run from
  `website/services/asset-pipeline/`.
- CI (`.github/workflows/ci.yml`) runs all of the above on every pull request.
