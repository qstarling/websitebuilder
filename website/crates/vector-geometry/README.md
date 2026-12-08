# vector-geometry

The geometry behind the editor's vector tools, on the shapes of a `vector` node, in its
viewBox's units. It is written in Rust, built to WebAssembly as a module of its own, and used
from TypeScript through `@portfolio-blog/layout`:

```ts
import { loadVectorGeometry } from '@portfolio-blog/layout';

const geometry = await loadVectorGeometry();                // fetched the first time only
const { d, model } = geometry.normalizePath('m0 0 h10 v10z'); // 'M0 0 L10 0 L10 10 Z' and its anchors
const hit = geometry.hitTestShapes(shapes, x, y, 2);          // topmost shape at a point
```

It is a separate module, not part of the layout solver, because it is about as large: every
page the editor opens needs the solver, and only editing a vector needs this.

## What it does

- **Paths.** SVG path data (every command; arcs become cubics within 0.001) is read into a model
  of subpaths of anchors, each with optional `in`/`out` handles at absolute positions, and written
  back as absolute `M`/`L`/`C`/`Z` with at most three decimals and no exponent, so the output
  always passes the renderer's path data check (a test reads `PATH_DATA` from the renderer).
  Malformed data is an error, not a partial path. A segment can be split at any `t` without
  changing the shape.
- **Shapes** are read as leniently as the renderer reads them: one it would skip is skipped here.
  `rotation` (rects and ellipses only) turns a shape about the centre of its unrotated box, the
  same centre the renderer's `rotate()` uses (a fixture in `packages/renderer` pins it).
- **Bounds** are tight, after rotation and without the stroke. **Hit testing** finds the topmost
  shape whose outline is within the tolerance plus half its stroke, or whose fill (by its fill
  rule, unless it is `none` or `transparent`) holds the point. A **marquee** selects every shape
  it touches.
- **Transforms** move, scale (a negative factor flips) and rotate shapes, keeping every field that
  is not geometry. A rect or ellipse keeps its type, unless it is turned and scaled along one axis,
  which only a path can draw: it then becomes a path, and the result lists it as converted. Other
  shapes have rotation baked into their points.
- **To a path.** Any shape becomes an equivalent path: straight edges stay lines, and ellipses and
  round corners are four cubics per turn, with anchors always in the same order (clockwise, from
  the end of the top-left corner for a rect, from the rightmost point for an ellipse).

Snapping anchors needs nothing here: the layout solver's `snap` snaps zero-size boxes, and
`snapPoint` in `@portfolio-blog/layout` uses it.

## Layout

- `src/path.rs`: path data and the anchor model, and splitting segments. The parser is written
  here rather than taken from [kurbo], whose SVG reader mirrors the wrong control point after a
  curve of the other kind, does not take `+` as the start of a repeated number, and turns arcs
  into curves only to within 0.1 (a test pins each).
- `src/shape.rs`: reading shapes, bounds, hit testing and marquee selection.
- `src/ops.rs`: transforms and conversion to a path.
- `src/api.rs` is the JSON request/response protocol; `src/wasm.rs` the raw Wasm exports, shared
  with the layout solver through `crates/wasm-json-bridge`.

Curves use [kurbo] (arcs, extrema, winding, nearest points, line intersections).

## Building and testing

```sh
cd website
cargo test -p vector-geometry
pnpm build                  # builds this and the layout solver into @portfolio-blog/layout
```

[kurbo]: https://github.com/linebender/kurbo
