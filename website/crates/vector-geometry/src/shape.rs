//! Shapes as the renderer draws them (`shapeElement` in packages/renderer/src/nodes.ts):
//! their bounds, what is under a point, and what a marquee touches.
//!
//! A shape the renderer would skip (a line with fewer than two points, path data that does
//! not parse, an unknown type) is skipped here too, so it is never hit or selected.

use kurbo::{Line, ParamCurve, ParamCurveExtrema, ParamCurveNearest, Shape as _};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::path::{parse_path, Anchor, PathModel, Point, SubPath};
use crate::{Box2, MAX_COORDINATE};

/// What a shape is, in viewBox units.
#[derive(Debug, Clone, PartialEq)]
pub enum Geometry {
    /// `rotation` is in degrees clockwise about the centre; `rx`/`ry` are already clamped.
    Rect {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        rx: f64,
        ry: f64,
        rotation: f64,
    },
    Ellipse {
        cx: f64,
        cy: f64,
        rx: f64,
        ry: f64,
        rotation: f64,
    },
    Line {
        from: Point,
        to: Point,
    },
    Polygon {
        points: Vec<Point>,
    },
    Path {
        model: PathModel,
    },
}

/// How a shape is painted, as far as hit testing cares.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Paint {
    pub filled: bool,
    pub stroked: bool,
    pub stroke_width: f64,
    pub even_odd: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Shape {
    pub geometry: Geometry,
    pub paint: Paint,
}

/// The kappa that makes four cubics the closest match to a circle.
const KAPPA: f64 = 0.552_284_749_830_793_4;

fn number(shape: &Map<String, Value>, key: &str) -> Option<f64> {
    shape.get(key).and_then(Value::as_f64).filter(|v| v.is_finite())
}

/// Every number a shape is read from. One beyond [`MAX_COORDINATE`] would overflow the arithmetic on it (and come
/// back as `null` in JSON), so such a shape is skipped like any other the renderer cannot place.
const NUMBER_FIELDS: [&str; 11] = [
    "x",
    "y",
    "width",
    "height",
    "rx",
    "ry",
    "cx",
    "cy",
    "radius",
    "rotation",
    "strokeWidth",
];

fn in_range(value: f64) -> bool {
    value.abs() <= MAX_COORDINATE
}

fn numbers_in_range(shape: &Map<String, Value>) -> bool {
    NUMBER_FIELDS.iter().all(|key| number(shape, key).is_none_or(in_range))
}

/// A size: missing is 0, negative makes SVG skip the shape (so `None`).
fn size(shape: &Map<String, Value>, key: &str) -> Option<f64> {
    match number(shape, key) {
        Some(v) if v < 0.0 => None,
        v => Some(v.unwrap_or(0.0)),
    }
}

/// Every point, or `None` if any is malformed, as the renderer's `pointPairs` decides.
fn points(shape: &Map<String, Value>) -> Option<Vec<Point>> {
    shape
        .get("points")?
        .as_array()?
        .iter()
        .map(|pair| {
            let pair = pair.as_array()?;
            let x = pair.first()?.as_f64().filter(|v| v.is_finite() && in_range(*v))?;
            let y = pair.get(1)?.as_f64().filter(|v| v.is_finite() && in_range(*v))?;
            Some(Point::new(x, y))
        })
        .collect()
}

/// `none` and `transparent` paint nothing; anything else (or nothing, for a fill) paints.
fn paints(value: Option<&Value>, default: bool) -> bool {
    match value.and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()) {
        Some(paint) => paint != "none" && paint != "transparent",
        None => default,
    }
}

/// SVG's corner radii: one given sets both, and each is at most half the side.
fn corner_radii(shape: &Map<String, Value>, width: f64, height: f64) -> (f64, f64) {
    let rx = number(shape, "rx").filter(|v| *v >= 0.0);
    let ry = number(shape, "ry").filter(|v| *v >= 0.0);
    let (rx, ry) = match (rx, ry) {
        (Some(rx), Some(ry)) => (rx, ry),
        (Some(r), None) | (None, Some(r)) => (r, r),
        (None, None) => (0.0, 0.0),
    };
    (rx.min(width / 2.0), ry.min(height / 2.0))
}

fn rotation(shape: &Map<String, Value>) -> f64 {
    number(shape, "rotation").unwrap_or(0.0)
}

fn read_geometry(shape: &Map<String, Value>) -> Option<Geometry> {
    match shape.get("type")?.as_str()? {
        "rect" => {
            let (width, height) = (size(shape, "width")?, size(shape, "height")?);
            let (rx, ry) = corner_radii(shape, width, height);
            Some(Geometry::Rect {
                x: number(shape, "x").unwrap_or(0.0),
                y: number(shape, "y").unwrap_or(0.0),
                width,
                height,
                rx,
                ry,
                rotation: rotation(shape),
            })
        }
        "ellipse" => {
            let radius = number(shape, "radius");
            let rx = number(shape, "rx").or(radius);
            let ry = number(shape, "ry").or(radius);
            // SVG 2: a missing radius takes the other one.
            let (rx, ry) = (rx.or(ry).unwrap_or(0.0), ry.or(rx).unwrap_or(0.0));
            if rx < 0.0 || ry < 0.0 {
                return None;
            }
            Some(Geometry::Ellipse {
                cx: number(shape, "cx").unwrap_or(0.0),
                cy: number(shape, "cy").unwrap_or(0.0),
                rx,
                ry,
                rotation: rotation(shape),
            })
        }
        "line" => match points(shape)?.as_slice() {
            [from, to, ..] => Some(Geometry::Line { from: *from, to: *to }),
            _ => None,
        },
        "polygon" => Some(points(shape)?)
            .filter(|points| points.len() >= 3)
            .map(|points| Geometry::Polygon { points }),
        "path" => Some(Geometry::Path {
            model: parse_path(shape.get("d")?.as_str()?).ok()?,
        }),
        _ => None,
    }
}

/// Reads a shape the way the renderer does, or `None` if the renderer would skip it.
pub fn read_shape(value: &Value) -> Option<Shape> {
    let shape = value.as_object().filter(|shape| numbers_in_range(shape))?;
    let geometry = read_geometry(shape)?;
    let stroke_width = number(shape, "strokeWidth").filter(|w| *w >= 0.0).unwrap_or(1.0);
    Some(Shape {
        geometry,
        paint: Paint {
            filled: paints(shape.get("fill"), true),
            stroked: paints(shape.get("stroke"), false) && stroke_width > 0.0,
            stroke_width,
            even_odd: shape.get("fillRule").and_then(Value::as_str) == Some("evenodd"),
        },
    })
}

/// Rotates `p` by `degrees` clockwise (in y-down coordinates) about `centre`.
pub(crate) fn rotate_point(p: Point, centre: Point, degrees: f64) -> Point {
    if degrees == 0.0 {
        return p;
    }
    let (sin, cos) = degrees.to_radians().sin_cos();
    let (dx, dy) = (p.x - centre.x, p.y - centre.y);
    Point::new(centre.x + dx * cos - dy * sin, centre.y + dx * sin + dy * cos)
}

/// Adds `anchor` unless it sits on the previous one, in which case the two become one corner.
fn push_anchor(anchors: &mut Vec<Anchor>, anchor: Anchor) {
    match anchors.last_mut() {
        Some(last) if last.point() == anchor.point() => last.out = anchor.out,
        _ => anchors.push(anchor),
    }
}

fn closed(mut anchors: Vec<Anchor>) -> PathModel {
    if anchors.len() > 1 && anchors[0].point() == anchors[anchors.len() - 1].point() {
        let last = anchors.pop().expect("more than one anchor");
        anchors[0].handle_in = last.handle_in;
    }
    PathModel {
        subpaths: vec![SubPath { closed: true, anchors }],
    }
}

fn curved(x: f64, y: f64, handle_in: (f64, f64), out: (f64, f64)) -> Anchor {
    Anchor {
        x,
        y,
        handle_in: Some(Point::new(handle_in.0, handle_in.1)),
        out: Some(Point::new(out.0, out.1)),
    }
}

/// A rectangle as anchors, clockwise from its top-left corner (after the corner's curve).
fn rect_model(x: f64, y: f64, w: f64, h: f64, rx: f64, ry: f64) -> PathModel {
    if rx <= 0.0 || ry <= 0.0 {
        return closed(
            [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
                .map(|(x, y)| Anchor::corner(x, y))
                .into(),
        );
    }
    let (kx, ky) = (rx * KAPPA, ry * KAPPA);
    let (right, bottom) = (x + w, y + h);
    let mut anchors = Vec::with_capacity(8);
    for anchor in [
        curved(x + rx, y, (x + rx - kx, y), (x + rx, y)),
        curved(right - rx, y, (right - rx, y), (right - rx + kx, y)),
        curved(right, y + ry, (right, y + ry - ky), (right, y + ry)),
        curved(right, bottom - ry, (right, bottom - ry), (right, bottom - ry + ky)),
        curved(right - rx, bottom, (right - rx + kx, bottom), (right - rx, bottom)),
        curved(x + rx, bottom, (x + rx, bottom), (x + rx - kx, bottom)),
        curved(x, bottom - ry, (x, bottom - ry + ky), (x, bottom - ry)),
        curved(x, y + ry, (x, y + ry), (x, y + ry - ky)),
    ] {
        // A handle on its own anchor is no handle.
        let tidy = Anchor {
            handle_in: anchor.handle_in.filter(|h| *h != anchor.point()),
            out: anchor.out.filter(|h| *h != anchor.point()),
            ..anchor
        };
        push_anchor(&mut anchors, tidy);
    }
    closed(anchors)
}

/// An ellipse as four curved anchors, clockwise from its rightmost point.
fn ellipse_model(cx: f64, cy: f64, rx: f64, ry: f64) -> PathModel {
    let (kx, ky) = (rx * KAPPA, ry * KAPPA);
    closed(vec![
        curved(cx + rx, cy, (cx + rx, cy - ky), (cx + rx, cy + ky)),
        curved(cx, cy + ry, (cx + kx, cy + ry), (cx - kx, cy + ry)),
        curved(cx - rx, cy, (cx - rx, cy + ky), (cx - rx, cy - ky)),
        curved(cx, cy - ry, (cx - kx, cy - ry), (cx + kx, cy - ry)),
    ])
}

impl Geometry {
    /// The centre a rect or ellipse rotates about: the centre of its unrotated box.
    pub fn centre(&self) -> Option<Point> {
        match *self {
            Geometry::Rect {
                x, y, width, height, ..
            } => Some(Point::new(x + width / 2.0, y + height / 2.0)),
            Geometry::Ellipse { cx, cy, .. } => Some(Point::new(cx, cy)),
            _ => None,
        }
    }

    /// The shape as a path, rotation included. Curves of ellipses and rounded corners are
    /// the usual four-cubics-per-turn approximation, which an editor can work with.
    pub fn to_model(&self) -> PathModel {
        let (mut model, rotation) = match self {
            Geometry::Rect {
                x,
                y,
                width,
                height,
                rx,
                ry,
                rotation,
            } => (rect_model(*x, *y, *width, *height, *rx, *ry), *rotation),
            Geometry::Ellipse {
                cx,
                cy,
                rx,
                ry,
                rotation,
            } => (ellipse_model(*cx, *cy, *rx, *ry), *rotation),
            Geometry::Line { from, to } => (
                PathModel {
                    subpaths: vec![SubPath {
                        closed: false,
                        anchors: vec![Anchor::corner(from.x, from.y), Anchor::corner(to.x, to.y)],
                    }],
                },
                0.0,
            ),
            Geometry::Polygon { points } => (closed(points.iter().map(|p| Anchor::corner(p.x, p.y)).collect()), 0.0),
            Geometry::Path { model } => (model.clone(), 0.0),
        };
        if let Some(centre) = self.centre() {
            model.map_points(|p| rotate_point(p, centre, rotation));
        }
        model
    }

    /// The tight box around what the shape draws, after rotation and without its stroke.
    pub fn bounds(&self) -> Option<Box2> {
        match *self {
            Geometry::Rect {
                x,
                y,
                width,
                height,
                rx,
                ry,
                rotation,
            } => {
                // The extremes of a rounded rectangle lie on its corner ellipses, which sit
                // inside it whole, so its box is the box of those four ellipses (points when
                // the corners are square).
                let centre = Point::new(x + width / 2.0, y + height / 2.0);
                let corners = [
                    (x + rx, y + ry),
                    (x + width - rx, y + ry),
                    (x + width - rx, y + height - ry),
                    (x + rx, y + height - ry),
                ];
                let boxes = corners
                    .map(|(cx, cy)| ellipse_box(rotate_point(Point::new(cx, cy), centre, rotation), rx, ry, rotation));
                boxes.into_iter().reduce(union)
            }
            Geometry::Ellipse {
                cx,
                cy,
                rx,
                ry,
                rotation,
            } => Some(ellipse_box(Point::new(cx, cy), rx, ry, rotation)),
            Geometry::Line { from, to } => points_box([from, to]),
            Geometry::Polygon { ref points } => points_box(points.iter().copied()),
            Geometry::Path { ref model } => {
                let anchors = points_box(model.anchors().map(Anchor::point));
                model
                    .segments()
                    .map(|s| from_rect(ParamCurveExtrema::bounding_box(&s.seg)))
                    .fold(anchors, |acc, b| Some(acc.map_or(b, |acc| union(acc, b))))
            }
        }
    }
}

/// The box of an ellipse rotated by `degrees`: its half-widths are the lengths of the
/// rotated radii projected onto each axis.
fn ellipse_box(centre: Point, rx: f64, ry: f64, degrees: f64) -> Box2 {
    let (sin, cos) = degrees.to_radians().sin_cos();
    let half_w = (rx * cos).hypot(ry * sin);
    let half_h = (rx * sin).hypot(ry * cos);
    Box2 {
        x: centre.x - half_w,
        y: centre.y - half_h,
        width: half_w * 2.0,
        height: half_h * 2.0,
    }
}

fn points_box(points: impl IntoIterator<Item = Point>) -> Option<Box2> {
    points
        .into_iter()
        .map(|p| Box2 {
            x: p.x,
            y: p.y,
            width: 0.0,
            height: 0.0,
        })
        .reduce(union)
}

fn from_rect(rect: kurbo::Rect) -> Box2 {
    Box2 {
        x: rect.x0,
        y: rect.y0,
        width: rect.width(),
        height: rect.height(),
    }
}

fn union(a: Box2, b: Box2) -> Box2 {
    let (x, y) = (a.x.min(b.x), a.y.min(b.y));
    Box2 {
        x,
        y,
        width: (a.x + a.width).max(b.x + b.width) - x,
        height: (a.y + a.height).max(b.y + b.height) - y,
    }
}

/// The bounds of one shape, or `None` if the renderer would skip it.
pub fn shape_bounds(value: &Value) -> Option<Box2> {
    read_shape(value)?.geometry.bounds()
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ShapesBounds {
    /// One per input shape, `null` for a skipped one.
    pub shapes: Vec<Option<Box2>>,
    /// Around every shape that has bounds.
    pub union: Option<Box2>,
}

pub fn shapes_bounds(values: &[Value]) -> ShapesBounds {
    let shapes: Vec<Option<Box2>> = values.iter().map(shape_bounds).collect();
    let union = shapes.iter().flatten().copied().reduce(union);
    ShapesBounds { shapes, union }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HitPart {
    Fill,
    Stroke,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShapeHit {
    /// Index of the shape in the input.
    pub index: usize,
    pub part: HitPart,
    /// For a stroke hit on a path: the segment hit, and where on it, for inserting an anchor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subpath: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub t: Option<f64>,
    /// The nearest point on the outline for a stroke hit; the point tested for a fill hit.
    pub point: Point,
}

/// Accuracy of nearest-point searches, far below anything visible.
const NEAREST_ACCURACY: f64 = 1e-6;

fn nearest_on_outline(shape: &Shape, model: &PathModel, p: Point) -> Option<(f64, ShapeHit)> {
    let is_path = matches!(shape.geometry, Geometry::Path { .. });
    model
        .segments()
        .map(|s| {
            let nearest = s.seg.nearest(p.kurbo(), NEAREST_ACCURACY);
            let hit = ShapeHit {
                index: 0,
                part: HitPart::Stroke,
                subpath: is_path.then_some(s.subpath),
                segment: is_path.then_some(s.index),
                t: is_path.then_some(nearest.t),
                point: Point::from_kurbo(s.seg.eval(nearest.t)),
            };
            (nearest.distance_sq.sqrt(), hit)
        })
        .min_by(|a, b| a.0.total_cmp(&b.0))
}

fn fill_contains(shape: &Shape, model: &PathModel, p: Point) -> bool {
    let winding = model.fill_path().winding(p.kurbo());
    if shape.paint.even_odd {
        winding % 2 != 0
    } else {
        winding != 0
    }
}

/// The topmost shape under `(x, y)`: later shapes paint over earlier ones. A shape's
/// outline counts within `tolerance` plus half its stroke (an unstroked outline only within
/// `tolerance`, so an invisible shape can still be picked), and its inside counts when it is
/// filled, by its fill rule.
pub fn hit_test_shapes(values: &[Value], x: f64, y: f64, tolerance: f64) -> Option<ShapeHit> {
    let p = Point::new(x, y);
    values.iter().enumerate().rev().find_map(|(index, value)| {
        let shape = read_shape(value)?;
        let model = shape.geometry.to_model();
        let reach = tolerance
            + if shape.paint.stroked {
                shape.paint.stroke_width / 2.0
            } else {
                0.0
            };
        if let Some((distance, hit)) = nearest_on_outline(&shape, &model, p) {
            if distance <= reach {
                return Some(ShapeHit { index, ..hit });
            }
        }
        (shape.paint.filled && fill_contains(&shape, &model, p)).then_some(ShapeHit {
            index,
            part: HitPart::Fill,
            subpath: None,
            segment: None,
            t: None,
            point: p,
        })
    })
}

fn rect_contains(rect: &Box2, p: Point) -> bool {
    p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height
}

/// Whether a marquee touches the shape: some of its outline lies inside, or the marquee is
/// inside its fill.
fn touches(shape: &Shape, rect: &Box2) -> bool {
    let model = shape.geometry.to_model();
    if model.anchors().any(|a| rect_contains(rect, a.point())) {
        return true;
    }
    let (left, top, right, bottom) = (rect.x, rect.y, rect.x + rect.width, rect.y + rect.height);
    let edges = [
        Line::new((left, top), (right, top)),
        Line::new((right, top), (right, bottom)),
        Line::new((right, bottom), (left, bottom)),
        Line::new((left, bottom), (left, top)),
    ];
    // An outline that reaches inside without an anchor there crosses an edge.
    if model
        .segments()
        .any(|s| edges.iter().any(|edge| !s.seg.intersect_line(*edge).is_empty()))
    {
        return true;
    }
    let centre = Point::new(left + rect.width / 2.0, top + rect.height / 2.0);
    shape.paint.filled && fill_contains(shape, &model, centre)
}

/// Indices of the shapes a marquee touches, in order.
pub fn shapes_in_rect(values: &[Value], rect: Box2) -> Vec<usize> {
    let rect = Box2 {
        x: rect.x.min(rect.x + rect.width),
        y: rect.y.min(rect.y + rect.height),
        width: rect.width.abs(),
        height: rect.height.abs(),
    };
    values
        .iter()
        .enumerate()
        .filter(|(_, value)| read_shape(value).is_some_and(|shape| touches(&shape, &rect)))
        .map(|(index, _)| index)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::round3;
    use serde_json::json;

    fn close(a: Box2, b: Box2) -> bool {
        [(a.x, b.x), (a.y, b.y), (a.width, b.width), (a.height, b.height)]
            .iter()
            .all(|(p, q)| (p - q).abs() < 1e-6)
    }

    const fn b(x: f64, y: f64, width: f64, height: f64) -> Box2 {
        Box2 { x, y, width, height }
    }

    #[test]
    fn reads_shapes_as_leniently_as_the_renderer() {
        for skipped in [
            json!("rect"),
            json!({ "type": "star" }),
            json!({ "type": "line", "points": [[0, 0]] }),
            json!({ "type": "polygon", "points": [[0, 0], [1, 1]] }),
            json!({ "type": "polygon", "points": [[0, 0], [1, 1], [2, "x"]] }),
            json!({ "type": "path", "d": "M0 0 L" }),
            json!({ "type": "path" }),
            json!({ "type": "rect", "width": -1, "height": 5 }),
            json!({ "type": "ellipse", "radius": 1e308 }),
            json!({ "type": "ellipse", "cy": -1e308, "rx": 1 }),
            json!({ "type": "rect", "width": 1, "height": 1, "rotation": 1e10 }),
            json!({ "type": "line", "points": [[0, 0], [2e9, 0]] }),
        ] {
            assert_eq!(read_shape(&skipped), None, "{skipped}");
        }
        let ellipse = read_shape(&json!({ "type": "ellipse", "radius": 5, "ry": 2 })).unwrap();
        assert_eq!(
            ellipse.geometry,
            Geometry::Ellipse {
                cx: 0.0,
                cy: 0.0,
                rx: 5.0,
                ry: 2.0,
                rotation: 0.0
            }
        );
        let rect = read_shape(&json!({ "type": "rect", "width": 10, "height": 4, "rx": 3, "fill": "None" })).unwrap();
        assert!(matches!(rect.geometry, Geometry::Rect { rx, ry, .. } if rx == 3.0 && ry == 2.0));
        assert!(!rect.paint.filled);
        assert!(!rect.paint.stroked);
        let stroked = read_shape(&json!({ "type": "line", "points": [[0, 0], [1, 1]], "stroke": "red" })).unwrap();
        assert!(stroked.paint.stroked);
        assert_eq!(stroked.paint.stroke_width, 1.0);
    }

    #[test]
    fn bounds_are_tight_after_rotation() {
        let rect = json!({ "type": "rect", "x": 10, "y": 20, "width": 40, "height": 20 });
        assert_eq!(shape_bounds(&rect), Some(b(10.0, 20.0, 40.0, 20.0)));
        // Rotated a quarter turn about its centre (30, 30), it stands upright.
        let turned = json!({ "type": "rect", "x": 10, "y": 20, "width": 40, "height": 20, "rotation": 90 });
        assert!(close(shape_bounds(&turned).unwrap(), b(20.0, 10.0, 20.0, 40.0)));
        // A square at 45° spans its diagonal.
        let diamond = json!({ "type": "rect", "width": 10, "height": 10, "rotation": 45 });
        let d = 10.0 * std::f64::consts::SQRT_2;
        assert!(close(
            shape_bounds(&diamond).unwrap(),
            b(5.0 - d / 2.0, 5.0 - d / 2.0, d, d)
        ));
        // A round-cornered square at 45° reaches less far: its corners are cut.
        let round = json!({ "type": "rect", "width": 10, "height": 10, "rx": 5, "rotation": 45 });
        assert!(
            close(shape_bounds(&round).unwrap(), b(0.0, 0.0, 10.0, 10.0)),
            "a circle at any angle"
        );
        let ellipse = json!({ "type": "ellipse", "cx": 0, "cy": 0, "rx": 20, "ry": 10, "rotation": 90 });
        assert!(close(shape_bounds(&ellipse).unwrap(), b(-10.0, -20.0, 20.0, 40.0)));
        // A curve's box reaches its extremes, not its handles.
        let curve = json!({ "type": "path", "d": "M0 0 C0 40 40 40 40 0" });
        assert!(close(shape_bounds(&curve).unwrap(), b(0.0, 0.0, 40.0, 30.0)));
        let polygon = json!({ "type": "polygon", "points": [[0, 5], [10, -5], [3, 8]] });
        assert_eq!(shape_bounds(&polygon), Some(b(0.0, -5.0, 10.0, 13.0)));
    }

    /// The renderer writes `rotate(r cx cy)` for these shapes; this crate must turn them about
    /// the same centre, or the editor's overlay drifts from what is drawn.
    #[test]
    fn rotates_about_the_centre_the_renderer_uses() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../packages/renderer/src/test/vector-rotation.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let shape = read_shape(&case["shape"]).unwrap();
            let centre = shape.geometry.centre().unwrap();
            let rotation = match shape.geometry {
                Geometry::Rect { rotation, .. } | Geometry::Ellipse { rotation, .. } => round3(rotation),
                _ => unreachable!("the fixture holds rects and ellipses"),
            };
            let written =
                (rotation != 0.0).then(|| format!("rotate({} {} {})", rotation, round3(centre.x), round3(centre.y)));
            assert_eq!(json!(written), case["transform"], "{}", case["shape"]);
        }
    }

    #[test]
    fn bounds_of_many_skip_bad_shapes() {
        let result = shapes_bounds(&[
            json!({ "type": "rect", "width": 10, "height": 10 }),
            json!({ "type": "nope" }),
            json!({ "type": "line", "points": [[20, 20], [30, 25]] }),
        ]);
        assert_eq!(result.shapes[1], None);
        assert_eq!(result.union, Some(b(0.0, 0.0, 30.0, 25.0)));
        assert_eq!(shapes_bounds(&[]).union, None);
    }

    #[test]
    fn hit_tests_the_topmost_shape_by_fill_and_stroke() {
        let shapes = [
            json!({ "type": "rect", "width": 100, "height": 100, "fill": "#eee" }),
            json!({ "type": "ellipse", "cx": 50, "cy": 50, "rx": 20, "ry": 20, "fill": "none", "stroke": "red", "strokeWidth": 4 }),
        ];
        // Inside the ring but off its stroke: the rect below.
        let inside = hit_test_shapes(&shapes, 50.0, 50.0, 1.0).unwrap();
        assert_eq!((inside.index, inside.part), (0, HitPart::Fill));
        // On the ring, within half the stroke plus the tolerance.
        let ring = hit_test_shapes(&shapes, 72.5, 50.0, 1.0).unwrap();
        assert_eq!((ring.index, ring.part), (1, HitPart::Stroke));
        // Four cubics stray at most 0.03% of the radius from the circle.
        assert!((ring.point.x - 70.0).abs() < 0.01 && (ring.point.y - 50.0).abs() < 0.01);
        assert_eq!(ring.segment, None, "only paths report segments");
        assert_eq!(hit_test_shapes(&shapes, 150.0, 50.0, 1.0), None);
    }

    #[test]
    fn paths_report_the_segment_and_where_on_it() {
        let shapes = [json!({ "type": "path", "d": "M0 0 L100 0 L100 100", "fill": "none" })];
        let hit = hit_test_shapes(&shapes, 40.0, 2.0, 3.0).unwrap();
        assert_eq!((hit.subpath, hit.segment), (Some(0), Some(0)));
        assert!((hit.t.unwrap() - 0.4).abs() < 1e-6);
        assert_eq!(hit.point, Point::new(40.0, 0.0));
        assert_eq!(
            hit_test_shapes(&shapes, 40.0, 5.0, 3.0),
            None,
            "unfilled, so the inside is empty"
        );
    }

    #[test]
    fn fill_rules_decide_what_is_inside() {
        // A square inside a square, both drawn the same way round: a hole only by even-odd.
        let d = "M0 0 L30 0 L30 30 L0 30 Z M10 10 L20 10 L20 20 L10 20 Z";
        let nonzero = [json!({ "type": "path", "d": d })];
        let evenodd = [json!({ "type": "path", "d": d, "fillRule": "evenodd" })];
        assert!(hit_test_shapes(&nonzero, 15.0, 15.0, 0.0).is_some());
        assert_eq!(hit_test_shapes(&evenodd, 15.0, 15.0, 0.0), None);
        assert!(hit_test_shapes(&evenodd, 5.0, 15.0, 0.0).is_some());
        // An open path fills as if closed.
        let open = [json!({ "type": "path", "d": "M0 0 L10 0 L10 10" })];
        assert_eq!(
            hit_test_shapes(&open, 8.0, 2.0, 0.0).map(|h| h.part),
            Some(HitPart::Fill)
        );
        // A rotated rect is hit where it is drawn.
        let turned = [json!({ "type": "rect", "width": 40, "height": 2, "rotation": 90 })];
        assert!(hit_test_shapes(&turned, 20.0, -15.0, 0.0).is_some());
        assert_eq!(hit_test_shapes(&turned, 35.0, 1.0, 0.0), None);
        let transparent = [json!({ "type": "rect", "width": 40, "height": 40, "fill": "transparent" })];
        assert_eq!(hit_test_shapes(&transparent, 20.0, 20.0, 0.0), None);
    }

    #[test]
    fn a_marquee_selects_what_it_touches() {
        let shapes = [
            json!({ "type": "rect", "x": 0, "y": 0, "width": 10, "height": 10 }),
            json!({ "type": "line", "points": [[0, 50], [100, 50]] }),
            json!({ "type": "ellipse", "cx": 200, "cy": 200, "rx": 50, "ry": 50 }),
            json!({ "type": "ellipse", "cx": 200, "cy": 200, "rx": 50, "ry": 50, "fill": "none" }),
            json!({ "type": "nope" }),
        ];
        assert_eq!(shapes_in_rect(&shapes, b(5.0, 5.0, 10.0, 10.0)), vec![0]);
        // Crosses the line between its ends.
        assert_eq!(shapes_in_rect(&shapes, b(40.0, 40.0, 10.0, 20.0)), vec![1]);
        // Inside the filled circle, not touching either outline.
        assert_eq!(shapes_in_rect(&shapes, b(190.0, 190.0, 20.0, 20.0)), vec![2]);
        // A marquee dragged up and to the left works the same.
        assert_eq!(shapes_in_rect(&shapes, b(15.0, 15.0, -10.0, -10.0)), vec![0]);
        assert!(shapes_in_rect(&shapes, b(120.0, 0.0, 10.0, 10.0)).is_empty());
    }
}
