//! Geometry for the editor's vector tools: the shapes of a `vector` node, in its viewBox's units.
//! Built to WebAssembly on its own, and loaded by the editor only when a vector is edited, so
//! the layout solver every page needs stays small.
//!
//! - [`path`] reads SVG path data into an anchor and handle model and writes it back as
//!   canonical absolute `M`/`L`/`C`/`Z` data, and splits segments.
//! - [`shape`] reads shapes as leniently as the renderer does (a shape it would skip is
//!   skipped here too), and computes their bounds, hit tests and marquee selection.
//! - [`ops`] moves, scales and rotates shapes, and turns any shape into a path.
//! - [`api`] is the JSON request/response protocol; `wasm` the raw Wasm exports.
//!
//! Shapes stay `serde_json::Value`s so that fields this crate does not know (id, name,
//! paint) pass through a transform untouched.

use serde::{Deserialize, Serialize};

pub mod api;
pub mod ops;
pub mod path;
pub mod shape;

#[cfg(target_arch = "wasm32")]
mod wasm;

pub use ops::{to_path, transform_shapes, Transform, TransformResult};
pub use path::{normalize_path, parse_path, serialize_path, split_segment, Anchor, PathModel, Point, Split, SubPath};
pub use shape::{hit_test_shapes, shape_bounds, shapes_bounds, shapes_in_rect, HitPart, ShapeHit, ShapesBounds};

/// A box in viewBox units.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct Box2 {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The largest coordinate accepted anywhere, so that every value can be written with three
/// decimals and no exponent, and no arithmetic on it overflows.
pub const MAX_COORDINATE: f64 = 1e9;

/// How far a curve made from an arc, ellipse or rounded corner may stray from the true
/// curve. Written data has three decimals, so the total error stays under 0.01.
pub const CURVE_TOLERANCE: f64 = 1e-3;

/// Rounds to the three decimals that path data and shape fields are written with.
pub(crate) fn round3(value: f64) -> f64 {
    let rounded = (value * 1000.0).round() / 1000.0;
    // `-0` would be written as "-0".
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

/// Checks that a number from a request is usable as a coordinate.
pub fn check_coordinate(name: &str, value: f64) -> Result<f64, String> {
    if value.is_finite() && value.abs() <= MAX_COORDINATE {
        Ok(value)
    } else {
        Err(format!(
            "{name} must be a finite number within ±{MAX_COORDINATE} (got {value})."
        ))
    }
}
