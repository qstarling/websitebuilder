//! Moving, scaling and rotating shapes, and turning shapes into paths.
//!
//! Rects and ellipses keep their type and a `rotation` as long as the result is still a
//! rect or ellipse. A rotated one scaled unevenly would be a skewed shape, which SVG's
//! `<rect>` and `<ellipse>` cannot draw, so it becomes a path and its id is listed in
//! [`TransformResult::converted`]. Every other shape has its points moved, rotation baked in.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::path::{serialize_path, PathModel, Point};
use crate::shape::{read_shape, rotate_point, Geometry};
use crate::{check_coordinate, round3};

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Transform {
    Translate {
        dx: f64,
        dy: f64,
    },
    /// A negative factor flips.
    Scale {
        sx: f64,
        sy: f64,
        origin: Point,
    },
    /// Clockwise, in y-down coordinates, like SVG's `rotate()`.
    Rotate {
        degrees: f64,
        origin: Point,
    },
}

impl Transform {
    fn validate(&self) -> Result<(), String> {
        match *self {
            Transform::Translate { dx, dy } => {
                check_coordinate("dx", dx)?;
                check_coordinate("dy", dy)?;
            }
            Transform::Scale { sx, sy, origin } => {
                for (name, factor) in [("sx", sx), ("sy", sy)] {
                    if check_coordinate(name, factor)? == 0.0 {
                        return Err(format!("{name} must not be 0: the shape would vanish."));
                    }
                }
                check_point(origin)?;
            }
            Transform::Rotate { degrees, origin } => {
                check_coordinate("degrees", degrees)?;
                check_point(origin)?;
            }
        }
        Ok(())
    }

    fn apply(&self, p: Point) -> Point {
        match *self {
            Transform::Translate { dx, dy } => Point::new(p.x + dx, p.y + dy),
            Transform::Scale { sx, sy, origin } => {
                Point::new(origin.x + (p.x - origin.x) * sx, origin.y + (p.y - origin.y) * sy)
            }
            Transform::Rotate { degrees, origin } => rotate_point(p, origin, degrees),
        }
    }
}

fn check_point(p: Point) -> Result<(), String> {
    check_coordinate("origin.x", p.x)?;
    check_coordinate("origin.y", p.y)?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TransformResult {
    /// The shapes, in input order. A shape the renderer would skip is returned unchanged.
    pub shapes: Vec<Value>,
    /// Ids of the rects and ellipses that had to become paths.
    pub converted: Vec<String>,
}

/// The fields that hold a shape's geometry, which a conversion to a path replaces with `d`.
const GEOMETRY_KEYS: [&str; 12] = [
    "x", "y", "width", "height", "rx", "ry", "cx", "cy", "radius", "rotation", "points", "d",
];

/// Applies `transform` to every shape.
pub fn transform_shapes(values: &[Value], transform: &Transform) -> Result<TransformResult, String> {
    transform.validate()?;
    let mut result = TransformResult {
        shapes: Vec::with_capacity(values.len()),
        converted: Vec::new(),
    };
    for value in values {
        let (Some(shape), Some(object)) = (read_shape(value), value.as_object()) else {
            result.shapes.push(value.clone());
            continue;
        };
        let transformed = match &shape.geometry {
            Geometry::Rect { .. } | Geometry::Ellipse { .. } => match transform_box(&shape.geometry, transform) {
                Some(geometry) => box_value(object, &geometry)?,
                None => {
                    if let Some(id) = object.get("id").and_then(Value::as_str) {
                        result.converted.push(id.to_owned());
                    }
                    let mut model = shape.geometry.to_model();
                    model.map_points(|p| transform.apply(p));
                    path_value(object, &model)?
                }
            },
            Geometry::Line { .. } | Geometry::Polygon { .. } => points_value(object, transform)?,
            Geometry::Path { model } => {
                let mut model = model.clone();
                model.map_points(|p| transform.apply(p));
                let mut next = object.clone();
                next.insert("d".to_owned(), Value::from(serialize_path(&model)?));
                Value::Object(next)
            }
        };
        result.shapes.push(transformed);
    }
    Ok(result)
}

/// The shape as a path, keeping its id, name and paint.
pub fn to_path(value: &Value) -> Result<Value, String> {
    let shape = read_shape(value).ok_or("The shape is not one the renderer can draw.")?;
    let object = value.as_object().ok_or("The shape is not an object.")?;
    path_value(object, &shape.geometry.to_model())
}

/// Angles that are a whole number of quarter turns, within float noise.
fn quarter_turns(degrees: f64) -> Option<i64> {
    let quarters = degrees / 90.0;
    // A whole number of quarter turns is well within i64 for any accepted angle.
    ((quarters - quarters.round()).abs() < 1e-9).then(|| quarters.round() as i64)
}

/// A rect or ellipse after `transform`, or `None` when it cannot stay one.
fn transform_box(geometry: &Geometry, transform: &Transform) -> Option<Geometry> {
    let centre = geometry.centre()?;
    let rotation = match geometry {
        Geometry::Rect { rotation, .. } | Geometry::Ellipse { rotation, .. } => *rotation,
        _ => return None,
    };
    // Factors along the shape's own width and height, and its rotation afterwards.
    let (fw, fh, rotation) = match *transform {
        Transform::Translate { .. } => (1.0, 1.0, rotation),
        Transform::Rotate { degrees, .. } => (1.0, 1.0, rotation + degrees),
        Transform::Scale { sx, sy, .. } => {
            let (ax, ay) = (sx.abs(), sy.abs());
            let (fw, fh) = match quarter_turns(rotation) {
                _ if ax == ay => (ax, ay),
                Some(q) if q % 2 == 0 => (ax, ay),
                Some(_) => (ay, ax),
                None => return None,
            };
            // A flip mirrors the angle; both shapes look the same turned half a turn.
            (fw, fh, if sx * sy < 0.0 { -rotation } else { rotation })
        }
    };
    let c = transform.apply(centre);
    Some(match *geometry {
        Geometry::Rect {
            width, height, rx, ry, ..
        } => {
            let (width, height) = (width * fw, height * fh);
            Geometry::Rect {
                x: c.x - width / 2.0,
                y: c.y - height / 2.0,
                width,
                height,
                rx: rx * fw,
                ry: ry * fh,
                rotation,
            }
        }
        Geometry::Ellipse { rx, ry, .. } => Geometry::Ellipse {
            cx: c.x,
            cy: c.y,
            rx: rx * fw,
            ry: ry * fh,
            rotation,
        },
        _ => return None,
    })
}

/// An angle in (-180, 180], rounded like every written number.
fn normal_degrees(degrees: f64) -> f64 {
    let turned = degrees.rem_euclid(360.0);
    round3(if turned > 180.0 { turned - 360.0 } else { turned })
}

fn set_number(object: &mut Map<String, Value>, key: &str, value: f64) -> Result<(), String> {
    check_coordinate(key, value)?;
    object.insert(key.to_owned(), Value::from(round3(value)));
    Ok(())
}

fn set_rotation(object: &mut Map<String, Value>, degrees: f64) {
    let degrees = normal_degrees(degrees);
    if degrees == 0.0 {
        object.remove("rotation");
    } else {
        object.insert("rotation".to_owned(), Value::from(degrees));
    }
}

fn box_value(object: &Map<String, Value>, geometry: &Geometry) -> Result<Value, String> {
    let mut next = object.clone();
    match *geometry {
        Geometry::Rect {
            x,
            y,
            width,
            height,
            rx,
            ry,
            rotation,
        } => {
            for (key, value) in [("x", x), ("y", y), ("width", width), ("height", height)] {
                set_number(&mut next, key, value)?;
            }
            if rx > 0.0 && ry > 0.0 {
                set_number(&mut next, "rx", rx)?;
                set_number(&mut next, "ry", ry)?;
            } else {
                next.remove("rx");
                next.remove("ry");
            }
            set_rotation(&mut next, rotation);
        }
        Geometry::Ellipse {
            cx,
            cy,
            rx,
            ry,
            rotation,
        } => {
            // Separate radii, since a scale may make them differ.
            next.remove("radius");
            for (key, value) in [("cx", cx), ("cy", cy), ("rx", rx), ("ry", ry)] {
                set_number(&mut next, key, value)?;
            }
            set_rotation(&mut next, rotation);
        }
        _ => return Err("Only rects and ellipses keep their box.".to_owned()),
    }
    Ok(Value::Object(next))
}

fn points_value(object: &Map<String, Value>, transform: &Transform) -> Result<Value, String> {
    let mut next = object.clone();
    let points = object
        .get("points")
        .and_then(Value::as_array)
        .ok_or("A line or polygon has no points.")?;
    let moved = points
        .iter()
        .map(|pair| {
            let coordinate = |i: usize| pair.get(i).and_then(Value::as_f64).unwrap_or(0.0);
            let p = transform.apply(Point::new(coordinate(0), coordinate(1)));
            check_coordinate("A point", p.x)?;
            check_coordinate("A point", p.y)?;
            Ok(Value::from(vec![round3(p.x), round3(p.y)]))
        })
        .collect::<Result<Vec<_>, String>>()?;
    next.insert("points".to_owned(), Value::from(moved));
    next.remove("rotation");
    Ok(Value::Object(next))
}

fn path_value(object: &Map<String, Value>, model: &PathModel) -> Result<Value, String> {
    let mut next = object.clone();
    for key in GEOMETRY_KEYS {
        next.remove(key);
    }
    next.insert("type".to_owned(), Value::from("path"));
    next.insert("d".to_owned(), Value::from(serialize_path(model)?));
    Ok(Value::Object(next))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shape::shape_bounds;
    use serde_json::json;

    fn one(shape: Value, transform: Transform) -> TransformResult {
        transform_shapes(&[shape], &transform).unwrap()
    }

    const ORIGIN: Point = Point::new(0.0, 0.0);

    #[test]
    fn translates_every_kind_of_shape() {
        let t = Transform::Translate { dx: 5.0, dy: -2.0 };
        let result = transform_shapes(
            &[
                json!({ "id": "r", "type": "rect", "x": 1, "y": 1, "width": 4, "height": 4, "fill": "red" }),
                json!({ "id": "e", "type": "ellipse", "cx": 0, "cy": 0, "radius": 3 }),
                json!({ "id": "l", "type": "line", "points": [[0, 0], [1, 1]] }),
                json!({ "id": "p", "type": "path", "d": "M0 0 L1 1" }),
                json!({ "id": "bad", "type": "star" }),
            ],
            &t,
        )
        .unwrap();
        assert_eq!(
            result.shapes[0],
            json!({ "id": "r", "type": "rect", "x": 6.0, "y": -1.0, "width": 4.0, "height": 4.0, "fill": "red" })
        );
        assert_eq!(
            result.shapes[1],
            json!({ "id": "e", "type": "ellipse", "cx": 5.0, "cy": -2.0, "rx": 3.0, "ry": 3.0 })
        );
        assert_eq!(result.shapes[2]["points"], json!([[5.0, -2.0], [6.0, -1.0]]));
        assert_eq!(result.shapes[3]["d"], "M5 -2 L6 -1");
        assert_eq!(result.shapes[4], json!({ "id": "bad", "type": "star" }));
        assert!(result.converted.is_empty());
    }

    #[test]
    fn rotating_a_rect_turns_it_about_the_origin_and_keeps_it_a_rect() {
        let rect = json!({ "id": "r", "type": "rect", "x": 10, "y": 0, "width": 10, "height": 4 });
        let result = one(
            rect,
            Transform::Rotate {
                degrees: 90.0,
                origin: ORIGIN,
            },
        );
        // The centre (15, 2) goes to (-2, 15); the size stays, and the angle is stored.
        assert_eq!(result.shapes[0]["x"], -7.0);
        assert_eq!(result.shapes[0]["y"], 13.0);
        assert_eq!(result.shapes[0]["rotation"], 90.0);
        let back = one(
            result.shapes[0].clone(),
            Transform::Rotate {
                degrees: -90.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(back.shapes[0].get("rotation"), None, "a rotation of 0 is left out");
        assert_eq!(back.shapes[0]["x"], 10.0);
        let wrapped = one(
            json!({ "type": "ellipse", "rx": 2, "ry": 1, "rotation": 170 }),
            Transform::Rotate {
                degrees: 30.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(wrapped.shapes[0]["rotation"], -160.0);
    }

    #[test]
    fn rotation_is_baked_into_points_and_paths() {
        let line = json!({ "type": "line", "points": [[10, 0], [20, 0]] });
        let result = one(
            line,
            Transform::Rotate {
                degrees: 90.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(result.shapes[0]["points"], json!([[0.0, 10.0], [0.0, 20.0]]));
        assert_eq!(result.shapes[0].get("rotation"), None);
        let path = json!({ "type": "path", "d": "M10 0 C10 5 5 10 0 10" });
        let result = one(
            path,
            Transform::Rotate {
                degrees: 180.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(result.shapes[0]["d"], "M-10 0 C-10 -5 -5 -10 0 -10");
    }

    #[test]
    fn scaling_keeps_boxes_where_it_can_and_flips_on_negative_factors() {
        let rect = json!({ "id": "r", "type": "rect", "x": 0, "y": 0, "width": 10, "height": 4, "rx": 1 });
        let wide = one(
            rect.clone(),
            Transform::Scale {
                sx: 2.0,
                sy: 3.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(
            wide.shapes[0],
            json!({ "id": "r", "type": "rect", "x": 0.0, "y": 0.0, "width": 20.0, "height": 12.0, "rx": 2.0, "ry": 3.0 })
        );
        let flipped = one(
            rect,
            Transform::Scale {
                sx: -1.0,
                sy: 1.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(flipped.shapes[0]["x"], -10.0);
        assert_eq!(flipped.shapes[0]["width"], 10.0);

        // A quarter-turned rect scaled along x grows along its own height.
        let upright = json!({ "id": "u", "type": "rect", "x": 0, "y": 0, "width": 10, "height": 2, "rotation": 90 });
        let result = one(
            upright,
            Transform::Scale {
                sx: 2.0,
                sy: 1.0,
                origin: Point::new(5.0, 1.0),
            },
        );
        assert_eq!(
            (result.shapes[0]["width"].as_f64(), result.shapes[0]["height"].as_f64()),
            (Some(10.0), Some(4.0))
        );
        assert!(result.converted.is_empty());

        // Mirroring a turned ellipse mirrors its angle; an even scale keeps any angle.
        let ellipse = json!({ "id": "e", "type": "ellipse", "rx": 4, "ry": 2, "rotation": 30 });
        let mirrored = one(
            ellipse.clone(),
            Transform::Scale {
                sx: -1.0,
                sy: 1.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(mirrored.shapes[0]["rotation"], -30.0);
        let even = one(
            ellipse,
            Transform::Scale {
                sx: 2.0,
                sy: 2.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(
            (even.shapes[0]["rx"].as_f64(), even.shapes[0]["rotation"].as_f64()),
            (Some(8.0), Some(30.0))
        );
    }

    #[test]
    fn a_turned_box_scaled_unevenly_becomes_a_path() {
        let rect = json!({ "id": "r", "name": "Tile", "type": "rect", "x": 0, "y": 0, "width": 10, "height": 10, "rotation": 45, "fill": "#123" });
        let result = one(
            rect.clone(),
            Transform::Scale {
                sx: 2.0,
                sy: 1.0,
                origin: ORIGIN,
            },
        );
        assert_eq!(result.converted, vec!["r".to_owned()]);
        let path = &result.shapes[0];
        assert_eq!(path["type"], "path");
        assert_eq!(
            (path["name"].as_str(), path["fill"].as_str()),
            (Some("Tile"), Some("#123"))
        );
        for key in ["x", "rotation", "width"] {
            assert_eq!(path.get(key), None);
        }
        // The diamond, twice as wide.
        let before = shape_bounds(&rect).unwrap();
        let after = shape_bounds(path).unwrap();
        assert!((after.width - before.width * 2.0).abs() < 1e-3 && (after.height - before.height).abs() < 1e-3);
    }

    /// The editor puts transformed shapes back by id, so every output keeps the fields that are
    /// not geometry, whatever the shape and the transform, conversions included.
    #[test]
    fn transforms_keep_id_name_and_paint() {
        let look = json!({ "name": "Layer", "fill": "#123", "stroke": "red", "strokeWidth": 2, "fillRule": "evenodd",
            "strokeLinecap": "round", "strokeLinejoin": "bevel" });
        let with_look = |id: &str, shape: Value| {
            let mut object = look.as_object().unwrap().clone();
            object.extend(shape.as_object().unwrap().clone());
            object.insert("id".to_owned(), Value::from(id));
            Value::Object(object)
        };
        let shapes = [
            with_look("r", json!({ "type": "rect", "width": 4, "height": 2, "rotation": 30 })),
            with_look("e", json!({ "type": "ellipse", "rx": 4, "ry": 2 })),
            with_look("l", json!({ "type": "line", "points": [[0, 0], [1, 1]] })),
            with_look("g", json!({ "type": "polygon", "points": [[0, 0], [1, 0], [1, 1]] })),
            with_look("p", json!({ "type": "path", "d": "M0 0 L1 1" })),
        ];
        for transform in [
            Transform::Translate { dx: 1.0, dy: 1.0 },
            Transform::Rotate {
                degrees: 10.0,
                origin: ORIGIN,
            },
            Transform::Scale {
                sx: -2.0,
                sy: 1.0,
                origin: ORIGIN,
            },
        ] {
            let result = transform_shapes(&shapes, &transform).unwrap();
            for (before, after) in shapes.iter().zip(&result.shapes) {
                assert_eq!(after["id"], before["id"], "{transform:?}");
                for key in look.as_object().unwrap().keys() {
                    assert_eq!(after[key], before[key], "{key} after {transform:?} on {}", before["id"]);
                }
            }
        }
    }

    #[test]
    fn transforms_check_their_numbers() {
        let shapes = [json!({ "type": "rect", "width": 1, "height": 1 })];
        for t in [
            Transform::Scale {
                sx: 0.0,
                sy: 1.0,
                origin: ORIGIN,
            },
            Transform::Translate { dx: f64::NAN, dy: 0.0 },
            Transform::Rotate {
                degrees: f64::INFINITY,
                origin: ORIGIN,
            },
            Transform::Translate { dx: 2e9, dy: 0.0 },
        ] {
            assert!(transform_shapes(&shapes, &t).is_err(), "{t:?}");
        }
        let far = [json!({ "type": "line", "points": [[9e8, 0], [0, 0]] })];
        assert!(transform_shapes(
            &far,
            &Transform::Scale {
                sx: 10.0,
                sy: 1.0,
                origin: ORIGIN
            }
        )
        .is_err());
    }

    #[test]
    fn any_shape_becomes_an_equivalent_path() {
        let cases = [
            (json!({ "type": "rect", "x": 1, "y": 2, "width": 3, "height": 4 }), "M1 2 L4 2 L4 6 L1 6 Z"),
            (json!({ "type": "line", "points": [[0, 0], [5, 5]] }), "M0 0 L5 5"),
            (json!({ "type": "polygon", "points": [[0, 0], [5, 0], [5, 5]] }), "M0 0 L5 0 L5 5 Z"),
            (json!({ "type": "path", "d": "m0 0 h5" }), "M0 0 L5 0"),
            (
                json!({ "type": "ellipse", "cx": 0, "cy": 0, "rx": 10, "ry": 5 }),
                "M10 0 C10 2.761 5.523 5 0 5 C-5.523 5 -10 2.761 -10 0 C-10 -2.761 -5.523 -5 0 -5 C5.523 -5 10 -2.761 10 0 Z",
            ),
        ];
        for (shape, d) in cases {
            let path = to_path(&shape).unwrap();
            assert_eq!(path["d"], d, "{shape}");
            assert_eq!(path["type"], "path");
        }
        // A rounded rect: straight edges, a cubic per corner, and always the same anchors in the same
        // order (clockwise from the end of the top-left corner), so their indices can be relied on.
        let corners = to_path(&json!({ "type": "rect", "width": 20, "height": 10, "rx": 2 })).unwrap();
        assert_eq!(
            corners["d"],
            "M2 0 L18 0 C19.105 0 20 0.895 20 2 L20 8 C20 9.105 19.105 10 18 10 L2 10 C0.895 10 0 9.105 0 8 L0 2 C0 0.895 0.895 0 2 0 Z"
        );
        // A rounded rect has eight anchors, and keeps its box.
        let rounded = json!({ "type": "rect", "width": 20, "height": 10, "rx": 4, "rotation": 30 });
        let path = to_path(&rounded).unwrap();
        assert_eq!(path["d"].as_str().unwrap().matches('C').count(), 4);
        let (a, b) = (shape_bounds(&rounded).unwrap(), shape_bounds(&path).unwrap());
        assert!((a.width - b.width).abs() < 0.01 && (a.height - b.height).abs() < 0.01);
        assert!(to_path(&json!({ "type": "line", "points": [] })).is_err());
    }
}
