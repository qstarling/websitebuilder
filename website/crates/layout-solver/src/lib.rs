//! Layout and geometry solver for `SiteDocument` pages.
//!
//! Given a document, a page and a width, [`solve`] returns where every node's box ends up
//! (relative to the page and to its parent), using the same rules the TypeScript renderer
//! turns into CSS: per-breakpoint rects, containment, and flow containers. The editor uses
//! it, through WebAssembly, to know where things are without asking the DOM, at any width.
//! [`hit_test`] and [`snap`] work on the boxes it returns.
//!
//! See `README.md` in this crate for the layout rules and how to build it.

pub mod api;
pub mod document;
pub mod geometry;
pub mod solve;

#[cfg(target_arch = "wasm32")]
mod wasm;

pub use document::{Breakpoints, Warning, DEFAULT_BREAKPOINTS};
pub use geometry::{hit_test, snap, Axis, Box2, Guide, Snap};
pub use solve::{solve, Frame, MeasuredSize, PageLayout, Placement, SolveRequest};
