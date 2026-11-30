//! One frame of the orbit camera: input, held keys and auto-rotation move it, damping slows it,
//! a goal pulls it, and the limits hold it.
//!
//! Damping is exact rather than stepped: input of `d` adds `d·k` to the velocity, and each frame
//! moves by `v·(1 − e^(−k·dt))/k` and keeps `v·e^(−k·dt)`. Summed over any number of frames that
//! is exactly `d`, so the camera travels the same at 30, 60 or 144 Hz.

use crate::hotspots::ProjectedHotspot;

use crate::camera::{Camera, CameraState, Velocity, View};
use crate::check_finite;
use crate::json::{object, show, Reader};
use crate::keys::Action;
use crate::math::{add, clamp, cross, lerp, normalize, scale, spherical_direction, sub, wrap_degrees, Vec3};

/// A frame after the tab was hidden can have a dt of minutes; it moves the camera as if 0.1 s had passed.
pub const MAX_DT: f64 = 0.1;
/// Held-key rates: degrees, view heights and log-zoom per second.
pub const ORBIT_RATE: f64 = 90.0;
pub const PAN_RATE: f64 = 0.5;
pub const ZOOM_RATE: f64 = std::f64::consts::LN_2;
/// How quickly a goal is reached when there is no damping to borrow the rate from.
const GOAL_RATE: f64 = 6.0;

/// What the pointer and wheel did since the last frame, as displacements.
#[derive(Debug, Clone, Copy, Default)]
pub struct Input {
    /// Degrees of azimuth and polar angle.
    pub orbit: [f64; 2],
    /// Log-zoom: positive moves in, `ln 2` halves the distance.
    pub zoom: f64,
    /// View heights, right and up.
    pub pan: [f64; 2],
}

#[derive(Debug, Clone, Copy)]
pub struct StepOptions {
    /// 0 to 1: how long the camera keeps gliding (0 stops at once).
    pub damping: f64,
    pub reduced_motion: bool,
    pub auto_rotate: bool,
    /// Degrees per second.
    pub auto_rotate_speed: f64,
}

impl Default for StepOptions {
    fn default() -> Self {
        StepOptions {
            damping: 0.5,
            reduced_motion: false,
            auto_rotate: false,
            auto_rotate_speed: 0.0,
        }
    }
}

impl Input {
    pub fn read(r: &Reader) -> Result<Self, String> {
        let pair = |key: &str| {
            Ok::<_, String>(if r.get(key).is_some() {
                r.numbers::<2>(key)?
            } else {
                [0.0; 2]
            })
        };
        Ok(Input {
            orbit: pair("orbit")?,
            zoom: r.opt_f64("zoom")?.unwrap_or(0.0),
            pan: pair("pan")?,
        })
    }
}

impl StepOptions {
    pub fn read(r: &Reader) -> Result<Self, String> {
        let default = StepOptions::default();
        Ok(StepOptions {
            damping: r.opt_f64("damping")?.unwrap_or(default.damping),
            reduced_motion: r.bool_or("reducedMotion", default.reduced_motion)?,
            auto_rotate: r.bool_or("autoRotate", default.auto_rotate)?,
            auto_rotate_speed: r.opt_f64("autoRotateSpeed")?.unwrap_or(default.auto_rotate_speed),
        })
    }

    fn check(&self) -> Result<(), String> {
        if !(0.0..=1.0).contains(&self.damping) {
            return Err(format!(
                "options.damping must be from 0 to 1 (got {}).",
                show(self.damping)
            ));
        }
        if !(0.0..=90.0).contains(&self.auto_rotate_speed.abs()) {
            return Err(format!(
                "options.autoRotateSpeed must be within ±90 (got {}).",
                show(self.auto_rotate_speed)
            ));
        }
        Ok(())
    }

    /// The damping rate per second, or `None` to apply input at once. Damping too small to see counts as none, so the
    /// rate never overflows (3 / 5e-324 is infinite).
    fn rate(&self) -> Option<f64> {
        (!self.reduced_motion && self.damping >= MIN_DAMPING).then(|| 3.0 / self.damping)
    }
}

/// Below this, damping settles within a frame anyway.
const MIN_DAMPING: f64 = 1e-3;
/// The most one frame's input may ask for, so that no product of it overflows: ten turns, a factor of e^50 in zoom,
/// and a hundred view heights of pan. Anything beyond is clamped.
const MAX_ORBIT: f64 = 3600.0;
const MAX_ZOOM: f64 = 50.0;
const MAX_PAN: f64 = 100.0;

impl Input {
    fn clamped(&self) -> Input {
        let limit = |v: f64, max: f64| clamp(v, -max, max);
        Input {
            orbit: self.orbit.map(|v| limit(v, MAX_ORBIT)),
            zoom: limit(self.zoom, MAX_ZOOM),
            pan: self.pan.map(|v| limit(v, MAX_PAN)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StepResult {
    pub state: CameraState,
    pub camera: Camera,
    /// Nothing is moving and any goal was reached: the caller can stop drawing frames.
    pub settled: bool,
    /// The goal passed in was reached this frame, so the caller can drop it.
    pub goal_reached: bool,
}

impl StepResult {
    /// Writes the result, with the hotspots where they are this frame.
    pub fn write_with(&self, hotspots: &[ProjectedHotspot], out: &mut String) {
        object(out)
            .field("state", &self.state)
            .field("camera", &self.camera)
            .field("hotspots", &hotspots)
            .field("settled", &self.settled)
            .field("goalReached", &self.goal_reached)
            .end();
    }
}

fn check_input(input: &Input) -> Result<(), String> {
    for value in [input.orbit[0], input.orbit[1], input.zoom, input.pan[0], input.pan[1]] {
        check_finite("input", value)?;
    }
    Ok(())
}

/// The displacement held keys add over `dt`.
fn held_input(held: &[Action], dt: f64) -> Input {
    let mut input = Input::default();
    for action in held {
        match action {
            Action::OrbitLeft => input.orbit[0] -= ORBIT_RATE * dt,
            Action::OrbitRight => input.orbit[0] += ORBIT_RATE * dt,
            Action::OrbitUp => input.orbit[1] -= ORBIT_RATE * dt,
            Action::OrbitDown => input.orbit[1] += ORBIT_RATE * dt,
            Action::PanLeft => input.pan[0] -= PAN_RATE * dt,
            Action::PanRight => input.pan[0] += PAN_RATE * dt,
            Action::PanUp => input.pan[1] += PAN_RATE * dt,
            Action::PanDown => input.pan[1] -= PAN_RATE * dt,
            Action::ZoomIn => input.zoom += ZOOM_RATE * dt,
            Action::ZoomOut => input.zoom -= ZOOM_RATE * dt,
            // One-off actions the caller runs itself.
            Action::Reset | Action::ToggleAutoRotate => {}
        }
    }
    input
}

/// The world-space move a pan of `[right, up]` view heights makes.
fn pan_vector(state: &CameraState, pan: [f64; 2]) -> Vec3 {
    let forward = spherical_direction(state.azimuth, state.polar);
    let right = normalize(cross([0.0, 1.0, 0.0], forward)).unwrap_or([1.0, 0.0, 0.0]);
    let up = cross(forward, right);
    let h = state.view_height();
    add(scale(right, pan[0] * h), scale(up, pan[1] * h))
}

/// Moves the state by a displacement: azimuth and polar in degrees, log-zoom, and a world-space pan.
fn displace(state: &mut CameraState, d: &Velocity) {
    state.azimuth += d.azimuth;
    state.polar += d.polar;
    if state.limits.zoom {
        state.set_distance(state.distance() * (-d.zoom).exp());
    }
    if state.limits.pan {
        state.target = add(state.target, d.pan);
    }
}

/// The displacement as a [`Velocity`]-shaped value, without what the limits switch off.
fn displacement(state: &CameraState, input: &Input) -> Velocity {
    Velocity {
        azimuth: input.orbit[0],
        polar: input.orbit[1],
        zoom: if state.limits.zoom { input.zoom } else { 0.0 },
        pan: if state.limits.pan {
            pan_vector(state, input.pan)
        } else {
            [0.0; 3]
        },
    }
}

fn add_velocity(a: &Velocity, b: &Velocity, factor: f64) -> Velocity {
    Velocity {
        azimuth: a.azimuth + b.azimuth * factor,
        polar: a.polar + b.polar * factor,
        zoom: a.zoom + b.zoom * factor,
        pan: add(a.pan, scale(b.pan, factor)),
    }
}

/// A velocity that pushes against a limit would only keep the camera from settling, so clamping stops it.
fn clamp_and_stop(state: &mut CameraState) {
    let unclamped = *state;
    state.clamp();
    let differs = |a: f64, b: f64| (a - b).abs() > 1e-9 * a.abs().max(b.abs()).max(1.0);
    if differs(state.polar, unclamped.polar) {
        state.velocity.polar = 0.0;
    }
    if differs(state.azimuth, wrap_degrees(unclamped.azimuth)) {
        state.velocity.azimuth = 0.0;
    }
    if differs(state.distance(), unclamped.distance()) {
        state.velocity.zoom = 0.0;
    }
    if (0..3).any(|i| differs(state.target[i], unclamped.target[i])) {
        state.velocity.pan = [0.0; 3];
    }
}

/// Moves the state toward the goal by `alpha` (1 jumps there). True once it is there.
fn approach(state: &mut CameraState, goal: &View, alpha: f64) -> bool {
    let limits = state.limits;
    let goal_polar = limits.clamp_polar(goal.polar);
    let goal_azimuth = limits.clamp_azimuth(goal.azimuth);
    let goal_distance = limits.clamp_distance(goal.distance);
    let goal_target = if limits.pan {
        state.bounds.grown(1.5).clamp(goal.target)
    } else {
        state.target
    };
    let d_azimuth = limits.azimuth_delta(state.azimuth, goal_azimuth);
    let d_polar = goal_polar - state.polar;
    let d_zoom = (goal_distance / state.distance()).ln();
    let d_target = sub(goal_target, state.target);
    let close = d_azimuth.abs() < 0.01
        && d_polar.abs() < 0.01
        && d_zoom.abs() < 1e-4
        && d_target.iter().all(|v| v.abs() < 1e-4 * state.bounds.radius());
    if alpha >= 1.0 || close {
        state.azimuth = goal_azimuth;
        state.polar = goal_polar;
        state.set_distance(goal_distance);
        state.target = goal_target;
        return true;
    }
    state.azimuth += d_azimuth * alpha;
    state.polar += d_polar * alpha;
    state.set_distance(state.distance() * (d_zoom * alpha).exp());
    state.target = lerp(state.target, goal_target, alpha);
    false
}

/// Advances the camera by one frame of `dt` seconds.
pub fn step(
    mut state: CameraState,
    input: &Input,
    held: &[Action],
    dt: f64,
    options: &StepOptions,
    goal: Option<&View>,
) -> Result<StepResult, String> {
    state.check()?;
    check_input(input)?;
    options.check()?;
    if let Some(goal) = goal {
        goal.check()?;
    }
    if !(dt.is_finite() && dt >= 0.0) {
        return Err(format!(
            "dt must be a non-negative number of seconds (got {}).",
            show(dt)
        ));
    }
    let dt = dt.min(MAX_DT);
    let input = &input.clamped();
    let held = held_input(held, dt);
    let moved = add_velocity(&displacement(&state, input), &displacement(&state, &held), 1.0);
    match options.rate() {
        None => {
            state.velocity = Velocity::default();
            displace(&mut state, &moved);
        }
        Some(k) => {
            let decay = (-k * dt).exp();
            let v = add_velocity(&state.velocity, &moved, k);
            displace(&mut state, &add_velocity(&Velocity::default(), &v, (1.0 - decay) / k));
            state.velocity = add_velocity(&Velocity::default(), &v, decay);
        }
    }
    let rotating = options.auto_rotate && !options.reduced_motion && options.auto_rotate_speed != 0.0;
    if rotating {
        state.azimuth += options.auto_rotate_speed * dt;
    }
    let goal_reached = match goal {
        None => false,
        Some(goal) => {
            let rate = options.rate().unwrap_or(GOAL_RATE).max(GOAL_RATE);
            let alpha = if options.reduced_motion {
                1.0
            } else {
                1.0 - (-rate * dt).exp()
            };
            approach(&mut state, goal, alpha)
        }
    };
    clamp_and_stop(&mut state);
    if state.velocity.is_still() {
        state.velocity = Velocity::default();
    }
    let settled = state.velocity == Velocity::default() && !rotating && (goal.is_none() || goal_reached);
    Ok(StepResult {
        camera: state.camera(),
        state,
        settled,
        goal_reached,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::camera::{init, Bounds, Limits, Viewport};

    pub fn cube_state(limits: &str) -> CameraState {
        let bounds = Bounds {
            min: [-1.0; 3],
            max: [1.0; 3],
        };
        let limits =
            Limits::read(&Reader::new(&crate::parse::parse(limits.as_bytes()).unwrap(), "limits").unwrap()).unwrap();
        init(None, &limits, bounds, Viewport { w: 400.0, h: 300.0 }).unwrap()
    }

    fn run(mut state: CameraState, first: Input, hz: f64, seconds: f64, options: &StepOptions) -> CameraState {
        let frames = (hz * seconds).round() as usize;
        for frame in 0..frames {
            let input = if frame == 0 { first } else { Input::default() };
            state = step(state, &input, &[], 1.0 / hz, options, None).unwrap().state;
        }
        state
    }

    #[test]
    fn damped_input_travels_the_same_at_any_frame_rate() {
        let options = StepOptions {
            damping: 0.5,
            ..StepOptions::default()
        };
        let input = Input {
            orbit: [30.0, 10.0],
            zoom: 0.2,
            pan: [0.1, 0.0],
        };
        let start = cube_state("{}");
        let results: Vec<CameraState> = [30.0, 60.0, 144.0]
            .map(|hz| run(start, input, hz, 5.0, &options))
            .into();
        for state in &results {
            assert!((state.azimuth - 30.0).abs() < 1e-3, "{}", state.azimuth);
            assert!((state.polar - 85.0).abs() < 1e-3);
            assert!((state.radius - start.radius * (-0.2f64).exp()).abs() < 1e-6);
        }
        for state in &results[1..] {
            for i in 0..3 {
                // Within what is left when a velocity counts as still.
                assert!((state.target[i] - results[0].target[i]).abs() < 1e-6);
            }
        }
        // Half way through the glide, the frame rate makes no difference either.
        let early: Vec<f64> = [60.0, 144.0]
            .map(|hz| run(start, input, hz, 0.25, &options).azimuth)
            .into();
        assert!((early[0] - early[1]).abs() < 1e-9, "{early:?}");
        assert!(early[0] < 30.0);
    }

    #[test]
    fn held_keys_move_at_a_rate() {
        let options = StepOptions {
            damping: 0.0,
            ..StepOptions::default()
        };
        let mut state = cube_state("{}");
        for _ in 0..60 {
            state = step(
                state,
                &Input::default(),
                &[Action::OrbitRight],
                1.0 / 60.0,
                &options,
                None,
            )
            .unwrap()
            .state;
        }
        assert!((state.azimuth - ORBIT_RATE).abs() < 1e-9);
    }

    #[test]
    fn settles_once_still() {
        let options = StepOptions::default();
        let state = cube_state("{}");
        let first = step(
            state,
            &Input {
                orbit: [10.0, 0.0],
                ..Input::default()
            },
            &[],
            1.0 / 60.0,
            &options,
            None,
        )
        .unwrap();
        assert!(!first.settled);
        assert!(
            run(
                state,
                Input {
                    orbit: [10.0, 0.0],
                    ..Input::default()
                },
                60.0,
                10.0,
                &options
            )
            .velocity
                == Velocity::default()
        );
        let rotating = StepOptions {
            auto_rotate: true,
            auto_rotate_speed: 10.0,
            ..options
        };
        assert!(
            !step(state, &Input::default(), &[], 0.016, &rotating, None)
                .unwrap()
                .settled
        );
        assert!(
            step(state, &Input::default(), &[], 0.016, &options, None)
                .unwrap()
                .settled
        );
    }

    #[test]
    fn reduced_motion_jumps_and_does_not_rotate() {
        let options = StepOptions {
            reduced_motion: true,
            auto_rotate: true,
            auto_rotate_speed: 30.0,
            damping: 1.0,
        };
        let state = cube_state("{}");
        let goal = View {
            azimuth: 120.0,
            polar: 40.0,
            distance: 3.0,
            target: [0.5, 0.0, 0.0],
        };
        let result = step(state, &Input::default(), &[], 0.016, &options, Some(&goal)).unwrap();
        assert!(result.goal_reached && result.settled);
        assert_eq!(
            (result.state.azimuth, result.state.polar, result.state.radius),
            (120.0, 40.0, 3.0)
        );
        assert_eq!(result.state.target, [0.5, 0.0, 0.0]);
        let moved = step(
            state,
            &Input {
                orbit: [5.0, 0.0],
                ..Input::default()
            },
            &[],
            0.016,
            &options,
            None,
        )
        .unwrap();
        assert_eq!(moved.state.azimuth, 5.0);
        assert_eq!(moved.state.velocity, Velocity::default());
    }

    #[test]
    fn eases_toward_a_goal_the_short_way() {
        let options = StepOptions::default();
        let mut state = cube_state("{}");
        state.azimuth = 170.0;
        let goal = View {
            azimuth: -170.0,
            polar: 75.0,
            distance: state.radius,
            target: [0.0; 3],
        };
        let first = step(state, &Input::default(), &[], 1.0 / 60.0, &options, Some(&goal)).unwrap();
        assert!(first.state.azimuth > 170.0 && !first.goal_reached && !first.settled);
        let mut current = first;
        for _ in 0..600 {
            if current.goal_reached {
                break;
            }
            current = step(current.state, &Input::default(), &[], 1.0 / 60.0, &options, Some(&goal)).unwrap();
        }
        assert!(current.goal_reached && current.settled);
        assert_eq!(current.state.azimuth, -170.0);
    }

    #[test]
    fn limits_hold_and_switch_off_pan_and_zoom() {
        let options = StepOptions {
            damping: 0.0,
            ..StepOptions::default()
        };
        let state = cube_state(r#"{"minPolar": 45, "maxPolar": 100, "pan": false, "zoom": false}"#);
        let input = Input {
            orbit: [0.0, 500.0],
            zoom: 3.0,
            pan: [5.0, 5.0],
        };
        let result = step(state, &input, &[], 0.016, &options, None).unwrap().state;
        assert_eq!(result.polar, 100.0);
        assert_eq!((result.radius, result.target), (state.radius, state.target));
        let free = cube_state("{}");
        let panned = step(
            free,
            &Input {
                pan: [10.0, 0.0],
                ..Input::default()
            },
            &[],
            0.016,
            &options,
            None,
        )
        .unwrap();
        assert_eq!(panned.state.target[0], 1.5, "pan stops at the bounds grown by half");
    }

    #[test]
    fn tiny_damping_and_huge_input_stay_finite() {
        let state = cube_state("{}");
        let tiny = StepOptions {
            damping: 5e-324,
            ..StepOptions::default()
        };
        let moved = step(
            state,
            &Input {
                orbit: [10.0, 0.0],
                ..Input::default()
            },
            &[],
            0.016,
            &tiny,
            None,
        )
        .unwrap();
        assert_eq!(
            moved.state.azimuth, 10.0,
            "damping too small to see applies input at once"
        );
        assert_eq!(moved.state.velocity, Velocity::default());
        let huge = Input {
            orbit: [1e308, -1e308],
            zoom: 1e308,
            pan: [-1e308, 1e308],
        };
        let result = step(state, &huge, &[], 0.016, &StepOptions::default(), None).unwrap();
        let v = result.state.velocity;
        assert!([v.azimuth, v.polar, v.zoom, v.pan[0], v.pan[1], v.pan[2]]
            .iter()
            .all(|x| x.is_finite()));
        assert!(result.camera.position.iter().all(|x| x.is_finite()));
        let mut bad = state;
        bad.fov = 5e-324;
        assert!(step(bad, &Input::default(), &[], 0.016, &StepOptions::default(), None).is_err());
    }

    #[test]
    fn a_long_frame_moves_like_a_short_one() {
        let options = StepOptions {
            damping: 0.0,
            auto_rotate: true,
            auto_rotate_speed: 10.0,
            ..StepOptions::default()
        };
        let state = cube_state("{}");
        let result = step(state, &Input::default(), &[], 300.0, &options, None).unwrap();
        assert!((result.state.azimuth - 1.0).abs() < 1e-9);
    }
}
