//! The JSON interface the Wasm module exposes, in the same form as the layout solver's: one
//! request in, one response out.
//!
//! Requests are `{"op": "...", ...}`. Every response is `{"ok": true, "value": ...}` or
//! `{"ok": false, "error": "..."}`, so the host never has to catch anything.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    check_coordinate, hit_test_shapes, normalize_path, parse_path, serialize_path, shapes_bounds, shapes_in_rect,
    split_segment, to_path, transform_shapes, Box2, PathModel, Transform,
};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Request {
    Version,
    VectorNormalizePath {
        d: String,
    },
    VectorPathFromModel {
        model: PathModel,
    },
    VectorBounds {
        shapes: Vec<Value>,
    },
    VectorHitTest {
        shapes: Vec<Value>,
        x: f64,
        y: f64,
        tolerance: f64,
    },
    VectorMarquee {
        shapes: Vec<Value>,
        rect: Box2,
    },
    VectorTransform {
        shapes: Vec<Value>,
        transform: Transform,
    },
    VectorSplitSegment {
        d: String,
        subpath: usize,
        segment: usize,
        t: f64,
    },
    VectorToPath {
        shape: Value,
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

fn to_json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn handle(input: &[u8]) -> Result<Value, String> {
    let request: Request = serde_json::from_slice(input).map_err(|e| format!("Bad request: {e}"))?;
    Ok(match request {
        Request::Version => json!({ "protocol": PROTOCOL_VERSION, "crate": env!("CARGO_PKG_VERSION") }),
        Request::VectorNormalizePath { d } => {
            let (d, model) = normalize_path(&d)?;
            json!({ "d": d, "model": model })
        }
        Request::VectorPathFromModel { model } => json!({ "d": serialize_path(&model)? }),
        Request::VectorBounds { shapes } => to_json(shapes_bounds(&shapes))?,
        Request::VectorHitTest {
            shapes,
            x,
            y,
            tolerance,
        } => {
            check_coordinate("x", x)?;
            check_coordinate("y", y)?;
            if check_coordinate("tolerance", tolerance)? < 0.0 {
                return Err(format!("tolerance must not be negative (got {tolerance})."));
            }
            to_json(hit_test_shapes(&shapes, x, y, tolerance))?
        }
        Request::VectorMarquee { shapes, rect } => {
            for (name, value) in [
                ("rect.x", rect.x),
                ("rect.y", rect.y),
                ("rect.width", rect.width),
                ("rect.height", rect.height),
            ] {
                check_coordinate(name, value)?;
            }
            json!(shapes_in_rect(&shapes, rect))
        }
        Request::VectorTransform { shapes, transform } => to_json(transform_shapes(&shapes, &transform)?)?,
        Request::VectorSplitSegment { d, subpath, segment, t } => {
            let split = split_segment(&parse_path(&d)?, subpath, segment, t)?;
            json!({ "d": serialize_path(&split.model)?, "model": split.model, "anchor": split.anchor })
        }
        Request::VectorToPath { shape } => to_path(&shape)?,
    })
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
    fn vector_path_ops_round_trip_over_json() {
        let normalized = call(json!({ "op": "vectorNormalizePath", "d": "m0 0 h10 v10 z" }));
        assert_eq!(normalized["value"]["d"], "M0 0 L10 0 L10 10 Z");
        let model = normalized["value"]["model"].clone();
        assert_eq!(model["subpaths"][0]["closed"], true);
        assert_eq!(model["subpaths"][0]["anchors"][1], json!({ "x": 10.0, "y": 0.0 }));
        let back = call(json!({ "op": "vectorPathFromModel", "model": model }));
        assert_eq!(back["value"]["d"], "M0 0 L10 0 L10 10 Z");
        let curved = json!({ "subpaths": [{ "closed": false, "anchors": [
            { "x": 0, "y": 0, "out": { "x": 0, "y": 5 } }, { "x": 10, "y": 0, "in": { "x": 10, "y": 5 } }] }] });
        assert_eq!(
            call(json!({ "op": "vectorPathFromModel", "model": curved }))["value"]["d"],
            "M0 0 C0 5 10 5 10 0"
        );

        let split =
            call(json!({ "op": "vectorSplitSegment", "d": "M0 0 L10 0", "subpath": 0, "segment": 0, "t": 0.5 }));
        assert_eq!(split["value"]["d"], "M0 0 L5 0 L10 0");
        assert_eq!(split["value"]["anchor"], 1);
        assert_eq!(
            split["value"]["model"]["subpaths"][0]["anchors"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
    }

    #[test]
    fn vector_shape_ops_over_json() {
        let shapes = json!([
            { "id": "a", "type": "rect", "x": 0, "y": 0, "width": 10, "height": 10 },
            { "id": "b", "type": "path", "d": "M20 0 L30 0", "fill": "none", "stroke": "#000" }
        ]);
        let bounds = call(json!({ "op": "vectorBounds", "shapes": shapes }));
        assert_eq!(
            bounds["value"]["union"],
            json!({ "x": 0.0, "y": 0.0, "width": 30.0, "height": 10.0 })
        );
        assert_eq!(bounds["value"]["shapes"][1]["height"], 0.0);

        let hit = call(json!({ "op": "vectorHitTest", "shapes": shapes, "x": 25, "y": 1, "tolerance": 1 }));
        assert_eq!(hit["value"]["index"], 1);
        assert_eq!(hit["value"]["part"], "stroke");
        assert_eq!(hit["value"]["segment"], 0);
        let fill = call(json!({ "op": "vectorHitTest", "shapes": shapes, "x": 5, "y": 5, "tolerance": 1 }));
        assert_eq!(
            fill["value"],
            json!({ "index": 0, "part": "fill", "point": { "x": 5.0, "y": 5.0 } })
        );
        let miss = call(json!({ "op": "vectorHitTest", "shapes": shapes, "x": 50, "y": 50, "tolerance": 1 }));
        assert_eq!(miss, json!({ "ok": true, "value": null }));

        let marquee = call(
            json!({ "op": "vectorMarquee", "shapes": shapes, "rect": { "x": 5, "y": -5, "width": 20, "height": 10 } }),
        );
        assert_eq!(marquee["value"], json!([0, 1]));

        let moved = call(
            json!({ "op": "vectorTransform", "shapes": shapes, "transform": { "type": "translate", "dx": 1, "dy": 2 } }),
        );
        assert_eq!(moved["value"]["shapes"][0]["x"], 1.0);
        assert_eq!(moved["value"]["shapes"][1]["d"], "M21 2 L31 2");
        assert_eq!(moved["value"]["converted"], json!([]));
        let turned = json!([{ "id": "t", "type": "rect", "width": 10, "height": 10, "rotation": 10 }]);
        let squashed = call(json!({ "op": "vectorTransform", "shapes": turned,
            "transform": { "type": "scale", "sx": 2, "sy": 1, "origin": { "x": 0, "y": 0 } } }));
        assert_eq!(squashed["value"]["converted"], json!(["t"]));
        let rotated = call(json!({ "op": "vectorTransform", "shapes": shapes,
            "transform": { "type": "rotate", "degrees": 45, "origin": { "x": 5, "y": 5 } } }));
        assert_eq!(rotated["value"]["shapes"][0]["rotation"], 45.0);

        let path = call(json!({ "op": "vectorToPath", "shape": shapes[0] }));
        assert_eq!(
            path["value"],
            json!({ "id": "a", "type": "path", "d": "M0 0 L10 0 L10 10 L0 10 Z" })
        );
    }

    #[test]
    fn vector_ops_refuse_bad_input() {
        let rect = json!([{ "type": "rect", "width": 1, "height": 1 }]);
        for request in [
            json!({ "op": "vectorNormalizePath", "d": "M0 0 L" }),
            json!({ "op": "vectorNormalizePath" }),
            json!({ "op": "vectorPathFromModel", "model": { "subpaths": [{ "closed": false, "anchors": [{ "x": 2e9, "y": 0 }] }] } }),
            json!({ "op": "vectorPathFromModel", "model": { "subpaths": [{ "anchors": [] }] } }),
            json!({ "op": "vectorBounds", "shapes": {} }),
            json!({ "op": "vectorHitTest", "shapes": rect, "x": 0, "y": 0, "tolerance": -1 }),
            json!({ "op": "vectorHitTest", "shapes": rect, "x": 1e10, "y": 0, "tolerance": 1 }),
            json!({ "op": "vectorMarquee", "shapes": rect, "rect": { "x": 0, "y": 0, "width": 1 } }),
            json!({ "op": "vectorTransform", "shapes": rect, "transform": { "type": "skew", "x": 1 } }),
            json!({ "op": "vectorTransform", "shapes": rect, "transform": { "type": "scale", "sx": 0, "sy": 1, "origin": { "x": 0, "y": 0 } } }),
            json!({ "op": "vectorSplitSegment", "d": "M0 0 L1 0", "subpath": 0, "segment": 3, "t": 0.5 }),
            json!({ "op": "vectorSplitSegment", "d": "M0 0 L1 0", "subpath": 0, "segment": 0, "t": 1 }),
            json!({ "op": "vectorSplitSegment", "d": "M0 0 L1 0", "subpath": -1, "segment": 0, "t": 0.5 }),
            json!({ "op": "vectorToPath", "shape": { "type": "line", "points": [[0, 0]] } }),
        ] {
            let response = call(request.clone());
            assert_eq!(response["ok"], false, "{request}");
            assert!(response["error"].as_str().is_some_and(|e| !e.is_empty()), "{request}");
        }
    }

    /// Whether any number in `value` is missing where a box or point should have one: `null` inside an object.
    fn has_null_field(value: &Value) -> bool {
        match value {
            Value::Object(map) => map.values().any(|v| v.is_null() || has_null_field(v)),
            Value::Array(items) => items.iter().any(has_null_field),
            _ => false,
        }
    }

    #[test]
    fn huge_numbers_never_come_back_as_null() {
        let huge = json!([
            { "id": "a", "type": "ellipse", "radius": 1e308 },
            { "id": "b", "type": "ellipse", "cy": -1e308, "rx": 1, "ry": 1 },
            { "id": "c", "type": "rect", "x": 9e8, "y": -9e8, "width": 9e8, "height": 9e8, "rotation": 1e9 },
            { "id": "d", "type": "polygon", "points": [[1e300, 0], [0, 1], [1, 1]] }
        ]);
        let origin = json!({ "x": 0, "y": 0 });
        for request in [
            json!({ "op": "vectorBounds", "shapes": huge }),
            json!({ "op": "vectorHitTest", "shapes": huge, "x": 0, "y": 0, "tolerance": 1 }),
            json!({ "op": "vectorMarquee", "shapes": huge, "rect": { "x": -1e9, "y": -1e9, "width": 2e9, "height": 2e9 } }),
            json!({ "op": "vectorTransform", "shapes": huge, "transform": { "type": "rotate", "degrees": 33, "origin": origin } }),
            json!({ "op": "vectorToPath", "shape": huge[2] }),
        ] {
            let response = call(request.clone());
            if response["ok"] == true {
                assert!(!has_null_field(&response["value"]), "{request} gave {response}");
            }
        }
        let bounds = call(json!({ "op": "vectorBounds", "shapes": huge }));
        assert_eq!(
            bounds["value"]["shapes"],
            json!([null, null, bounds["value"]["shapes"][2], null])
        );
        assert!(bounds["value"]["union"]["width"].is_f64());
    }

    #[test]
    fn errors_are_responses_not_panics() {
        assert_eq!(call(json!({ "op": "nope" }))["ok"], false);
        assert!(invoke(b"not json").contains("\"ok\":false"));
    }
}
