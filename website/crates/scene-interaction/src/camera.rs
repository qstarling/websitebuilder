//! The orbit camera's state, its limits, and what three needs to draw it.
//!
//! The camera orbits `target` at `radius`, at an azimuth and polar angle in degrees (three's
//! `Spherical`: theta from +Z toward +X, phi from +Y). An orthographic camera keeps `radius`
//! fixed and zooms with `zoom` instead. The state carries its resolved limits and the model's
//! bounds, so a step needs nothing else to clamp it.

use crate::json::{numbers, object, show, Reader, ToJson};
use crate::math::{add, clamp, length, scale, spherical_angles, spherical_direction, sub, wrap_degrees, Vec3};
use crate::{check_finite, check_vec3, MAX_COORDINATE};

/// The polar angle never quite reaches a pole, where the camera's `up` would be parallel to its view.
pub const POLE_MARGIN: f64 = 0.01;
const DEFAULT_FOV: f64 = 45.0;
/// The furthest a camera may be: far enough to fit the largest bounds at a 1° field of view.
pub const MAX_DISTANCE: f64 = 1e9;
/// The nearest, and the smallest zoom or view height: far above the subnormals that would overflow a quotient.
pub const MIN_DISTANCE: f64 = 1e-6;
/// The view a fitted camera starts from: in front of the model, a little above it.
const FIT_AZIMUTH: f64 = 0.0;
const FIT_POLAR: f64 = 75.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Projection {
    Perspective,
    Orthographic,
}

/// The model's axis-aligned box in the default scene, after node transforms.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bounds {
    pub min: Vec3,
    pub max: Vec3,
}

impl Bounds {
    pub fn check(&self) -> Result<(), String> {
        check_vec3("bounds.min", self.min)?;
        check_vec3("bounds.max", self.max)?;
        if (0..3).any(|i| self.min[i] > self.max[i]) {
            return Err("bounds.min must not be greater than bounds.max.".into());
        }
        Ok(())
    }

    pub fn center(&self) -> Vec3 {
        scale(add(self.min, self.max), 0.5)
    }

    /// Half the diagonal; 1 for an empty or degenerate box, so a camera can still be placed.
    pub fn radius(&self) -> f64 {
        let r = length(sub(self.max, self.min)) / 2.0;
        if r > 1e-9 {
            r
        } else {
            1.0
        }
    }

    /// The box grown about its centre by `factor`.
    pub fn grown(&self, factor: f64) -> Bounds {
        let c = self.center();
        let half = scale(sub(self.max, self.min), factor / 2.0);
        Bounds {
            min: sub(c, half),
            max: add(c, half),
        }
    }

    pub fn clamp(&self, p: Vec3) -> Vec3 {
        [0, 1, 2].map(|i| clamp(p[i], self.min[i], self.max[i]))
    }
}

/// The authored `camera.limits`, every field optional.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Limits {
    pub min_distance: Option<f64>,
    pub max_distance: Option<f64>,
    pub min_polar: Option<f64>,
    pub max_polar: Option<f64>,
    pub min_azimuth: Option<f64>,
    pub max_azimuth: Option<f64>,
    pub pan: Option<bool>,
    pub zoom: Option<bool>,
}

/// Where the problem is (a field of the limits) and what it is.
#[derive(Debug, Clone, PartialEq)]
pub struct LimitIssue {
    pub path: String,
    pub message: String,
}

impl Limits {
    /// Every problem with the limits. A limit with an issue is not used: [`Limits::resolve`] takes its default.
    pub fn issues(&self) -> Vec<LimitIssue> {
        let mut issues = Vec::new();
        let mut issue = |path: &str, message: String| {
            issues.push(LimitIssue {
                path: path.into(),
                message,
            })
        };
        let fields = [
            ("minDistance", self.min_distance, MIN_DISTANCE, MAX_COORDINATE),
            ("maxDistance", self.max_distance, MIN_DISTANCE, MAX_COORDINATE),
            ("minPolar", self.min_polar, 0.0, 180.0),
            ("maxPolar", self.max_polar, 0.0, 180.0),
            ("minAzimuth", self.min_azimuth, -180.0, 180.0),
            ("maxAzimuth", self.max_azimuth, -180.0, 180.0),
        ];
        for (name, value, min, max) in fields {
            if let Some(v) = value.filter(|v| !(min..=max).contains(v)) {
                issue(
                    name,
                    format!(
                        "must be a number from {} to {} (got {}).",
                        show(min),
                        show(max),
                        show(v)
                    ),
                );
            }
        }
        if let (Some(min), Some(max)) = (self.min_distance, self.max_distance) {
            if min > max {
                issue(
                    "maxDistance",
                    format!("must not be less than minDistance ({} < {}).", show(max), show(min)),
                );
            }
        }
        if let (Some(min), Some(max)) = (self.min_polar, self.max_polar) {
            if min > max {
                issue(
                    "maxPolar",
                    format!("must not be less than minPolar ({} < {}).", show(max), show(min)),
                );
            }
        }
        // An azimuth range with min > max is allowed: it runs the other way, through ±180.
        if self.min_azimuth.is_some() != self.max_azimuth.is_some() {
            issue("maxAzimuth", "minAzimuth and maxAzimuth must be set together.".into());
        }
        issues
    }

    /// The limits to clamp with: authored values where they are valid, defaults from the fitted distance elsewhere.
    pub fn resolve(&self, bounds: &Bounds, fitted_distance: f64) -> ResolvedLimits {
        let valid = |name: &str| !self.issues().iter().any(|i| i.path == name);
        let distances_valid = valid("minDistance") && valid("maxDistance");
        let polar_valid = valid("minPolar") && valid("maxPolar");
        let authored_min = self.min_distance.filter(|_| distances_valid);
        let authored_max = self.max_distance.filter(|_| distances_valid);
        let mut min_distance = authored_min.unwrap_or(0.5 * bounds.radius());
        // A default never ends up on the wrong side of an authored value.
        let max_distance = authored_max.unwrap_or_else(|| (4.0 * fitted_distance).max(4.0 * min_distance));
        if authored_min.is_none() && min_distance >= max_distance {
            min_distance = 0.9 * fitted_distance.min(max_distance);
        }
        let azimuth = match (self.min_azimuth, self.max_azimuth) {
            (Some(min), Some(max)) if valid("minAzimuth") && valid("maxAzimuth") => Some([min, max]),
            _ => None,
        };
        ResolvedLimits {
            min_distance,
            max_distance,
            min_polar: self.min_polar.filter(|_| polar_valid).unwrap_or(0.0).max(POLE_MARGIN),
            max_polar: self
                .max_polar
                .filter(|_| polar_valid)
                .unwrap_or(180.0)
                .min(180.0 - POLE_MARGIN),
            azimuth,
            pan: self.pan.unwrap_or(true),
            zoom: self.zoom.unwrap_or(true),
        }
    }
}

/// Limits with every value decided.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedLimits {
    pub min_distance: f64,
    pub max_distance: f64,
    pub min_polar: f64,
    pub max_polar: f64,
    /// `[min, max]`, or `None` to turn all the way round. With min > max the range runs through ±180.
    pub azimuth: Option<[f64; 2]>,
    pub pan: bool,
    pub zoom: bool,
}

impl ResolvedLimits {
    fn check(&self) -> Result<(), String> {
        let positive = |v: f64| (MIN_DISTANCE..=MAX_DISTANCE).contains(&v);
        if !(positive(self.min_distance) && positive(self.max_distance) && self.min_distance <= self.max_distance) {
            return Err("limits need 0 < minDistance <= maxDistance.".into());
        }
        if !(self.min_polar >= 0.0 && self.min_polar <= self.max_polar && self.max_polar <= 180.0) {
            return Err("limits need 0 <= minPolar <= maxPolar <= 180.".into());
        }
        if let Some([min, max]) = self.azimuth {
            check_finite("limits.azimuth", min)?;
            check_finite("limits.azimuth", max)?;
        }
        Ok(())
    }

    pub fn clamp_polar(&self, polar: f64) -> f64 {
        clamp(
            polar,
            self.min_polar.max(POLE_MARGIN),
            self.max_polar.min(180.0 - POLE_MARGIN),
        )
    }

    /// The azimuth in (-180, 180], and inside the range if there is one: an angle outside it goes to whichever end
    /// is nearer round the circle.
    pub fn clamp_azimuth(&self, azimuth: f64) -> f64 {
        let azimuth = wrap_degrees(azimuth);
        let Some([min, max]) = self.azimuth else { return azimuth };
        let span = (max - min).rem_euclid(360.0);
        let offset = (azimuth - min).rem_euclid(360.0);
        if offset <= span {
            return azimuth;
        }
        let past_max = offset - span;
        let before_min = 360.0 - offset;
        wrap_degrees(if past_max <= before_min { max } else { min })
    }

    /// The signed change from `from` to `to`: the shortest way round with no range, or the way that stays inside it.
    pub fn azimuth_delta(&self, from: f64, to: f64) -> f64 {
        match self.azimuth {
            None => wrap_degrees(to - from),
            Some([min, _]) => (to - min).rem_euclid(360.0) - (from - min).rem_euclid(360.0),
        }
    }

    pub fn clamp_distance(&self, distance: f64) -> f64 {
        clamp(distance, self.min_distance, self.max_distance)
    }
}

/// The authored `camera` of a scene.
#[derive(Debug, Clone, Copy)]
pub struct CameraSettings {
    pub projection: Projection,
    pub fov: Option<f64>,
    pub position: Option<Vec3>,
    pub target: Option<Vec3>,
}

#[derive(Debug, Clone, Copy)]
pub struct Viewport {
    pub w: f64,
    pub h: f64,
}

impl Viewport {
    pub fn check(&self) -> Result<(), String> {
        if [self.w, self.h]
            .iter()
            .all(|v| v.is_finite() && *v >= 1.0 && *v <= MAX_COORDINATE)
        {
            Ok(())
        } else {
            Err(format!(
                "viewport needs a w and h of at least 1 (got {} × {}).",
                show(self.w),
                show(self.h)
            ))
        }
    }

    pub fn aspect(&self) -> f64 {
        self.w / self.h
    }
}

/// How fast the camera is still moving: degrees, log-zoom and world units per second.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Velocity {
    pub azimuth: f64,
    pub polar: f64,
    pub zoom: f64,
    pub pan: Vec3,
}

impl Velocity {
    pub fn is_still(&self) -> bool {
        const STILL: f64 = 1e-3;
        self.azimuth.abs() < STILL
            && self.polar.abs() < STILL
            && self.zoom.abs() < 1e-5
            && self.pan.iter().all(|v| v.abs() < 1e-6)
    }
}

/// Everything about the camera between frames. The TypeScript side keeps it and passes it back on every call.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CameraState {
    pub projection: Projection,
    pub target: Vec3,
    /// Distance from the target. Fixed for an orthographic camera, which zooms instead.
    pub radius: f64,
    /// 1 for a perspective camera.
    pub zoom: f64,
    pub azimuth: f64,
    pub polar: f64,
    /// Vertical field of view in degrees.
    pub fov: f64,
    /// The orthographic view's height in world units at zoom 1.
    pub height: f64,
    pub velocity: Velocity,
    pub limits: ResolvedLimits,
    pub bounds: Bounds,
}

/// Where a camera should end up: what navigation hotspots and `setView` actions store, and what framing returns.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct View {
    pub azimuth: f64,
    pub polar: f64,
    pub distance: f64,
    pub target: Vec3,
}

impl View {
    pub fn check(&self) -> Result<(), String> {
        check_finite("view.azimuth", self.azimuth)?;
        check_finite("view.polar", self.polar)?;
        if !(self.distance.is_finite() && self.distance > 0.0 && self.distance <= MAX_DISTANCE) {
            return Err(format!("view.distance must be positive (got {}).", show(self.distance)));
        }
        check_vec3("view.target", self.target).map(|_| ())
    }
}

/// What three needs to place its camera this frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Camera {
    pub projection: Projection,
    pub position: Vec3,
    pub target: Vec3,
    pub up: Vec3,
    pub fov: f64,
    pub near: f64,
    pub far: f64,
    pub zoom: f64,
    /// The orthographic view's height at zoom 1: three's top is `height / 2`, left is `-height / 2 · aspect`.
    pub height: f64,
}

impl CameraState {
    pub fn check(&self) -> Result<(), String> {
        check_vec3("state.target", self.target)?;
        // Each within a range whose products and quotients stay finite.
        for (name, value) in [
            ("state.radius", self.radius),
            ("state.zoom", self.zoom),
            ("state.height", self.height),
        ] {
            if !(MIN_DISTANCE..=MAX_DISTANCE).contains(&value) {
                return Err(format!(
                    "{name} must be from {} to {} (got {}).",
                    show(MIN_DISTANCE),
                    show(MAX_DISTANCE),
                    show(value)
                ));
            }
        }
        if !(1.0..=179.0).contains(&self.fov) {
            return Err(format!("state.fov must be from 1 to 179 (got {}).", show(self.fov)));
        }
        check_finite("state.azimuth", self.azimuth)?;
        check_finite("state.polar", self.polar)?;
        let v = self.velocity;
        if [v.azimuth, v.polar, v.zoom, v.pan[0], v.pan[1], v.pan[2]]
            .iter()
            .any(|x| x.abs() > MAX_DISTANCE)
        {
            return Err("state.velocity is out of range.".into());
        }
        for value in [v.azimuth, v.polar, v.zoom, v.pan[0], v.pan[1], v.pan[2]] {
            check_finite("state.velocity", value)?;
        }
        self.limits.check()?;
        self.bounds.check()
    }

    /// The distance the camera behaves as if it were at: the radius, or for an orthographic camera the radius its
    /// zoom looks like.
    pub fn distance(&self) -> f64 {
        match self.projection {
            Projection::Perspective => self.radius,
            Projection::Orthographic => self.radius / self.zoom,
        }
    }

    pub fn set_distance(&mut self, distance: f64) {
        let distance = self.limits.clamp_distance(distance);
        match self.projection {
            Projection::Perspective => self.radius = distance,
            Projection::Orthographic => self.zoom = self.radius / distance,
        }
    }

    pub fn eye(&self) -> Vec3 {
        add(
            self.target,
            scale(spherical_direction(self.azimuth, self.polar), self.radius),
        )
    }

    /// The height of the view at the target in world units, which pans are measured in.
    pub fn view_height(&self) -> f64 {
        match self.projection {
            Projection::Perspective => 2.0 * self.radius * (self.fov.to_radians() / 2.0).tan(),
            Projection::Orthographic => self.height / self.zoom,
        }
    }

    /// Brings every value inside the limits, and the target inside the bounds grown by half.
    pub fn clamp(&mut self) {
        self.polar = self.limits.clamp_polar(self.polar);
        self.azimuth = self.limits.clamp_azimuth(self.azimuth);
        self.set_distance(self.distance());
        self.target = self.bounds.grown(1.5).clamp(self.target);
    }

    pub fn camera(&self) -> Camera {
        let eye = self.eye();
        // Near and far hug the model, so the depth buffer keeps its precision for the occlusion check.
        let reach = 2.0 * self.bounds.radius();
        let to_model = length(sub(eye, self.bounds.center()));
        let far = to_model + reach;
        let near = (to_model - reach).max(far * 1e-3);
        Camera {
            projection: self.projection,
            position: eye,
            target: self.target,
            up: [0.0, 1.0, 0.0],
            fov: self.fov,
            near,
            far,
            zoom: self.zoom,
            height: self.height,
        }
    }
}

/// The distance at which a sphere of `radius` fills the narrower side of a perspective view.
fn fit_distance(radius: f64, fov: f64, aspect: f64) -> f64 {
    let half_v = fov.to_radians() / 2.0;
    let half_h = (half_v.tan() * aspect).atan();
    radius / half_v.min(half_h).sin()
}

/// The first state of a scene's camera: the authored one, or one fitted to the bounds when it has no position.
pub fn init(
    settings: Option<&CameraSettings>,
    limits: &Limits,
    bounds: Bounds,
    viewport: Viewport,
) -> Result<CameraState, String> {
    bounds.check()?;
    viewport.check()?;
    let projection = settings.map_or(Projection::Perspective, |s| s.projection);
    let fov = settings.and_then(|s| s.fov).unwrap_or(DEFAULT_FOV);
    if !(1.0..=179.0).contains(&fov) {
        return Err(format!("camera.fov must be from 1 to 179 (got {}).", show(fov)));
    }
    let target = match settings.and_then(|s| s.target) {
        Some(target) => check_vec3("camera.target", target)?,
        None => bounds.center(),
    };
    // A very narrow viewport would otherwise put the camera beyond any distance a state may hold.
    let fitted = fit_distance(bounds.radius(), fov, viewport.aspect()).min(MAX_DISTANCE / 4.0);
    let authored = match settings.and_then(|s| s.position) {
        Some(position) => spherical_angles(sub(check_vec3("camera.position", position)?, target))
            .map(|(azimuth, polar)| (azimuth, polar, length(sub(position, target)))),
        None => None,
    };
    let (azimuth, polar, distance) = authored.unwrap_or((FIT_AZIMUTH, FIT_POLAR, fitted));
    // An orthographic view as tall as a perspective one at that distance, so switching type keeps the framing.
    let height = 2.0 * distance * (fov.to_radians() / 2.0).tan();
    let mut state = CameraState {
        projection,
        target,
        radius: distance,
        zoom: 1.0,
        azimuth,
        polar,
        fov,
        height,
        velocity: Velocity::default(),
        limits: limits.resolve(&bounds, fitted),
        bounds,
    };
    if projection == Projection::Orthographic {
        // The camera stays outside the model; the zoom does the framing.
        state.radius = distance.max(fitted);
        state.zoom = state.radius / distance;
        state.height = height * state.zoom;
    }
    state.clamp();
    Ok(state)
}

// Reading and writing JSON. The field names are the TypeScript side's (camelCase).

impl Projection {
    fn read(r: &Reader, key: &str) -> Result<Self, String> {
        match r.str(key)? {
            "perspective" => Ok(Projection::Perspective),
            "orthographic" => Ok(Projection::Orthographic),
            other => Err(format!(
                "{} must be perspective or orthographic (got {other:?}).",
                r.name(key)
            )),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Projection::Perspective => "perspective",
            Projection::Orthographic => "orthographic",
        }
    }
}

impl Bounds {
    pub fn read(r: &Reader) -> Result<Self, String> {
        Ok(Bounds {
            min: r.vec3("min")?,
            max: r.vec3("max")?,
        })
    }
}

impl ToJson for Bounds {
    fn write(&self, out: &mut String) {
        object(out).field("min", &self.min).field("max", &self.max).end();
    }
}

impl Limits {
    /// The authored limits, which may have only these fields.
    pub fn read(r: &Reader) -> Result<Self, String> {
        r.only(&[
            "minDistance",
            "maxDistance",
            "minPolar",
            "maxPolar",
            "minAzimuth",
            "maxAzimuth",
            "pan",
            "zoom",
        ])?;
        Ok(Limits {
            min_distance: r.opt_f64("minDistance")?,
            max_distance: r.opt_f64("maxDistance")?,
            min_polar: r.opt_f64("minPolar")?,
            max_polar: r.opt_f64("maxPolar")?,
            min_azimuth: r.opt_f64("minAzimuth")?,
            max_azimuth: r.opt_f64("maxAzimuth")?,
            pan: r.opt_bool("pan")?,
            zoom: r.opt_bool("zoom")?,
        })
    }
}

impl ToJson for LimitIssue {
    fn write(&self, out: &mut String) {
        object(out)
            .field("path", &self.path)
            .field("message", &self.message)
            .end();
    }
}

impl ResolvedLimits {
    fn read(r: &Reader) -> Result<Self, String> {
        let azimuth = match r.get("azimuth") {
            None => None,
            Some(value) => Some(numbers::<2>(value, &r.name("azimuth"))?),
        };
        Ok(ResolvedLimits {
            min_distance: r.f64("minDistance")?,
            max_distance: r.f64("maxDistance")?,
            min_polar: r.f64("minPolar")?,
            max_polar: r.f64("maxPolar")?,
            azimuth,
            pan: r.bool_or("pan", true)?,
            zoom: r.bool_or("zoom", true)?,
        })
    }
}

impl ToJson for ResolvedLimits {
    fn write(&self, out: &mut String) {
        object(out)
            .field("minDistance", &self.min_distance)
            .field("maxDistance", &self.max_distance)
            .field("minPolar", &self.min_polar)
            .field("maxPolar", &self.max_polar)
            .field("azimuth", &self.azimuth)
            .field("pan", &self.pan)
            .field("zoom", &self.zoom)
            .end();
    }
}

impl CameraSettings {
    /// The scene's `camera`. Its `up` is not read: the orbit always keeps +Y up.
    pub fn read(r: &Reader) -> Result<Self, String> {
        Ok(CameraSettings {
            projection: Projection::read(r, "type")?,
            fov: r.opt_f64("fov")?,
            position: r.opt_vec3("position")?,
            target: r.opt_vec3("target")?,
        })
    }
}

impl Viewport {
    pub fn read(r: &Reader) -> Result<Self, String> {
        Ok(Viewport {
            w: r.f64("w")?,
            h: r.f64("h")?,
        })
    }
}

impl Velocity {
    fn read(r: &Reader) -> Result<Self, String> {
        Ok(Velocity {
            azimuth: r.f64("azimuth")?,
            polar: r.f64("polar")?,
            zoom: r.f64("zoom")?,
            pan: r.vec3("pan")?,
        })
    }
}

impl ToJson for Velocity {
    fn write(&self, out: &mut String) {
        object(out)
            .field("azimuth", &self.azimuth)
            .field("polar", &self.polar)
            .field("zoom", &self.zoom)
            .field("pan", &self.pan)
            .end();
    }
}

impl CameraState {
    pub fn read(r: &Reader) -> Result<Self, String> {
        Ok(CameraState {
            projection: Projection::read(r, "projection")?,
            target: r.vec3("target")?,
            radius: r.f64("radius")?,
            zoom: r.f64("zoom")?,
            azimuth: r.f64("azimuth")?,
            polar: r.f64("polar")?,
            fov: r.f64("fov")?,
            height: r.f64("height")?,
            velocity: r
                .opt_child("velocity")?
                .map(|v| Velocity::read(&v))
                .transpose()?
                .unwrap_or_default(),
            limits: ResolvedLimits::read(&r.child("limits")?)?,
            bounds: Bounds::read(&r.child("bounds")?)?,
        })
    }
}

impl ToJson for CameraState {
    fn write(&self, out: &mut String) {
        object(out)
            .field("projection", &self.projection.name())
            .field("target", &self.target)
            .field("radius", &self.radius)
            .field("zoom", &self.zoom)
            .field("azimuth", &self.azimuth)
            .field("polar", &self.polar)
            .field("fov", &self.fov)
            .field("height", &self.height)
            .field("velocity", &self.velocity)
            .field("limits", &self.limits)
            .field("bounds", &self.bounds)
            .end();
    }
}

impl View {
    pub fn read(r: &Reader) -> Result<Self, String> {
        Ok(View {
            azimuth: r.f64("azimuth")?,
            polar: r.f64("polar")?,
            distance: r.f64("distance")?,
            target: r.vec3("target")?,
        })
    }
}

impl ToJson for View {
    fn write(&self, out: &mut String) {
        object(out)
            .field("azimuth", &self.azimuth)
            .field("polar", &self.polar)
            .field("distance", &self.distance)
            .field("target", &self.target)
            .end();
    }
}

impl ToJson for Camera {
    fn write(&self, out: &mut String) {
        object(out)
            .field("projection", &self.projection.name())
            .field("position", &self.position)
            .field("target", &self.target)
            .field("up", &self.up)
            .field("fov", &self.fov)
            .field("near", &self.near)
            .field("far", &self.far)
            .field("zoom", &self.zoom)
            .field("height", &self.height)
            .end();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const CUBE: Bounds = Bounds {
        min: [-1.0, -1.0, -1.0],
        max: [1.0, 1.0, 1.0],
    };
    const SQUARE: Viewport = Viewport { w: 400.0, h: 400.0 };

    fn limits(json: &str) -> Limits {
        Limits::read(&Reader::new(&crate::parse::parse(json.as_bytes()).unwrap(), "limits").unwrap()).unwrap()
    }

    #[test]
    fn fits_the_bounds_when_no_position_is_authored() {
        let state = init(None, &Limits::default(), CUBE, SQUARE).unwrap();
        let expected = 3f64.sqrt() / (22.5f64.to_radians()).sin();
        assert!((state.radius - expected).abs() < 1e-9);
        assert_eq!((state.azimuth, state.polar, state.target), (0.0, 75.0, [0.0, 0.0, 0.0]));
        // A wide view fits by its height, a tall one by its width: the tall one is further away.
        let tall = init(None, &Limits::default(), CUBE, Viewport { w: 200.0, h: 400.0 }).unwrap();
        assert!(tall.radius > state.radius);
    }

    #[test]
    fn reads_an_authored_position_as_spherical_coordinates() {
        let settings = CameraSettings {
            projection: Projection::Perspective,
            fov: Some(50.0),
            position: Some([5.0, 0.0, 0.0]),
            target: Some([0.0, 0.0, 0.0]),
        };
        let state = init(Some(&settings), &Limits::default(), CUBE, SQUARE).unwrap();
        assert!((state.azimuth - 90.0).abs() < 1e-9);
        assert!((state.polar - 90.0).abs() < 1e-9);
        assert!((state.radius - 5.0).abs() < 1e-9);
        let eye = state.eye();
        assert!((eye[0] - 5.0).abs() < 1e-9 && eye[1].abs() < 1e-9 && eye[2].abs() < 1e-9);
    }

    #[test]
    fn default_limits_keep_min_below_max() {
        let flat = Bounds {
            min: [0.0; 3],
            max: [0.0; 3],
        };
        let state = init(None, &Limits::default(), flat, SQUARE).unwrap();
        assert!(state.limits.min_distance < state.limits.max_distance);
        let tiny_max = limits(r#"{"maxDistance": 0.1}"#).resolve(&CUBE, 4.0);
        assert!(tiny_max.min_distance < tiny_max.max_distance);
    }

    #[test]
    fn clamps_polar_distance_and_target() {
        let mut state = init(
            None,
            &limits(r#"{"minPolar": 30, "maxPolar": 90, "minDistance": 2, "maxDistance": 6}"#),
            CUBE,
            SQUARE,
        )
        .unwrap();
        state.polar = 120.0;
        state.radius = 100.0;
        state.target = [9.0, -9.0, 0.5];
        state.clamp();
        assert_eq!((state.polar, state.radius), (90.0, 6.0));
        assert_eq!(state.target, [1.5, -1.5, 0.5]);
        state.polar = 0.0;
        state.radius = 0.0001;
        state.clamp();
        assert_eq!((state.polar, state.radius), (30.0, 2.0));
        // Unlimited, the polar angle still stays off the poles.
        assert_eq!(
            ResolvedLimits {
                min_polar: 0.0,
                ..state.limits
            }
            .clamp_polar(0.0),
            POLE_MARGIN
        );
    }

    #[test]
    fn azimuth_wraps_and_clamps_the_shortest_way() {
        let free = init(None, &Limits::default(), CUBE, SQUARE).unwrap().limits;
        assert_eq!(free.clamp_azimuth(270.0), -90.0);
        assert_eq!(free.azimuth_delta(170.0, -170.0), 20.0);
        let range = limits(r#"{"minAzimuth": -45, "maxAzimuth": 45}"#).resolve(&CUBE, 4.0);
        assert_eq!(range.clamp_azimuth(30.0), 30.0);
        assert_eq!(range.clamp_azimuth(60.0), 45.0);
        assert_eq!(range.clamp_azimuth(-100.0), -45.0);
        // 180 is 135 past max and 135 before min: a tie goes to max.
        assert_eq!(range.clamp_azimuth(180.0), 45.0);
        assert_eq!(range.clamp_azimuth(-170.0), -45.0);
        // A range through ±180.
        let back = limits(r#"{"minAzimuth": 150, "maxAzimuth": -150}"#).resolve(&CUBE, 4.0);
        assert_eq!(back.clamp_azimuth(175.0), 175.0);
        assert_eq!(back.clamp_azimuth(-160.0), -160.0);
        assert_eq!(back.clamp_azimuth(100.0), 150.0);
        assert_eq!(back.clamp_azimuth(-100.0), -150.0);
        assert_eq!(back.azimuth_delta(170.0, -170.0), 20.0);
        assert_eq!(range.azimuth_delta(-40.0, 40.0), 80.0);
    }

    #[test]
    fn orthographic_zoom_follows_the_distance_limits() {
        let settings = CameraSettings {
            projection: Projection::Orthographic,
            fov: None,
            position: None,
            target: None,
        };
        let mut state = init(
            Some(&settings),
            &limits(r#"{"minDistance": 2, "maxDistance": 8}"#),
            CUBE,
            SQUARE,
        )
        .unwrap();
        let radius = state.radius;
        state.set_distance(1.0);
        assert_eq!(state.radius, radius);
        assert!((state.zoom - radius / 2.0).abs() < 1e-12);
        assert!((state.distance() - 2.0).abs() < 1e-12);
    }

    #[test]
    fn reports_limit_issues() {
        let issues =
            limits(r#"{"minDistance": 5, "maxDistance": 1, "minPolar": 100, "maxPolar": 200, "minAzimuth": 10}"#)
                .issues();
        let paths: Vec<&str> = issues.iter().map(|i| i.path.as_str()).collect();
        assert_eq!(paths, ["maxPolar", "maxDistance", "maxAzimuth"]);
        assert!(limits(r#"{"minAzimuth": 150, "maxAzimuth": -150}"#).issues().is_empty());
        assert!(limits(r#"{"minDistance": 0}"#)
            .issues()
            .iter()
            .any(|i| i.path == "minDistance"));
    }

    #[test]
    fn near_and_far_follow_the_distance() {
        let mut state = init(None, &Limits::default(), CUBE, SQUARE).unwrap();
        let close = state.camera();
        state.set_distance(state.limits.max_distance);
        let away = state.camera();
        assert!(away.near > close.near && away.far > close.far);
        assert!(close.near > 0.0 && close.near < close.far);
    }
}
