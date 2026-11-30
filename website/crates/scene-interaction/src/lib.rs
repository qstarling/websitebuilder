//! The interaction maths of a published 3D scene: an orbit camera with damping, limits, goals and
//! auto-rotation, which keys move it, and where hotspots land on screen. three.js loads and draws
//! the model; this crate decides where the camera is. Built to WebAssembly on its own, and
//! fetched only by pages that show a model.
//!
//! It keeps no state. The page holds a [`CameraState`] and passes it to every call, so a call can
//! be retried, tested or run twice without anything drifting.
//!
//! - [`camera`]: the state, the limits and the first view (`sceneInit`).
//! - [`step`]: one frame (`sceneStep`).
//! - [`keys`]: what a key press means (`sceneResolveKey`).
//! - [`hotspots`]: projection, framing a hotspot and reading order.
//! - [`api`] is the JSON request/response protocol; `wasm` the raw Wasm exports.
//!
//! Angles are degrees, in three's `Spherical` convention: azimuth from +Z toward +X about +Y,
//! polar from +Y.

#![forbid(unsafe_code)]

pub mod api;
pub mod camera;
pub mod hotspots;
pub mod json;
pub mod keys;
pub mod math;
pub mod parse;
pub mod step;

#[cfg(target_arch = "wasm32")]
mod wasm;

pub use camera::{init, CameraState, Limits, View};
pub use step::{step, StepResult};

/// The largest coordinate accepted, as the schema's `Vec3` allows.
pub const MAX_COORDINATE: f64 = 1e6;

pub(crate) fn check_finite(name: &str, value: f64) -> Result<f64, String> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(format!("{name} must be a finite number (got {}).", json::show(value)))
    }
}

/// Checks that a point from a request is within ±[`MAX_COORDINATE`] on every axis.
pub(crate) fn check_vec3(name: &str, value: math::Vec3) -> Result<math::Vec3, String> {
    if value.iter().all(|v| v.is_finite() && v.abs() <= MAX_COORDINATE) {
        Ok(value)
    } else {
        Err(format!("{name} must be three numbers within ±1000000."))
    }
}
