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
| `website/packages/renderer/` | `@portfolio-blog/renderer` | Renders a page to HTML and CSS: design tokens as custom properties, per-breakpoint layout as media queries. Also renders post and project pages (Markdown bodies), their listing pages, and a page per tag. |
| `website/crates/layout-solver/` | (Rust crate) | Computes where every node's box lands at any width, using the same rules the renderer writes as CSS. |
| `website/packages/layout/` | `@portfolio-blog/layout` | The layout solver built to WebAssembly, with a typed API for solving, hit-testing and snapping. |
| `website/packages/publisher/` | `@portfolio-blog/publisher` | Turns a document into the files of a static site (pages, published posts and projects, listing and tag pages, sitemap, RSS feed, robots.txt) and packs them into a zip. |
| `website/apps/editor/` | `@portfolio-blog/editor` | The visual editor (SolidJS + Vite): keep several projects in the browser, edit pages, layout and reusable components, write blog posts and portfolio projects, preview, and download the published site. |
| `website/apps/cli/` | `@portfolio-blog/cli` | The `pb` command: `pb publish <document.json> --out <dir>` writes a site to disk. |

[`website/website_overview`](website/website_overview) describes the **target architecture** for the whole platform.
Parts of it are not built yet: the 3D and interaction layer, the Go asset pipeline, the Go security and infrastructure
layer, and a hosted publisher API (publishing today is the `publisher` library plus the CLI and the editor's download).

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

## Posts and projects

Blog posts and projects live in the document's `content` (see `website/schema/content.schema.json`). Each item has a
title, a route, an optional excerpt, tags and cover image, and a Markdown `body`. An item without `publishedAt` is a
draft: it stays in the document but is not published. Each collection can have a listing page (`postsListing`,
`projectsListing`) that lists its published items, newest first.

The publisher writes one page per published item and one per listing, adds them to `sitemap.xml` with their dates,
and fails (writing nothing) if an item's route clashes with a page or another item. Markdown is rendered by the
renderer's own small, safe renderer: raw HTML in a body is shown as text, links go through the same URL checks as
the rest of the site, and images (in the body or as a cover) must be absolute `https://` addresses, because the
publisher does not copy image files.

A collection with a listing page also gets tag pages: `<listing>/tags` lists every tag of its published items, and
`<listing>/tags/<slug>` lists the items with that tag (`Web Dev` becomes `/blog/tags/web-dev`; tags that differ only
in case or punctuation share a page). Tags on posts link to their pages. Tags used only on drafts get no page.

When the site's address is known (`--site-url` on the CLI, or "Site address" in the editor's publish dialog) and the
posts have a listing page, the publisher also writes `feed.xml`, an RSS 2.0 feed of the 20 newest posts with their
excerpts and tags, and every page links to it from its `<head>`.

## Working on it

- Change the data model in `website/schema/*.json`, then run `pnpm run generate`. CI fails if the generated files are
  stale (`pnpm run generate:check`).
- The renderer and the layout solver must agree. `packages/layout/src/parity.test.ts` lays out rendered pages in
  Chromium and compares every box with the solver; it needs `pnpm --filter @portfolio-blog/layout exec playwright
  install chromium` once.
- Rust checks: `cargo fmt --all --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked`,
  run from `website/`.
- CI (`.github/workflows/ci.yml`) runs all of the above on every pull request.
