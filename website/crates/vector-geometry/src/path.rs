//! SVG path data and the editor's model of it: subpaths of anchors, each with optional
//! handles at absolute positions.
//!
//! A segment from anchor `a` to anchor `b` is a cubic from `a` through `a.out` and `b.in`
//! to `b`, a missing handle sitting on its anchor; with both handles missing it is a line.
//! A closed subpath has one more segment, from its last anchor back to its first.
//!
//! Every command is read (relative ones, the shorthands `H`/`V`/`S`/`T`, quadratics, and
//! arcs as cubics), and written back as absolute `M`, `L`, `C` and `Z` with at most three
//! decimals and no exponent, which always matches the renderer's `PATH_DATA` pattern.

use kurbo::{Arc, BezPath, CubicBez, Line, PathSeg, SvgArc, Vec2};
use serde::{Deserialize, Serialize};

use crate::{check_coordinate, round3, CURVE_TOLERANCE};

#[derive(Debug, Clone, Copy, Default, PartialEq, Deserialize, Serialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    pub const fn new(x: f64, y: f64) -> Self {
        Point { x, y }
    }

    fn lerp(self, other: Point, t: f64) -> Point {
        Point::new(self.x + (other.x - self.x) * t, self.y + (other.y - self.y) * t)
    }

    /// This point mirrored through `centre`.
    fn reflect(self, centre: Point) -> Point {
        Point::new(2.0 * centre.x - self.x, 2.0 * centre.y - self.y)
    }

    pub(crate) fn kurbo(self) -> kurbo::Point {
        kurbo::Point::new(self.x, self.y)
    }

    pub(crate) fn from_kurbo(p: kurbo::Point) -> Point {
        Point::new(p.x, p.y)
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct Anchor {
    pub x: f64,
    pub y: f64,
    /// The handle shaping the segment that arrives here.
    #[serde(rename = "in", default, skip_serializing_if = "Option::is_none")]
    pub handle_in: Option<Point>,
    /// The handle shaping the segment that leaves from here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub out: Option<Point>,
}

impl Anchor {
    pub const fn corner(x: f64, y: f64) -> Self {
        Anchor {
            x,
            y,
            handle_in: None,
            out: None,
        }
    }

    pub fn point(&self) -> Point {
        Point::new(self.x, self.y)
    }

    /// A handle, or `None` when it sits on its anchor and so shapes nothing.
    fn handle(&self, at: Point) -> Option<Point> {
        (at != self.point()).then_some(at)
    }

    fn out_or_self(&self) -> Point {
        self.out.unwrap_or(self.point())
    }

    fn in_or_self(&self) -> Point {
        self.handle_in.unwrap_or(self.point())
    }

    /// Every position the anchor holds, itself first.
    pub(crate) fn points_mut(&mut self) -> impl Iterator<Item = (&mut f64, &mut f64)> {
        let handles = self
            .handle_in
            .iter_mut()
            .chain(self.out.iter_mut())
            .map(|p| (&mut p.x, &mut p.y));
        std::iter::once((&mut self.x, &mut self.y)).chain(handles)
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
pub struct SubPath {
    pub closed: bool,
    pub anchors: Vec<Anchor>,
}

impl SubPath {
    /// How many segments the subpath has: one per pair of neighbours, plus the closing one.
    pub fn segment_count(&self) -> usize {
        let n = self.anchors.len();
        match (self.closed, n) {
            (_, 0 | 1) => 0,
            (true, _) => n,
            (false, _) => n - 1,
        }
    }

    /// Segment `index` as a line or cubic, from anchor `index` to the next one.
    fn segment(&self, index: usize) -> PathSeg {
        let a = &self.anchors[index];
        let b = &self.anchors[(index + 1) % self.anchors.len()];
        if a.out.is_none() && b.handle_in.is_none() {
            PathSeg::Line(Line::new(a.point().kurbo(), b.point().kurbo()))
        } else {
            PathSeg::Cubic(CubicBez::new(
                a.point().kurbo(),
                a.out_or_self().kurbo(),
                b.in_or_self().kurbo(),
                b.point().kurbo(),
            ))
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize, Serialize)]
pub struct PathModel {
    pub subpaths: Vec<SubPath>,
}

/// One drawn segment of a model, with where it is in the model.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Segment {
    pub subpath: usize,
    pub index: usize,
    pub seg: PathSeg,
}

impl PathModel {
    /// Every segment that is stroked, in order.
    pub(crate) fn segments(&self) -> impl Iterator<Item = Segment> + '_ {
        self.subpaths.iter().enumerate().flat_map(|(s, sub)| {
            (0..sub.segment_count()).map(move |i| Segment {
                subpath: s,
                index: i,
                seg: sub.segment(i),
            })
        })
    }

    /// The area that is filled: SVG fills an open subpath as if it were closed by a line.
    pub(crate) fn fill_path(&self) -> BezPath {
        let mut path = BezPath::new();
        for sub in self.subpaths.iter().filter(|sub| sub.anchors.len() > 1) {
            path.move_to(sub.anchors[0].point().kurbo());
            for i in 0..sub.segment_count() {
                match sub.segment(i) {
                    PathSeg::Cubic(c) => path.curve_to(c.p1, c.p2, c.p3),
                    seg => path.line_to(seg.to_cubic().p3),
                }
            }
            path.close_path();
        }
        path
    }

    pub(crate) fn anchors(&self) -> impl Iterator<Item = &Anchor> {
        self.subpaths.iter().flat_map(|sub| sub.anchors.iter())
    }

    pub(crate) fn anchors_mut(&mut self) -> impl Iterator<Item = &mut Anchor> {
        self.subpaths.iter_mut().flat_map(|sub| sub.anchors.iter_mut())
    }

    /// Applies `map` to every anchor and handle.
    pub(crate) fn map_points(&mut self, map: impl Fn(Point) -> Point) {
        for anchor in self.anchors_mut() {
            for (x, y) in anchor.points_mut() {
                let p = map(Point::new(*x, *y));
                (*x, *y) = (p.x, p.y);
            }
        }
    }
}

/// Reads SVG path data. Any malformed input is an error, never a partial path.
pub fn parse_path(d: &str) -> Result<PathModel, String> {
    Parser::new(d).parse()
}

/// Writes the model as absolute path data with three decimals: `M x y L x y C … Z`.
pub fn serialize_path(model: &PathModel) -> Result<String, String> {
    for anchor in model.anchors() {
        let handles = anchor.handle_in.iter().chain(anchor.out.iter());
        for p in std::iter::once(anchor.point()).chain(handles.copied()) {
            check_coordinate("A path point", p.x)?;
            check_coordinate("A path point", p.y)?;
        }
    }
    let model = rounded(model);
    let mut parts: Vec<String> = Vec::new();
    for sub in model.subpaths.iter().filter(|sub| !sub.anchors.is_empty()) {
        let first = &sub.anchors[0];
        parts.push(format!("M{}", coords(&[first.point()])));
        for i in 0..sub.segment_count() {
            let is_closing = i + 1 == sub.anchors.len();
            match sub.segment(i) {
                // `Z` draws the closing line by itself.
                PathSeg::Line(_) if is_closing => {}
                PathSeg::Line(line) => parts.push(format!("L{}", coords(&[Point::from_kurbo(line.p1)]))),
                seg => {
                    let c = seg.to_cubic();
                    parts.push(format!("C{}", coords(&[c.p1, c.p2, c.p3].map(Point::from_kurbo))));
                }
            }
        }
        if sub.closed {
            parts.push("Z".to_owned());
        }
    }
    Ok(parts.join(" "))
}

/// The model as its path data will read back: every point at the three decimals it is written with,
/// and then what the parser makes of points that rounding brought together (a handle on its anchor
/// is no handle; a closed subpath that ends on its first anchor with a line ends one anchor earlier). Writing this
/// rather than the model itself keeps normalising idempotent: `M0 0 H0.00001 H0 Z` is written
/// `M0 0 Z`, not `M0 0 L0 0 Z`, which would read back as one anchor and be written differently.
fn rounded(model: &PathModel) -> PathModel {
    let mut model = model.clone();
    model.map_points(|p| Point::new(round3(p.x), round3(p.y)));
    for sub in &mut model.subpaths {
        for anchor in &mut sub.anchors {
            anchor.handle_in = anchor.handle_in.and_then(|h| anchor.handle(h));
            anchor.out = anchor.out.and_then(|h| anchor.handle(h));
        }
        // A closing line is not written, so the parser ends the subpath at the last anchor and
        // merges it into the first when they meet; a closing curve is written, and its end merged.
        while sub.closed && sub.anchors.len() > 1 && sub.anchors[0].handle_in.is_none() {
            let last = sub.anchors.last().expect("more than one anchor");
            if last.out.is_some() || last.point() != sub.anchors[0].point() {
                break;
            }
            let last = sub.anchors.pop().expect("more than one anchor");
            sub.anchors[0].handle_in = last.handle_in;
        }
    }
    model
}

/// Path data rewritten canonically, and its model.
pub fn normalize_path(d: &str) -> Result<(String, PathModel), String> {
    let model = parse_path(d)?;
    Ok((serialize_path(&model)?, model))
}

fn coords(points: &[Point]) -> String {
    points
        .iter()
        .map(|p| format!("{} {}", round3(p.x), round3(p.y)))
        .collect::<Vec<_>>()
        .join(" ")
}

/// The model after a split, and where the new anchor is.
#[derive(Debug, Clone, PartialEq)]
pub struct Split {
    pub model: PathModel,
    /// Index of the new anchor in its subpath.
    pub anchor: usize,
}

/// Inserts an anchor at `t` (strictly between 0 and 1) on a segment, without changing the
/// path's shape: a curve is split by de Casteljau's construction, a line at its point.
pub fn split_segment(model: &PathModel, subpath: usize, segment: usize, t: f64) -> Result<Split, String> {
    if !(t > 0.0 && t < 1.0) {
        return Err(format!("t must be between 0 and 1, exclusive (got {t})."));
    }
    let sub = model
        .subpaths
        .get(subpath)
        .ok_or_else(|| format!("The path has no subpath {subpath}."))?;
    if segment >= sub.segment_count() {
        return Err(format!("Subpath {subpath} has no segment {segment}."));
    }
    let mut next = model.clone();
    let anchors = &mut next.subpaths[subpath].anchors;
    let (a, b) = (segment, (segment + 1) % anchors.len());
    let inserted = match sub.segment(segment) {
        PathSeg::Cubic(c) => {
            let [p0, p1, p2, p3] = [c.p0, c.p1, c.p2, c.p3].map(Point::from_kurbo);
            let (q0, q1, q2) = (p0.lerp(p1, t), p1.lerp(p2, t), p2.lerp(p3, t));
            let (r0, r1) = (q0.lerp(q1, t), q1.lerp(q2, t));
            let s = r0.lerp(r1, t);
            anchors[a].out = anchors[a].handle(q0);
            anchors[b].handle_in = anchors[b].handle(q2);
            let mut anchor = Anchor::corner(s.x, s.y);
            anchor.handle_in = anchor.handle(r0);
            anchor.out = anchor.handle(r1);
            anchor
        }
        seg => {
            let p = Point::from_kurbo(kurbo::ParamCurve::eval(&seg, t));
            Anchor::corner(p.x, p.y)
        }
    };
    anchors.insert(segment + 1, inserted);
    Ok(Split {
        model: next,
        anchor: segment + 1,
    })
}

/// Builds the model while the parser reads commands.
#[derive(Default)]
struct Builder {
    subpaths: Vec<SubPath>,
    current: Point,
    /// Where the current subpath started: `Z` returns here.
    start: Point,
}

impl Builder {
    fn move_to(&mut self, p: Point) {
        self.subpaths.push(SubPath {
            closed: false,
            anchors: vec![Anchor::corner(p.x, p.y)],
        });
        self.current = p;
        self.start = p;
    }

    /// The subpath a drawing command adds to. After `Z`, SVG starts a new one at the
    /// closed subpath's start.
    fn open(&mut self) -> &mut SubPath {
        if self.subpaths.last().is_none_or(|sub| sub.closed) {
            self.move_to(self.start);
        }
        self.subpaths.last_mut().expect("a subpath was just opened")
    }

    fn line_to(&mut self, p: Point) {
        self.open().anchors.push(Anchor::corner(p.x, p.y));
        self.current = p;
    }

    fn cubic_to(&mut self, c1: Point, c2: Point, p: Point) {
        let anchors = &mut self.open().anchors;
        let last = anchors.last_mut().expect("an open subpath has an anchor");
        last.out = last.handle(c1);
        let mut anchor = Anchor::corner(p.x, p.y);
        anchor.handle_in = anchor.handle(c2);
        anchors.push(anchor);
        self.current = p;
    }

    /// A quadratic, raised to the cubic that draws the same curve.
    fn quad_to(&mut self, q: Point, p: Point) {
        let from = self.current;
        self.cubic_to(from.lerp(q, 2.0 / 3.0), p.lerp(q, 2.0 / 3.0), p);
    }

    fn arc_to(&mut self, radii: Point, x_rotation: f64, large_arc: bool, sweep: bool, p: Point) {
        if self.current == p {
            // SVG draws nothing for an arc that ends where it starts.
            return;
        }
        let arc = SvgArc {
            from: self.current.kurbo(),
            to: p.kurbo(),
            radii: Vec2::new(radii.x, radii.y),
            x_rotation: x_rotation.to_radians(),
            large_arc,
            sweep,
        };
        match Arc::from_svg_arc(&arc) {
            Some(arc) => {
                arc.to_cubic_beziers(CURVE_TOLERANCE, |c1, c2, end| {
                    self.cubic_to(Point::from_kurbo(c1), Point::from_kurbo(c2), Point::from_kurbo(end));
                });
                self.land_exactly_on(p);
            }
            // A zero radius makes the arc a line.
            None => self.line_to(p),
        }
    }

    /// Arcs end a rounding error away from their endpoint; put the last anchor on it.
    fn land_exactly_on(&mut self, p: Point) {
        let last = self.open().anchors.last_mut().expect("an open subpath has an anchor");
        let (dx, dy) = (p.x - last.x, p.y - last.y);
        (last.x, last.y) = (p.x, p.y);
        if let Some(h) = last.handle_in.as_mut() {
            (h.x, h.y) = (h.x + dx, h.y + dy);
        }
        self.current = p;
    }

    fn close(&mut self) {
        if let Some(sub) = self.subpaths.last_mut().filter(|sub| !sub.closed) {
            // A last anchor on top of the first is the same corner: keep one, with both handles.
            if sub.anchors.len() > 1 && sub.anchors[0].point() == sub.anchors[sub.anchors.len() - 1].point() {
                let last = sub.anchors.pop().expect("more than one anchor");
                sub.anchors[0].handle_in = last.handle_in;
            }
            sub.closed = true;
        }
        self.current = self.start;
    }
}

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
    builder: Builder,
    /// The previous command, upper-cased: decides what `S` and `T` reflect.
    previous: u8,
    /// The second control point of the previous cubic, or the control point of the previous quadratic.
    last_control: Point,
}

impl<'a> Parser<'a> {
    fn new(d: &'a str) -> Self {
        Parser {
            bytes: d.as_bytes(),
            pos: 0,
            builder: Builder::default(),
            previous: 0,
            last_control: Point::new(0.0, 0.0),
        }
    }

    fn parse(mut self) -> Result<PathModel, String> {
        let mut command: Option<u8> = None;
        loop {
            self.skip_whitespace();
            let Some(&c) = self.bytes.get(self.pos) else {
                break;
            };
            let next = if c.is_ascii_alphabetic() {
                self.pos += 1;
                c
            } else {
                match command {
                    // Numbers after a command repeat it; after a moveto they are linetos.
                    Some(previous) if is_number_start(c) && !previous.eq_ignore_ascii_case(&b'z') => match previous {
                        b'M' => b'L',
                        b'm' => b'l',
                        other => other,
                    },
                    _ => return Err(self.unexpected()),
                }
            };
            if command.is_none() && !next.eq_ignore_ascii_case(&b'm') {
                return Err("Path data must start with a moveto (M or m).".to_owned());
            }
            self.command(next)?;
            self.end_of_arguments()?;
            command = Some(next);
        }
        Ok(PathModel {
            subpaths: self.builder.subpaths,
        })
    }

    fn command(&mut self, c: u8) -> Result<(), String> {
        let relative = c.is_ascii_lowercase();
        let upper = c.to_ascii_uppercase();
        let origin = if relative {
            self.builder.current
        } else {
            Point::new(0.0, 0.0)
        };
        let current = self.builder.current;
        match upper {
            b'M' => {
                let p = self.point(origin)?;
                self.builder.move_to(p);
            }
            b'L' => {
                let p = self.point(origin)?;
                self.builder.line_to(p);
            }
            b'H' => {
                let x = self.number()? + origin.x;
                self.builder.line_to(Point::new(x, current.y));
            }
            b'V' => {
                let y = self.number()? + origin.y;
                self.builder.line_to(Point::new(current.x, y));
            }
            b'C' => {
                let (c1, c2, p) = (self.point(origin)?, self.point(origin)?, self.point(origin)?);
                self.builder.cubic_to(c1, c2, p);
                self.last_control = c2;
            }
            b'S' => {
                let c1 = self.reflected(b"CS");
                let (c2, p) = (self.point(origin)?, self.point(origin)?);
                self.builder.cubic_to(c1, c2, p);
                self.last_control = c2;
            }
            b'Q' => {
                let (q, p) = (self.point(origin)?, self.point(origin)?);
                self.builder.quad_to(q, p);
                self.last_control = q;
            }
            b'T' => {
                let q = self.reflected(b"QT");
                let p = self.point(origin)?;
                self.builder.quad_to(q, p);
                self.last_control = q;
            }
            b'A' => {
                let rx = self.number()?.abs();
                let ry = self.number()?.abs();
                let rotation = self.number()?;
                let large_arc = self.flag()?;
                let sweep = self.flag()?;
                let p = self.point(origin)?;
                self.builder.arc_to(Point::new(rx, ry), rotation, large_arc, sweep, p);
            }
            b'Z' => self.builder.close(),
            _ => return Err(format!("Unknown path command \"{}\".", c as char)),
        }
        self.previous = upper;
        Ok(())
    }

    /// The control point `S` or `T` starts with: the previous one mirrored through the
    /// current point when the previous command was of the same kind, else the current point.
    fn reflected(&self, kinds: &[u8]) -> Point {
        let current = self.builder.current;
        if kinds.contains(&self.previous) {
            self.last_control.reflect(current)
        } else {
            current
        }
    }

    fn point(&mut self, origin: Point) -> Result<Point, String> {
        let x = self.number()?;
        let y = self.number()?;
        Ok(Point::new(origin.x + x, origin.y + y))
    }

    /// A number, then an optional comma.
    fn number(&mut self) -> Result<f64, String> {
        self.skip_whitespace();
        let start = self.pos;
        self.eat_any(b"+-");
        let integer = self.digits();
        let fraction = if self.eat_any(b".") { self.digits() } else { 0 };
        if integer == 0 && fraction == 0 {
            self.pos = start;
            return Err(self.unexpected());
        }
        if self.eat_any(b"eE") {
            self.eat_any(b"+-");
            if self.digits() == 0 {
                return Err(format!("A number at {start} has an exponent with no digits."));
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.pos]).map_err(|e| e.to_string())?;
        let value: f64 = text.parse().map_err(|_| format!("\"{text}\" is not a number."))?;
        check_coordinate("A path number", value)?;
        self.skip_comma();
        Ok(value)
    }

    /// An arc flag: a single `0` or `1`, which needs no separator after it.
    fn flag(&mut self) -> Result<bool, String> {
        self.skip_whitespace();
        let flag = match self.bytes.get(self.pos) {
            Some(b'0') => false,
            Some(b'1') => true,
            _ => return Err(self.unexpected()),
        };
        self.pos += 1;
        self.skip_comma();
        Ok(flag)
    }

    fn digits(&mut self) -> usize {
        let start = self.pos;
        while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
            self.pos += 1;
        }
        self.pos - start
    }

    fn eat_any(&mut self, set: &[u8]) -> bool {
        let found = self.bytes.get(self.pos).is_some_and(|b| set.contains(b));
        if found {
            self.pos += 1;
        }
        found
    }

    fn skip_whitespace(&mut self) {
        while self.bytes.get(self.pos).is_some_and(|b| b" \t\n\r\x0c".contains(b)) {
            self.pos += 1;
        }
    }

    fn skip_comma(&mut self) {
        self.skip_whitespace();
        if self.eat_any(b",") {
            self.skip_whitespace();
        }
    }

    /// A command's arguments may not end with a comma: one must be followed by a number.
    fn end_of_arguments(&self) -> Result<(), String> {
        let before = self.bytes[..self.pos]
            .iter()
            .rev()
            .find(|b| !b" \t\n\r\x0c".contains(b));
        let follows_number = self.bytes.get(self.pos).is_some_and(|&b| is_number_start(b));
        if before == Some(&b',') && !follows_number {
            return Err(format!("A comma at {} is not followed by a number.", self.pos));
        }
        Ok(())
    }

    fn unexpected(&self) -> String {
        match self.bytes.get(self.pos) {
            Some(&b) => format!("Unexpected \"{}\" at {} in path data.", b as char, self.pos),
            None => "Path data ends in the middle of a command.".to_owned(),
        }
    }
}

fn is_number_start(b: u8) -> bool {
    b.is_ascii_digit() || matches!(b, b'.' | b'+' | b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normalized(d: &str) -> String {
        normalize_path(d).unwrap().0
    }

    #[test]
    fn writes_canonical_absolute_data() {
        assert_eq!(normalized("m10,20 l5 0 0 5z"), "M10 20 L15 20 L15 25 Z");
        assert_eq!(normalized("M0 0 H10 V10 h-10 v-10"), "M0 0 L10 0 L10 10 L0 10 L0 0");
        assert_eq!(normalized("M0 0 C1 2 3 4 5 6"), "M0 0 C1 2 3 4 5 6");
        assert_eq!(normalized("M0 0c1 2 3 4 5 6"), "M0 0 C1 2 3 4 5 6");
        assert_eq!(normalized(""), "");
    }

    #[test]
    fn reads_implicit_repeats_exponents_and_packed_numbers() {
        // After a moveto, extra pairs are linetos.
        assert_eq!(normalized("M0 0 10 0 10 10"), "M0 0 L10 0 L10 10");
        assert_eq!(normalized("m1 1 2 2"), "M1 1 L3 3");
        assert_eq!(normalized("M1e1 2E-1L+3,-.5"), "M10 0.2 L3 -0.5");
        // `.5.5` is two numbers, and so is `1-2`.
        assert_eq!(normalized("M.5.5L1-2"), "M0.5 0.5 L1 -2");
        assert_eq!(normalized("M 0 , 0 L 1 , 1"), "M0 0 L1 1");
        assert_eq!(normalized("M0 0L1 1 2 2 3 3"), "M0 0 L1 1 L2 2 L3 3");
        assert_eq!(normalized("M0 0C0 0 1 1 1 1 1 1 2 2 2 2"), "M0 0 L1 1 L2 2");
    }

    #[test]
    fn round_trips_its_own_output() {
        for d in [
            "M10 20 L15 20 L15 25 Z",
            "M0 0 C1 2 3 4 5 6 C7 8 9 10 11 12 Z M20 20 L30 30",
            "M0.125 -3.5 L1000000 0",
        ] {
            assert_eq!(normalized(d), d);
        }
    }

    #[test]
    fn writes_three_decimals_and_no_exponent() {
        assert_eq!(normalized("M0.00049 1.23456 L1e8 -1e-9"), "M0 1.235 L100000000 0");
    }

    #[test]
    fn reflects_controls_only_after_the_same_kind_of_curve() {
        // S after C mirrors the second control point through the current point.
        assert_eq!(
            normalized("M0 0 C0 10 10 10 10 0 S20 -10 20 0"),
            "M0 0 C0 10 10 10 10 0 C10 -10 20 -10 20 0"
        );
        // S after a line uses the current point.
        assert_eq!(normalized("M0 0 L10 0 S20 10 30 0"), "M0 0 L10 0 C10 0 20 10 30 0");
        // T after Q mirrors the quadratic's control; T after C does not use the cubic's.
        assert_eq!(
            normalized("M0 0 Q5 10 10 0 T20 0"),
            "M0 0 C3.333 6.667 6.667 6.667 10 0 C13.333 -6.667 16.667 -6.667 20 0"
        );
        assert_eq!(
            normalized("M0 0 C0 10 10 10 10 0 T20 0"),
            "M0 0 C0 10 10 10 10 0 C10 0 13.333 0 20 0"
        );
    }

    #[test]
    fn raises_quadratics_to_cubics() {
        assert_eq!(normalized("M0 0 Q30 30 60 0"), "M0 0 C20 20 40 20 60 0");
    }

    #[test]
    fn closing_merges_a_last_anchor_on_the_first() {
        let model = parse_path("M0 0 L10 0 L10 10 L0 0 Z").unwrap();
        assert_eq!(model.subpaths[0].anchors.len(), 3);
        assert_eq!(serialize_path(&model).unwrap(), "M0 0 L10 0 L10 10 Z");
        let curved = normalized("M0 0 L10 0 C10 10 0 10 0 0 Z");
        assert_eq!(curved, "M0 0 L10 0 C10 10 0 10 0 0 Z");
    }

    #[test]
    fn a_command_after_close_starts_at_the_closed_subpath_start() {
        let model = parse_path("M5 5 L10 5 Z l0 5").unwrap();
        assert_eq!(model.subpaths.len(), 2);
        assert_eq!(serialize_path(&model).unwrap(), "M5 5 L10 5 Z M5 5 L5 10");
        assert_eq!(normalized("M5 5 L10 5 Z m1 1 l1 0"), "M5 5 L10 5 Z M6 6 L7 6");
    }

    #[test]
    fn arcs_become_cubics_close_to_the_true_arc() {
        // A half circle of radius 50 around (50, 0), and one with compact flags.
        for d in ["M0 0 A50 50 0 0 1 100 0", "M0 0a50,50 0 01100,0"] {
            let model = parse_path(d).unwrap();
            let last = model.subpaths[0].anchors.last().unwrap();
            assert_eq!(last.point(), Point::new(100.0, 0.0));
            let mut worst: f64 = 0.0;
            for segment in model.segments() {
                for i in 0..=20 {
                    let p = kurbo::ParamCurve::eval(&segment.seg, f64::from(i) / 20.0);
                    worst = worst.max(((p.x - 50.0).hypot(p.y) - 50.0).abs());
                }
            }
            assert!(worst < 0.01, "{d}: strays {worst} from the circle");
        }
        // The sweep flag picks the side: sweep 1 goes through negative y here.
        let model = parse_path("M0 0 A50 50 0 0 1 100 0").unwrap();
        let mid = kurbo::ParamCurve::eval(&model.segments().next().unwrap().seg, 1.0);
        assert!(mid.y < 0.0);
        // Radii too small are scaled up; a zero radius is a line; an arc to itself is nothing.
        assert_eq!(normalized("M0 0 A0 5 0 0 1 10 0"), "M0 0 L10 0");
        assert_eq!(normalized("M0 0 A5 5 0 0 1 0 0"), "M0 0");
        let tiny = parse_path("M0 0 A1 1 0 0 1 100 0").unwrap();
        assert_eq!(tiny.subpaths[0].anchors.last().unwrap().point(), Point::new(100.0, 0.0));
    }

    #[test]
    fn malformed_data_is_an_error() {
        for d in [
            "L0 0",
            "M0",
            "M0 0 L",
            "M0 0 X1 1",
            "M0 0 L1 1,",
            "M0 0 L1,,1",
            "M0 0 L1e 1",
            "M0 0 L. 1",
            "M0 0 Z 1 1",
            "M0 0 A5 5 0 2 1 10 10",
            "M0 0 L1e10 0",
            "M0 0 L1e999 0",
            "M0 0 <script>",
        ] {
            assert!(parse_path(d).is_err(), "{d:?} should be rejected");
        }
    }

    /// Whether the renderer accepts `d`: `PATH_DATA` in nodes.ts, read from its source.
    fn renderer_accepts(d: &str) -> bool {
        let source = include_str!("../../../packages/renderer/src/nodes.ts");
        let start = source.find("const PATH_DATA = /^[").expect(
            "packages/renderer/src/nodes.ts no longer defines PATH_DATA as a character class; update this test",
        );
        let class = &source[start + "const PATH_DATA = /^[".len()..];
        let class = &class[..class.find("]*$/").expect("PATH_DATA ends with ]*$/")];
        d.chars().all(|c| {
            class.contains(c)
                || (c.is_ascii_digit() && class.contains("0-9"))
                || (c == ' ' && class.contains("\\s"))
                || (c == '-' && class.contains("\\-"))
        })
    }

    #[test]
    fn output_matches_the_renderers_path_data_pattern() {
        let model = parse_path("m-1.5e2.5 1 2q2 3 4 5t6 7a8 9 10 1 0 -11 12s1 2 3 4h-0.0001v1e-3z").unwrap();
        let d = serialize_path(&model).unwrap();
        assert!(!d.contains('e'), "{d}");
        assert!(renderer_accepts(&d), "{d} has characters PATH_DATA rejects");
        assert!(
            !renderer_accepts("M0 0 url(x)"),
            "the check itself must reject something"
        );
    }

    /// kurbo's `BezPath::from_svg` gets these wrong, which is why this parser exists: do not
    /// swap it back in without these passing.
    /// Found by the path_parse fuzz target: points that rounding brings together are written as the
    /// parser reads them back, so normalising twice changes nothing.
    #[test]
    fn normalising_is_idempotent_when_rounding_joins_points() {
        for (d, want) in [
            ("M0 0 H101e-7 H0 Z", "M0 0 Z"),
            ("M0 0 L5 5 L0.0004 0 Z", "M0 0 L5 5 Z"),
            ("M0 0 C0.0001 0 10 10.0002 10 10", "M0 0 L10 10"),
            ("M0 0 C0.0001 0 5 5.0002 5 5 Z", "M0 0 L5 5 Z"),
            ("M0 0 V10 0 0H0 ZZ", "M0 0 L0 10 Z"),
            ("M0 0 L10 0 C10 10 0 10 0 0.0001 Z", "M0 0 L10 0 C10 10 0 10 0 0 Z"),
        ] {
            let once = normalized(d);
            assert_eq!(normalized(&once), once, "{d}");
            assert_eq!(once, want, "{d}");
        }
    }

    #[test]
    fn pins_what_kurbos_svg_parser_gets_wrong() {
        // S after Q: there is no cubic control to mirror, so the first control is the current point.
        assert_eq!(
            normalized("M0 0 Q5 10 10 0 S20 10 30 0"),
            "M0 0 C3.333 6.667 6.667 6.667 10 0 C10 0 20 10 30 0"
        );
        // T after C: likewise, the quadratic control is the current point.
        assert_eq!(
            normalized("M0 0 C0 10 10 10 10 0 T20 0"),
            "M0 0 C0 10 10 10 10 0 C10 0 13.333 0 20 0"
        );
        // `+` starts an implicitly repeated number.
        assert_eq!(normalized("M0 0 L1 1+2+2"), "M0 0 L1 1 L2 2");
        // Arcs within 0.01, not kurbo's 0.1: checked in `arcs_become_cubics_close_to_the_true_arc`.
    }

    #[test]
    fn splits_lines_and_curves_without_changing_their_shape() {
        let model = parse_path("M0 0 L10 0 C10 10 0 10 0 0 Z").unwrap();
        let line = split_segment(&model, 0, 0, 0.25).unwrap();
        assert_eq!(line.anchor, 1);
        assert_eq!(
            serialize_path(&line.model).unwrap(),
            "M0 0 L2.5 0 L10 0 C10 10 0 10 0 0 Z"
        );

        let curve = split_segment(&model, 0, 1, 0.5).unwrap();
        assert_eq!(curve.anchor, 2);
        assert_eq!(
            serialize_path(&curve.model).unwrap(),
            "M0 0 L10 0 C10 5 7.5 7.5 5 7.5 C2.5 7.5 0 5 0 0 Z"
        );
        let before = model.segments().nth(1).unwrap().seg;
        let after: Vec<_> = curve.model.segments().skip(1).take(2).map(|s| s.seg).collect();
        for t in [0.1, 0.3] {
            let a = kurbo::ParamCurve::eval(&before, t / 2.0);
            let b = kurbo::ParamCurve::eval(&after[0], t);
            assert!(a.distance(b) < 1e-9);
        }

        // The closing line of a closed subpath gets its anchor at the end.
        for split in [&line, &curve] {
            assert!(renderer_accepts(&serialize_path(&split.model).unwrap()));
        }

        let square = parse_path("M0 0 L10 0 L10 10 Z").unwrap();
        let closing = split_segment(&square, 0, 2, 0.5).unwrap();
        assert_eq!(closing.anchor, 3);
        assert_eq!(serialize_path(&closing.model).unwrap(), "M0 0 L10 0 L10 10 L5 5 Z");
    }

    #[test]
    fn splitting_checks_its_arguments() {
        let model = parse_path("M0 0 L10 0").unwrap();
        assert!(split_segment(&model, 0, 0, 0.0).is_err());
        assert!(split_segment(&model, 0, 0, 1.0).is_err());
        assert!(split_segment(&model, 0, 0, f64::NAN).is_err());
        assert!(split_segment(&model, 0, 1, 0.5).is_err());
        assert!(split_segment(&model, 1, 0, 0.5).is_err());
    }

    #[test]
    fn serializing_rejects_points_out_of_range() {
        let mut model = parse_path("M0 0 L1 1").unwrap();
        model.subpaths[0].anchors[1].out = Some(Point::new(f64::INFINITY, 0.0));
        assert!(serialize_path(&model).is_err());
    }
}
