# scene-interaction

The interaction maths of a published 3D scene, in Rust, built to WebAssembly on its own. three.js
loads and draws the model. This crate decides where the camera goes and where hotspots appear on
screen. Pages use it through `@portfolio-blog/scene-runtime`, which fetches the `.wasm` only on
pages that show a model.

It keeps no state. The page holds a `CameraState` and passes it to every call, along with what
happened since the last frame:

```ts
const state = scene.init({ camera, limits, bounds, viewport });   // the authored view, or one fitted to the bounds
const frame = scene.step({ state, input, heldActions, dt, options, goal, viewport, hotspots });
// frame.camera: position, target, up, fov, near, far, zoom (and the orthographic height) for three
// frame.hotspots: x, y, depth, inFrustum, facing for each hotspot; frame.settled: stop drawing
```

## What it does

- **Orbit camera.** Azimuth and polar angle in degrees, in three's `Spherical` convention
  (azimuth from +Z toward +X about +Y, polar from +Y), a distance (an orthographic camera zooms
  instead) and a target. Limits clamp the polar angle (never quite to a pole), the azimuth (to a
  range, which may run through ±180), the distance, and the target (to the model's box grown by
  half). Pan and zoom can each be turned off.
- **Damping** is exact. Input of `d` adds `d·k` to the velocity. Each frame moves by
  `v·(1 − e^(−k·dt))/k` and keeps `v·e^(−k·dt)`, so the camera travels the same distance at 30,
  60 or 144 Hz. `k` is `3 / damping` per second. `dt` is capped at 0.1 s. Reduced motion means
  no damping, no auto-rotation, and a goal is reached at once.
- **Held keys** move at a rate: 90°/s orbit, half a view height per second pan, ×2 zoom per
  second. A **goal** (a navigation hotspot's view, or framing a hotspot) is eased toward the
  shortest way round. Near and far planes hug the model.
- **Keys.** Arrows orbit, Shift+arrows pan, `=`/`-`/numpad `+`/`-`/PageUp/PageDown zoom, and
  Home resets. A scene's own bindings come first. Tab, Escape, Enter and Space are never
  resolved, and neither is any combination with Ctrl, Meta or Alt.
- **Hotspots.** Projection matches three's (a test in packages/scene-runtime compares the two),
  with the depth the depth buffer stores, whether the hotspot is in view, and whether it faces the
  camera (by its optional normal). Framing a hotspot looks along its normal within the limits.
  Reading order (rows top to bottom, then left to right, with ties kept in authored order) is
  only for the editor's sort command: the page never reorders hotspots.

## Layout

- `src/camera.rs`: the state, the limits, the first view, and the camera for three.
- `src/step.rs`: one frame.
- `src/keys.rs`: key resolution and the action names (a test checks them against the schema).
- `src/hotspots.rs`: projection, framing and reading order.
- `src/math.rs`: vectors and three's camera matrices.
- `src/parse.rs` is a small JSON parser that borrows strings from the request, and `src/json.rs`
  reads fields from what it parses and writes responses straight into a string. With serde's
  derived impls the module was about 250 KB, and a 32-hotspot step spent half its time building
  `serde_json::Value`s. Now it is about 136 KB (48 KB brotli), under the 150 KB (60 KB brotli)
  budget a test in packages/scene-runtime enforces. A step with 32 hotspots takes about 0.1 ms of
  CPU, JSON both ways included, against a budget of 0.2 ms.
- `src/api.rs` is the JSON request/response protocol. `src/wasm.rs` holds the raw Wasm exports,
  shared with the other crates through `crates/wasm-json-bridge`. That macro has the only
  `unsafe`; the crate itself forbids it.

## Building and testing

```sh
cd website
cargo test -p scene-interaction
pnpm --filter @portfolio-blog/scene-runtime build   # the .wasm, and the viewer that loads it
```
