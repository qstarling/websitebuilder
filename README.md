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
| `website/crates/vector-geometry/` | (Rust crate) | The vector editor's geometry: SVG path data, bounds, hit testing and transforms of a vector's shapes. |
| `website/crates/scene-interaction/` | (Rust crate) | The interaction maths of a published 3D scene: the orbit camera (damping, limits, goals, auto-rotation), which keys do what, and where hotspots land on screen. Stateless. See its [README](website/crates/scene-interaction/README.md). |
| `website/crates/wasm-json-bridge/` | (Rust crate) | The Wasm exports the crates above answer JSON requests through. |
| `website/packages/layout/` | `@portfolio-blog/layout` | The layout solver built to WebAssembly, with a typed API for solving, hit-testing and snapping; and the vector geometry as a second module (`@portfolio-blog/layout/vector`), loaded on demand. |
| `website/packages/scene-runtime/` | `@portfolio-blog/scene-runtime` | What a published page with a 3D scene loads: a 1 KB boot script, the viewer (three.js and its glTF loader) and the scene-interaction Wasm, each named by its hash. Also three.js, the module and the viewer's lights for the editor. |
| `website/packages/publisher/` | `@portfolio-blog/publisher` | Turns a document into the files of a static site (pages, published posts and projects, listing and tag pages, sitemap, RSS feed, robots.txt) and packs them into a zip. Adds the small motion script, and the 3D scene runtime, only to sites that use them. |
| `website/apps/editor/` | `@portfolio-blog/editor` | The visual editor (SolidJS + Vite): keep several projects in the browser, edit pages, layout, styles (fonts, colors, spacing, borders, shadows; per breakpoint), the theme (every design token group, with a live canvas) and reusable components, animations (timelines, keyframes and what starts them, played on the canvas), vector drawings (shapes, the pen and point editing), 3D scenes (models, hotspots, the camera, lights and keys, in a live 3D view), write blog posts and portfolio projects, preview, and download the published site. Served by pb-api, it also signs in with passkeys and syncs projects to your account, with their history and configurations (see [Accounts and sync](#accounts-and-sync)). |
| `website/apps/cli/` | `@portfolio-blog/cli` | The `pb` command: `pb publish <document.json> --out <dir>` writes a site to disk; `pb deploy`, `pb deploys` and `pb promote` send it to a host; `pb login`, `pb logout` and `pb whoami` sign it in to an account; `pb content export` and `pb content import` write a document's posts and projects as Markdown files and read them back, and `pb pull` and `pb push` sync such a folder with a project on the account (see [Posts and projects](#posts-and-projects)). |
| `website/apps/host/` | `@portfolio-blog/host` | `pb-host`: hosts published sites, each at its own subdomain, with a preview address for every deploy, and promotes or rolls back production. See its [README](website/apps/host/README.md). |
| `website/services/asset-pipeline/` | (Go module) | `pb-assets`: turns uploaded images into responsive AVIF, WebP and JPEG/PNG variants named by their content hash, validates uploaded glTF/GLB models and optimises them into one meshopt-compressed GLB, and serves the upload API the editor uses. See its [README](website/services/asset-pipeline/README.md). |
| `website/services/platform/` | (Go module) | `pb-api`: accounts that sign in with passkeys (with recovery codes and sessions), sites and their members, and projects whose documents are kept as an append-only history of revisions with named configurations. Checks documents exactly as the editor does. Issues API tokens for the CLI, and the short-lived signed deploy and upload tokens pb-host and pb-assets check. SQLite or PostgreSQL. See its [README](website/services/platform/README.md). |

[`website/website_overview`](website/website_overview) describes the **target architecture** for the whole platform.
Releases ship every service as binaries, npm packages and container images, and
[`website/deploy`](website/deploy/README.md) runs the whole platform on one machine with Docker Compose (see
[RELEASING.md](website/RELEASING.md)). Each service has backup and check commands, and pb-api's signing key rotates
without downtime: see each service's OPERATIONS.md.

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
pnpm run coverage   # the tests again with coverage, the editor's browser tests included; fails below a floor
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
are copied into the deploy. Signed in to an account, it picks one of the account's sites instead and asks for nothing
else (see [Deploying with an account](#deploying-with-an-account)). To run the host on a server, give it pb-api's
keys with `--deploy-keys` (or, the legacy way, set `$PB_HOST_TOKEN`) and point a wildcard DNS name at it;
its README lists the options.

## Posts and projects

Blog posts and projects live in the document's `content` (see `website/schema/content.schema.json`). Each item has a
title, a route, an optional excerpt, tags and cover image, and a Markdown `body`. An item without `publishedAt` is a
draft: it stays in the document but is not published. Each collection can have a listing page (`postsListing`,
`projectsListing`) that lists its published items, newest first.

The publisher writes one page per published item and one per listing, adds them to `sitemap.xml` with their dates,
and fails (writing nothing) if an item's route clashes with a page or another item. Markdown is rendered by the
renderer's own small, safe renderer: raw HTML in a body is shown as text, links go through the same URL checks as
the rest of the site. An image, in a body or as a cover, is either one of the document's images (`asset:<id>` in a
body, `assetId` for a cover), which goes through the asset pipeline like an image element on a page, or an absolute
http(s) address, shown as it is.

A collection with a listing page also gets tag pages: `<listing>/tags` lists every tag of its published items, and
`<listing>/tags/<slug>` lists the items with that tag (`Web Dev` becomes `/blog/tags/web-dev`; tags that differ only
in case or punctuation share a page). Tags on posts link to their pages. Tags used only on drafts get no page.

When the site's address is known (`--site-url` on the CLI, or "Site address" in the editor's publish dialog) and the
posts have a listing page, the publisher also writes `feed.xml`, an RSS 2.0 feed of the 20 newest posts with their
excerpts and tags, and every page links to it from its `<head>`.

### Writing posts as Markdown files

The CLI keeps posts and projects as one Markdown file each, `posts/<name>.md` and `projects/<name>.md`, so they can
be written in any editor and kept in git. Each file is YAML front matter with the item's fields under their schema
names (`id`, `title`, `route`, `publishedAt`, `excerpt`, `tags`, `coverImage`), then the body:

```sh
pb content export my-site.json --dir site      # writes site/posts/*.md, site/projects/*.md and site/.pb/
pb content import my-site.json --dir site --dry-run   # what would change: M, A, R (new route), D lines
pb content import my-site.json --dir site      # checks everything, then writes my-site.json
```

- A file without an `id` is matched to an item by its route, or is a new item; import writes the id into it. Renaming
  a file changes nothing; a deleted file deletes its item only with `--delete`. Unknown front matter keys are
  errors (`--ignore-unknown` drops them), and `publishedAt` needs a time and an offset (`2026-01-05T09:00:00+01:00`);
  a future date schedules the item.
- Before anything is written, import checks the result as the publisher would: each item against the schema, unique
  ids, every route (drafts too) against pages, listings, other items and tag pages, and every `asset:<id>` image and
  cover `assetId` against the document's images. Images stay `asset:<id>` references: upload them in the editor.
- `<dir>/.pb/` (ignored by git) remembers what the files were made from, so an import merges with a document that
  changed meanwhile, field by field, and refuses a field changed on both sides. `--json` prints the changes, warnings
  and errors for scripts.
- `pb pull` and `pb push` do the same with a project on an account server instead of a file; see
  [Accounts and sync](#accounts-and-sync).

## Animations

A document's `animations` are timelines: a type (`fade`, `slide`, `scale`, `rotate` or `custom`), keyframes at
times from 0 to 1, a duration, a delay and an easing. A node plays timelines through its `animations` list, each
with a trigger: `load` (when the page loads), `hover` (while hovered), `in-view` (the first time it scrolls into
view), `focus` (while it or something inside it has focus), `click` (while a button is pressed: a toggle) or
`scroll` (its progress follows scrolling, as the element crosses the view or as the page scrolls), and optionally a
number of plays or `infinite`. A preset whose keyframes are empty plays its built-in motion. A play can wait an extra
`delay`, be started by another element (`triggerNodeId`: its hover, focus, click or scrolling into view), or play on
each child of its element in turn (`stagger`, from the first, the last or the center child), which builds sequences.

The renderer writes each timeline as a CSS `@keyframes` rule and each node's animations as `animation` rules, all
inside `@media screen and (prefers-reduced-motion: no-preference)`, so visitors who ask for reduced motion see none
and a printed page shows everything as it is. Hover animations also need `(hover: hover)`, since on a touch screen
`:hover` sticks after a tap. Keyframes
may only animate opacity, `translate`, `scale`, `rotate`, `transform`, `filter`, colours and `box-shadow`, and their
values pass the same checks as styles: a value must be safe to place in a stylesheet and, for the properties the
renderer knows (opacity, lengths, colours, transforms, filters, shadows, common keywords), fit that property's value
grammar, so `opacity: red` is skipped with a warning. `load`, `hover`, `focus` and `scroll` are plain CSS; a play
started by an element that is not an ancestor uses `:has()`. `scroll` uses `animation-timeline` where the browser has
it; elsewhere the element shows still, except that a play over the view's `entry` plays once as it scrolls into view.
`in-view` and `click` need `assets/motion.<hash>.js`, which the publisher writes, and links from the pages that use
it, only when some page does; it is an external file, so a `script-src 'self'` policy allows it. Pages load it in
their head, before the first paint, so nothing is painted and then snapped back to its first keyframe. Elements are
only held at their first keyframe once the script runs, and a click button only claims a pressed state
(`aria-pressed`) once the script sets it, so with JavaScript off, or if the script fails to load, everything is
shown, unanimated.

In the editor, the **Animation** section of an element's properties adds a new or existing timeline, picks what
starts it, and opens the timeline to edit its type, timing and keyframes. The canvas holds the page's animations
still while you edit; **Play**, and every change to a timeline, plays it on the selected element. A timeline can
play on many elements; deleting it removes it from all of them.

## Vectors

A `vector` node is an SVG drawing: a `viewBox` and a list of `shapes` (see `VectorShape` in
`website/schema/site-document.schema.json`), back to front: rects and ellipses (which can keep a `rotation`), lines,
polygons and paths, each with a fill, a stroke, a fill rule and line caps and joins. The renderer draws it as an
inline `<svg>`, and skips, with a warning, any shape or value it cannot draw safely.

In the editor, the tools above the canvas draw: **Select** (V), **Edit points** (A), **Rectangle** (R), **Ellipse**
(O), **Line** (L), **Polygon** (Y; the arrow keys change its sides while dragging) and **Pen** (P). Dragging with a
shape tool on the page draws a new vector holding that shape; a tool goes back to Select after one shape unless its
button was double-clicked. Double-click a vector (or select it and press Enter) to edit its shapes:

- Select moves, resizes (8 handles) and rotates (the handle above) the selected shapes, and drags a marquee. Shift
  keeps proportions, or snaps rotation to 15°; **Alt resizes from the centre**; and **Ctrl/Cmd turns snapping off**
  while held (elsewhere on the canvas Alt does that).
- Edit points drags anchors and handles; Alt breaks a smooth anchor's mirrored handles, a double-click makes an
  anchor smooth or a corner, a click on the outline adds an anchor, and Delete removes one. A rect, ellipse, line or
  polygon becomes a path first, after asking.
- The pen adds a corner per click and a smooth anchor per drag, closes on a click on its first anchor, and finishes
  with Enter or Escape; Backspace takes back the last anchor, and Shift keeps to 45°.
- Arrows nudge by 1 (Shift: 10), Ctrl/Cmd+] and [ restack (with Shift: to the front or back), Ctrl/Cmd+D
  duplicates, Ctrl/Cmd+A selects every shape, Tab steps through the anchors, and Escape steps out one level at a time.

Each gesture is one undo step. The Vector section of the Properties panel does everything without a pointer: the
label and viewBox (with Fit to content), the list of shapes, and every field of the selected shape, path data
included. The geometry is a Rust/Wasm module of its own (`website/crates/vector-geometry`), fetched the first time a
vector is selected or a drawing tool picked.

## 3D scenes

A `model3d` node shows one of the document's `scenes` (see `Scene3D` in `website/schema/site-document.schema.json`): a
glTF model from the document's `assets` (type `model`, a GLB the asset pipeline processed), an optional poster image
and description, the camera it starts with and its limits, how it behaves (auto-rotation, damping, and whether it
loads near the viewport or on a "View in 3D" button), up to 32 hotspots, and extra keybindings.

The renderer writes each scene as markup that works without JavaScript: the poster, then the hotspots as a list, in
order. Links are links, info hotspots are disclosures with their description, and navigation and button hotspots
are hidden until the viewer runs. The publisher adds `assets/scene-boot.<hash>.js` (a module script) only to pages
with a scene. When a scene comes within 200px of the viewport, the boot script imports the viewer, which loads the
model with three.js and draws it. The camera maths run in Rust/Wasm (`website/crates/scene-interaction`), and the
hotspots float over the model in the same tab order:

- The stage takes focus. The arrow keys orbit, Shift and the arrows pan, `+`/`-`/Page Up/Page Down zoom, and Home
  goes back to the first view. Dragging orbits, and the wheel or a pinch zooms (the wheel only while the stage has
  focus, or with Ctrl). Tab goes on through the hotspots, and focusing one turns the camera to it. Escape closes an
  info hotspot or goes back to the stage.
- Hotspots on the far side of the model, or hidden behind it, are dimmed but stay reachable. Button hotspots run
  one of a fixed set of actions: frame the hotspot, go to a view, reset the camera, toggle rotation, or fire a
  `pb-scene-action` event on the page. A document never names code to run.
- Visitors who ask for reduced motion get no rotation or gliding, and each key press moves one step. Rotation always
  has a pause button.
- A page loads two models at a time and keeps at most four WebGL contexts (two on small devices). Scenes scrolled
  away longest ago go back to their posters. Frames are drawn only while something moves.

Pages with scenes need `script-src 'self' 'wasm-unsafe-eval'` if the host sends a Content Security Policy (see the
host's [README](website/apps/host/README.md#a-content-security-policy)). Under a stricter policy, without WebGL2, or
if the model fails to load, the scene stays its poster and list. Publishing a site with scenes needs the runtime's
files: the CLI and the editor import `@portfolio-blog/scene-runtime/files` for such sites only.

Version 8 documents linked a scene's model by `modelUrl`. Migrating one makes the URL an asset, which is linked
rather than bundled (with a `model-not-bundled` warning) until the model is uploaded through the pipeline.

### Editing scenes

**+ 3D model** adds a 3D element, which shows no scene until one is picked, started (**New scene**, a scene with no
model yet) or made by uploading a model in its **3D scene** panel. **Upload model…** sends a `.glb`, or a `.gltf` with
its data embedded, to the asset pipeline, and explains what it refuses: a damaged file, a model too complex to
optimise, or an extension it does not take (Draco, KTX2). The panel also holds the label, the poster, the description,
the camera's type, field of view and limits, how the scene behaves, its lights (the default sky and sun, or the
scene's own: light from every side, a sun and up to eight bulbs), its hotspots, and its keys. A key is added by
pressing it; Tab, Escape, Enter and Space, keys with Ctrl, Alt or ⌘, and keys the scene already binds are refused
with the reason. **Sort in reading order** puts the hotspots, which are the tab order, top to bottom and then left to
right as seen from the start view.

**Open 3D view…** shows the model live in a dialog, drawn as a published page draws it (the same lights and camera
maths): drag to orbit, Shift+drag to pan, scroll to zoom, or use the scene's keys. **Set start view** saves the view
as the one visitors start with, **Frame model** fits the model again, and **Capture poster** uploads the view as the
poster. With **Place hotspot**, a click on the model adds a hotspot there, with the surface's direction, so it can fade
when it faces away; Enter places one in the middle of the view. Dragging a hotspot moves it over the model; without
a pointer, pick it and use **Move to the middle of the view**, or type its position in the panel. For a hotspot that
turns the camera, **Use this view** makes the view shown the one it turns to. Each of these is one undo step, as is a
run of typing in one field. The dialog keeps the keyboard inside it: Tab and Shift+Tab go round its controls, Escape
cancels a drag, leaves place mode and then closes it, and Ctrl+Z undoes.

three.js is a chunk of its own (about 650 KB), and the scene module a `.wasm` file (140 KB) that the browser compiles
as it downloads; the editor fetches both only when a 3D view opens or the hotspots are sorted. The panel itself is a
small chunk fetched when a 3D element is first selected. The canvas shows a scene as a page does without JavaScript: its poster and hotspot list.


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

- In the editor's publish dialog, **Include images and models in the site** (on by default) fetches them, and the
  GLB of every scene, from the asset server into the zip.
- `pb publish doc.json --out site --asset-store website/services/asset-pipeline/asset-store` copies them from the
  store; `--bundle-assets` downloads them instead.

Every copied file is checked against the hash in its name, and if any is missing or wrong nothing is written. Without
bundling, pages link to the asset server, and publishing warns when that is `localhost`, which visitors cannot reach.

## Accounts and sync

The editor works without any server: projects live in the browser's storage. Served by `pb-api`
([`website/services/platform`](website/services/platform/README.md)), it also has accounts, and keeps each project
you upload in your account, with its history and named configurations:

- **Sign in** (top right) with a passkey, create an account, or use a recovery code. A new account's ten recovery
  codes are shown once. The account menu opens **Account** (add, rename and delete passkeys, new recovery codes,
  sign out other sessions, the account's sites and their domains) and **Sign out**; the editor keeps working on the
  device after that.
- After signing in, the editor offers to upload the projects on this device. Uploaded projects sync: a moment after
  you stop typing, the project is sent to your account, and the status line says **Synced**. Offline, it waits and
  sends what is left when the connection is back, or the next time the editor starts. The **Projects** dialog marks
  each project **On this device**, **Synced** or **Not synced**, and lists the projects in your account that this
  device does not have; **Open** downloads one.
- When another device or tab sent a newer version first, a banner says so: **Load newer version** shows it (Undo
  brings yours back), and **Keep this tab's version** sends yours on top. Nothing is lost either way: every
  version stays in the history.
- **History** lists a configuration's versions: **Restore** one (as a new version, so a restore is undone by
  restoring again), **Open as a copy**, or start a **New configuration from here**. The configuration menu (`main ▾`)
  switches between configurations, such as a `dark-theme` variant of the site, and makes, renames and deletes them.

The editor finds the API through `<meta name="pb-api" content="/api/v1">` in its page, which pb-api writes when it
serves the editor (`-editor-dir`). Behind a reverse proxy that serves the editor beside pb-api, build it with
`PB_API_PATH=/api/v1 pnpm --filter @portfolio-blog/editor build`. Only a path on the editor's own origin counts.
Without the meta the editor asks no server anything. To develop against pb-api, run it beside the dev server, which
proxies `/api` to it, and open the editor at `http://localhost:5173` (passkeys need the host name, not `127.0.0.1`):

```sh
# in website/services/platform
PB_API_SECRET=$(openssl rand -hex 32) go run ./cmd/pb-api serve -dev -migrate -allow-origin http://localhost:5173
# in website, in another terminal
PB_API_URL=http://127.0.0.1:8791 pnpm --filter @portfolio-blog/editor dev
```

### Deploying with an account

With pb-api, nobody handles a long-lived deploy token. pb-api signs a deploy token for one user, one site and the
actions they may do (read, deploy, and promote for the site's owners), valid for 15 minutes; pb-host checks it with
pb-api's public key alone. Uploads work the same way with pb-assets, whose upload tokens carry the user's storage
quota. Set it up once:

```sh
pb-api keys generate -out /etc/pb/signing.pem > deploy-keys.json     # the key, and its public half
PB_API_SIGNING_KEY_FILE=/etc/pb/signing.pem pb-api serve -host-url https://deploy.example-sites.net -assets-url https://assets.example.com …
pb-host serve --deploy-keys deploy-keys.json …
pb-assets serve -deploy-keys deploy-keys.json …
pb-api site claim -name blog -owner alice      # a site that already exists on pb-host, now owned in pb-api
```

- **The editor**, signed in, deploys to the account's sites and uploads to the account's asset server; the tokens
  stay in memory. **Account** also lists **API tokens**: make one (its secret is shown once), choose
  what it may do (deploy, promote, read projects, change projects' content) and on which sites, or revoke it.
- **The CLI**: `pb login --api https://builder.example.com` prints an address of the editor and a code; check the
  code there and approve, choosing the token's sites and scopes. `pb login --with-token` reads a token made in the
  editor from standard input instead. The token is kept in `~/.config/pb/credentials.json`, readable only by you
  (`$PB_API_TOKEN` and `$PB_API_URL` replace it, for CI). Then `pb deploy`, `pb deploys` and `pb promote` get a deploy
  token per command, read-only for `pb deploys`; `pb whoami` and `pb logout` (which revokes the token) do the rest.
  Tokens are never taken as arguments. `pb login --scope projects:read --scope projects:write` asks the approval to
  pre-check those scopes (you still choose).
- **Posts as files**: `pb pull --project <id|name> --dir blog` writes a project's posts and projects as Markdown files
  (as `pb content export` does; [Writing posts as Markdown files](#writing-posts-as-markdown-files)) and needs
  `projects:read`; `pb push` (in that folder, or `--dir`) checks the files and sends them as the configuration's next
  revision, kind `import`, which history keeps and the editor can restore; it needs `projects:write`. A later
  `pb pull` merges the project's changes with the folder's, field by field. A field changed on both sides keeps the
  file's value and writes the project's version beside it as `<name>.remote.md`; `pb push` refuses until each one is
  deleted. If someone pushed since the last pull, `pb push` sends nothing and says who, when and which revision: pull,
  then push again. New files get their ids before `pb push` sends anything, so a push retried after a lost answer is
  the same request, which the account server answers as before. `--dry-run` and `--json` show what either would do. The folder's `.pb/` names its account server,
  but the token only ever goes to the one `pb login` signed in to.
- Without pb-api, `$PB_HOST_TOKEN` and the editor's token fields work as before.

## When something goes wrong in the editor

A part of the editor that fails to render (the canvas, the properties panel, or one of its sections: style, image,
vector, animation, 3D scene, or the theme editor) is replaced by a message saying so, with **Try again**, **Export
this project as JSON** and **Reload**; the rest of the editor keeps working. If the whole editor fails, a page with
the same buttons takes its place. Export downloads the project as the editor held it (or, if it never got that far, as last saved), and Reload asks first while the tab holds changes that are not saved. An error outside rendering
(in a click handler, or a promise nobody waited for) shows a notice at the bottom of the window and the editor
carries on.

When the browser's storage is full, a save fails but nothing is lost: the edits stay in the open tab, a banner says
so (with **Download a copy (JSON)**, **Manage projects** to delete old ones, and **Save again**), a copy of the
project is downloaded once each time the storage fills up, and closing the tab asks first. The next save that fits
clears the banner.

Deleting a page, an element, a component, a timeline, a 3D hotspot, a post or a project does not ask first: a
notice says what was deleted, with **Undo**. The notice goes after ten seconds, or as soon as anything else changes,
since Undo would then take back that change instead.

In development, `globalThis.__pbFail = ['canvas']` (any part's name) makes a part fail as it renders, and `__pbFailNow(['canvas'])` makes a shown one fail at once; the
browser tests in `apps/editor/src/reliability.browser.test.ts` use it.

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
- `apps/editor/src/account.browser.test.ts` builds pb-api with Go and runs the editor against it, with Chromium's
  virtual passkey authenticator. Without Go it skips and says so; CI sets `PB_REQUIRE_GO=1`, which makes that a
  failure.
- CI (`.github/workflows/ci.yml`) runs all of the above on every pull request, and `cargo deny check licenses bans
  sources` (permissive licences, no duplicate crates, crates.io only; exceptions go in `website/deny.toml`, each with
  a reason). Known vulnerabilities are checked by `.github/workflows/advisories.yml`, daily, on main, and on pull
  requests that change the dependencies, so a newly published advisory does not block unrelated work:
  `pnpm audit --prod` (what ships: the editor, the published pages' scripts, the CLI, the host),
  `cargo deny check advisories`, and `govulncheck ./...` for the asset pipeline, whose `go.mod` names the Go patch
  release with the standard library's fixes. CodeQL analyses the TypeScript, the Go and the workflows through
  GitHub's default code scanning setup (repository settings, not a workflow here), and Dependabot (`.github/dependabot.yml`) proposes updates weekly for npm, cargo, Go modules and the
  workflows' actions, which are pinned by commit.
- The published pages' browser tests (3D scenes in `packages/scene-runtime/src/viewer.browser.test.ts`, animations in
  `apps/editor/src/published-animations.browser.test.ts`) run on Chromium by default, and on Firefox or WebKit with
  `PB_BROWSER=firefox` or `PB_BROWSER=webkit` (after `pnpm exec playwright install firefox webkit`); CI runs both in
  a matrix. An engine without WebGL2 on the machine skips the live-scene tests and says so; the fallbacks still run.
- Fuzzing (`.github/workflows/nightly.yml`, every night and on demand) runs each fuzz target for ten minutes: the
  asset pipeline's Go targets (`FuzzValidateGLB`, `FuzzSplitGLB`, `FuzzCheckReferences` in `internal/model`;
  `FuzzDecode`, `FuzzExifOrientation` in `internal/imaging`; `FuzzVerify` in `internal/uploadtoken`), pb-api's
  (`FuzzVerify`, `FuzzParseKeys` in `internal/tokens`; `FuzzDecodeCursor` in `internal/pagination`; `FuzzScanJSON`,
  `FuzzCheckDocument` in `internal/docschema`) and the cargo-fuzz targets in `crates/*/fuzz`
  (`path_parse` and `api` for vector-geometry, `api` for scene-interaction). The Go ones run their seeds with every
  `go test`; to fuzz one, `go test -run '^$' -fuzz '^FuzzDecode$' -fuzztime 1m ./internal/imaging`. The Rust ones need
  nightly and `cargo install cargo-fuzz`, and are workspaces of their own, so the stable build never sees them:
  from `crates/vector-geometry`, `cargo +nightly fuzz run path_parse fuzz/corpus/path_parse fuzz/seeds/path_parse`
  (make the corpus directory first).
