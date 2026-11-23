# websitebuilder

A web builder for a portfolio blog: a visual editor that saves sites as JSON documents, a renderer that turns those
documents into HTML and CSS, a Rust layout solver compiled to WebAssembly, and a publisher that writes the result out as
a static site.

Everything lives in [`website/`](website/), a pnpm + Turborepo monorepo with one Rust crate.

## What exists today

| Path | Package | What it does |
| --- | --- | --- |
| `website/schema/` | | JSON Schemas for the site document, content and theme tokens. The single source of truth for the data model. |
| `website/packages/schema-ts/` | `@portfolio-blog/schema-ts` | Generates TypeScript types and runtime validators from the schemas (`pnpm run generate`). |
| `website/packages/document/` | `@portfolio-blog/document` | The `SiteDocument` model: factories, node helpers, validation, (de)serialization and migrations. |
| `website/packages/renderer/` | `@portfolio-blog/renderer` | Renders a page to HTML and CSS: design tokens as custom properties, per-breakpoint layout as media queries. |
| `website/crates/layout-solver/` | (Rust crate) | Computes where every node's box lands at any width, using the same rules the renderer writes as CSS. |
| `website/packages/layout/` | `@portfolio-blog/layout` | The layout solver built to WebAssembly, with a typed API for solving, hit-testing and snapping. |
| `website/packages/publisher/` | `@portfolio-blog/publisher` | Turns a document into the files of a static site (pages, sitemap, robots.txt) and packs them into a zip. |
| `website/apps/editor/` | `@portfolio-blog/editor` | The visual editor (SolidJS + Vite): keep several projects in the browser, edit pages, layout and reusable components, preview, and download the published site. |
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

## Working on it

- Change the data model in `website/schema/*.json`, then run `pnpm run generate`. CI fails if the generated files are
  stale (`pnpm run generate:check`).
- The renderer and the layout solver must agree. `packages/layout/src/parity.test.ts` lays out rendered pages in
  Chromium and compares every box with the solver; it needs `pnpm --filter @portfolio-blog/layout exec playwright
  install chromium` once.
- Rust checks: `cargo fmt --all --check`, `cargo clippy --locked --all-targets -- -D warnings` and `cargo test --locked`,
  run from `website/`.
- CI (`.github/workflows/ci.yml`) runs all of the above on every pull request.
