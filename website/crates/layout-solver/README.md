# layout-solver

The Layout & Geometry Solver from the design doc (`website/website_overview`): given a
`SiteDocument`, a page and a width, it computes where every node's box lands, using the same
rules the renderer (`packages/renderer`) turns into CSS. It is written in Rust, built to
WebAssembly, and used from TypeScript through `@portfolio-blog/layout`:

```ts
import { loadLayoutSolver } from '@portfolio-blog/layout';

const solver = await loadLayoutSolver();
const layout = solver.solve(doc, 'home', { width: 1024 });   // every node's frame at 1024px
const hit = solver.hitTest(layout, 120, 80);                  // topmost node under a point
const snap = solver.snap(layout, 'card', draggedBox);         // snapped box + guides to draw
```

## Layout rules

These are the rules the renderer writes as CSS and the solver computes. Change both together;
`packages/layout/src/parity.test.ts` lays the renderer's output out in Chromium and fails if
any box differs.

- **Rects.** A node's `layout` holds one rect per breakpoint, mobile-first: a rect applies from
  its breakpoint's width upwards until a wider one replaces it.
- **Positioned nodes.** A node with a rect in effect, under a non-flow parent, is placed at the
  rect's x/y relative to its parent, at the rect's size.
- **Containment.** A container (not a leaf, not a flow container) with positioned children is
  at least as tall as the lowest bottom edge of their rects, rounded up. So is the page.
- **Flow containers.** A node with `flow` rules lays its children out one after another: a row
  or column with `gap`, `padding`, `align` (cross axis), `justify` (main axis) and `wrap`.
  Rules are per breakpoint like rects, each replacing the previous whole; below the first rule
  the container is a plain column. Its rect height, if it has a rect, is a minimum, so it grows
  to fit its children. `flow` is ignored on leaf types.
- **Flow children.** In a flow container a child's rect sets only its size (x/y are ignored);
  it does not shrink or grow. A child without a rect sizes to its content.
- **Everything else** is a static block in normal flow, as wide as its parent.

Layout fields win over a node's `style`: a flow container's padding is the flow rule's.

## What it cannot see

The solver does not shape text or read free-form `style` (margins, borders, fonts). Leaves
without a rect (text, headings, images...) are content-sized: pass their sizes in `measured`
(the editor can read them from the rendered DOM). Unmeasured ones are laid out as 0x0, marked
`contentSized`, and listed in `unmeasured`. Everything sized by rects and flow rules is exact.

## Layout

- `src/document.rs` reads the node tree, rects and flow rules from untrusted JSON. Bad data is
  skipped with the renderer's warning codes and messages, never an error.
- `src/solve.rs` maps the tree to CSS boxes and lays them out with [Taffy]'s block and flexbox
  algorithms (the engine Servo and Bevy use), so flex edge cases match browsers.
- `src/geometry.rs` is hit testing and snapping on solved boxes.
- `src/api.rs` is the JSON request/response protocol; `src/wasm.rs` the raw Wasm exports, from
  `crates/wasm-json-bridge`. The vector editor's geometry is a module of its own,
  `crates/vector-geometry`, so this one stays small.

## Building and testing

Rust is pinned in `website/rust-toolchain.toml` (with the `wasm32-unknown-unknown` target);
with [rustup](https://rustup.rs) installed, the first `cargo` command installs it.

```sh
cd website
cargo test                  # solver unit tests
cargo clippy --all-targets  # lint
pnpm build                  # also builds the Wasm into @portfolio-blog/layout
pnpm --filter @portfolio-blog/layout test   # wrapper tests + Chromium parity check
```

The parity check needs Playwright's Chromium (`pnpm --filter @portfolio-blog/layout exec
playwright install chromium`). It is skipped locally when Chromium is missing and required in CI.

[Taffy]: https://github.com/DioxusLabs/taffy
