//! The JSON interface the Wasm module exposes: one request in, one response out.
//!
//! Requests are `{"op": "...", ...}`. Every response is `{"ok": true, "value": ...}` or
//! `{"ok": false, "error": "..."}`, so the host never has to catch anything.

use serde::Deserialize;
use serde_json::{json, Value};

use crate::geometry::{hit_test, snap, Box2};
use crate::solve::{solve, SolveRequest};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Version,
    Solve(Box<SolveRequest>),
    #[serde(rename_all = "camelCase")]
    HitTest {
        boxes: Vec<Box2>,
        x: f64,
        y: f64,
    },
    #[serde(rename_all = "camelCase")]
    Snap {
        #[serde(rename = "box")]
        moving: Box2,
        targets: Vec<Box2>,
        threshold: f64,
    },
}

/// Version of this JSON interface. Bump it when a request or response changes shape.
pub const PROTOCOL_VERSION: u32 = 1;

pub fn invoke(input: &[u8]) -> String {
    let response = match handle(input) {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    };
    response.to_string()
}

fn handle(input: &[u8]) -> Result<Value, String> {
    let request: Request = serde_json::from_slice(input).map_err(|e| format!("Bad request: {e}"))?;
    let value = match request {
        Request::Version => json!({ "protocol": PROTOCOL_VERSION, "crate": env!("CARGO_PKG_VERSION") }),
        Request::Solve(request) => serde_json::to_value(solve(&request)?).map_err(|e| e.to_string())?,
        Request::HitTest { boxes, x, y } => json!(hit_test(&boxes, x, y)),
        Request::Snap {
            moving,
            targets,
            threshold,
        } => {
            if !threshold.is_finite() || threshold < 0.0 {
                return Err(format!(
                    "threshold must be a finite, non-negative number (got {threshold})."
                ));
            }
            serde_json::to_value(snap(moving, &targets, threshold)).map_err(|e| e.to_string())?
        }
    };
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(request: Value) -> Value {
        serde_json::from_str(&invoke(request.to_string().as_bytes())).unwrap()
    }

    #[test]
    fn reports_its_version() {
        assert_eq!(call(json!({ "op": "version" }))["value"]["protocol"], PROTOCOL_VERSION);
    }

    #[test]
    fn solves_over_json_with_camel_case_fields() {
        let response = call(json!({
            "op": "solve",
            "pageId": "home",
            "width": 400,
            "viewportWidth": 400,
            "document": {
                "pages": { "home": { "id": "home" } },
                "nodes": { "a": { "id": "a", "type": "container", "parentId": "home",
                                   "layout": [{ "breakpoint": "base", "x": 1, "y": 2, "width": 3, "height": 4 }] } }
            }
        }));
        assert_eq!(response["ok"], true);
        let frame = &response["value"]["frames"][0];
        assert_eq!(frame["id"], "a");
        assert_eq!(frame["parentId"], Value::Null);
        assert_eq!(frame["localX"], 1.0);
        assert_eq!(frame["placement"], "absolute");
        assert_eq!(frame["contentSized"], false);
        assert_eq!(response["value"]["height"], 6.0);
    }

    #[test]
    fn hit_tests_and_snaps() {
        let boxes = json!([{ "x": 0, "y": 0, "width": 10, "height": 10 }]);
        assert_eq!(
            call(json!({ "op": "hitTest", "boxes": boxes, "x": 5, "y": 5 }))["value"],
            0
        );
        assert_eq!(
            call(json!({ "op": "hitTest", "boxes": boxes, "x": 50, "y": 5 }))["value"],
            Value::Null
        );
        let snapped = call(
            json!({ "op": "snap", "box": { "x": 1, "y": 30, "width": 5, "height": 5 }, "targets": boxes, "threshold": 2 }),
        );
        assert_eq!(snapped["value"]["box"]["x"], 0.0);
        assert_eq!(snapped["value"]["dx"], -1.0);
    }

    #[test]
    fn snaps_points_as_zero_size_boxes() {
        // Vertex snapping: a dragged anchor is a zero-size box, and so is every other anchor.
        let targets =
            json!([{ "x": 10, "y": 10, "width": 0, "height": 0 }, { "x": 40, "y": 0, "width": 0, "height": 0 }]);
        let snapped = call(
            json!({ "op": "snap", "box": { "x": 12, "y": 3, "width": 0, "height": 0 }, "targets": targets, "threshold": 3 }),
        );
        assert_eq!(
            snapped["value"]["box"],
            json!({ "x": 10.0, "y": 0.0, "width": 0.0, "height": 0.0 })
        );
        assert_eq!(snapped["value"]["guides"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn errors_are_responses_not_panics() {
        assert_eq!(call(json!({ "op": "nope" }))["ok"], false);
        assert!(invoke(b"not json").contains("\"ok\":false"));
        let bad = call(json!({ "op": "solve", "pageId": "p", "width": -1, "document": {} }));
        assert_eq!(bad["ok"], false);
        assert!(bad["error"].as_str().unwrap().contains("width"));
        let threshold = call(
            json!({ "op": "snap", "box": { "x": 0, "y": 0, "width": 1, "height": 1 }, "targets": [], "threshold": -1 }),
        );
        assert_eq!(threshold["ok"], false);
    }
}
