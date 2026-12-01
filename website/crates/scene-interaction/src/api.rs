//! The JSON interface the Wasm module exposes, in the same form as the layout solver's: one
//! request in, one response out.
//!
//! Requests are `{"op": "...", ...}`. Every response is `{"ok": true, "value": ...}` or
//! `{"ok": false, "error": "..."}`, so the host never has to catch anything.

use crate::camera::{init, Bounds, CameraSettings, CameraState, Limits, View, Viewport};
use crate::hotspots::{frame_hotspot, project, reading_order, HotspotIn};
use crate::json::{object, to_string, Raw, Reader};
use crate::keys::{resolve_key, Action, KeyPress};
use crate::parse::{parse, Json};
use crate::step::{step, Input, StepOptions};

/// Version of this JSON interface. Bump it when a request or response changes shape.
pub const PROTOCOL_VERSION: u32 = 1;

pub fn invoke(input: &[u8]) -> String {
    let mut out = String::new();
    match handle(input) {
        Ok(value) => object(&mut out).field("ok", &true).field("value", &Raw(value)).end(),
        Err(error) => object(&mut out).field("ok", &false).field("error", &error).end(),
    }
    out
}

fn hotspots(list: &[Json]) -> Result<Vec<HotspotIn>, String> {
    let hotspots: Vec<HotspotIn> = list
        .iter()
        .enumerate()
        // The index goes into the path only for an error: formatting it for every hotspot of every frame shows.
        .map(|(i, h)| HotspotIn::read(h, "hotspot").map_err(|e| format!("hotspots[{i}]: {e}")))
        .collect::<Result<_, _>>()?;
    hotspots.iter().try_for_each(HotspotIn::check)?;
    Ok(hotspots)
}

fn state(r: &Reader) -> Result<CameraState, String> {
    let state = CameraState::read(&r.child("state")?)?;
    state.check()?;
    Ok(state)
}

fn viewport(r: &Reader) -> Result<Viewport, String> {
    let viewport = Viewport::read(&r.child("viewport")?)?;
    viewport.check()?;
    Ok(viewport)
}

/// The JSON of the answer to a request.
fn handle(input: &[u8]) -> Result<String, String> {
    let request = parse(input)?;
    let r = Reader::new(&request, "")?;
    match r.str("op")? {
        "version" => {
            let mut out = String::new();
            object(&mut out)
                .field("protocol", &PROTOCOL_VERSION)
                .field("crate", &env!("CARGO_PKG_VERSION"))
                .end();
            Ok(out)
        }
        "sceneInit" => {
            let camera = r.opt_child("camera")?.map(|c| CameraSettings::read(&c)).transpose()?;
            let limits = r
                .opt_child("limits")?
                .map(|l| Limits::read(&l))
                .transpose()?
                .unwrap_or_default();
            let bounds = Bounds::read(&r.child("bounds")?)?;
            Ok(to_string(&init(
                camera.as_ref(),
                &limits,
                bounds,
                Viewport::read(&r.child("viewport")?)?,
            )?))
        }
        "sceneStep" => {
            let input = r
                .opt_child("input")?
                .map(|i| Input::read(&i))
                .transpose()?
                .unwrap_or_default();
            let held = r.list("heldActions")?;
            let held: Vec<Action> = held
                .iter()
                .enumerate()
                .map(|(i, a)| Action::read(a, &format!("heldActions[{i}]")))
                .collect::<Result<_, _>>()?;
            let options = r
                .opt_child("options")?
                .map(|o| StepOptions::read(&o))
                .transpose()?
                .unwrap_or_default();
            let goal = r.opt_child("goal")?.map(|g| View::read(&g)).transpose()?;
            let (viewport, hotspots) = (viewport(&r)?, hotspots(r.list("hotspots")?)?);
            let result = step(state(&r)?, &input, &held, r.f64("dt")?, &options, goal.as_ref())?;
            let projected = project(&result.state, &viewport, &hotspots);
            let mut out = String::new();
            result.write_with(&projected, &mut out);
            Ok(out)
        }
        "sceneResolveKey" => Ok(to_string(&resolve_key(&KeyPress::read(&r)?))),
        "sceneFrameHotspot" => {
            let state = state(&r)?;
            Ok(to_string(&frame_hotspot(
                &state,
                r.vec3("position")?,
                r.opt_vec3("normal")?,
                &state.limits,
                &state.bounds,
            )?))
        }
        "sceneReadingOrder" => {
            let (state, viewport) = (state(&r)?, viewport(&r)?);
            Ok(to_string(&reading_order(
                &state,
                &viewport,
                &hotspots(r.array("hotspots")?)?,
            )))
        }
        "sceneValidateLimits" => Ok(to_string(&Limits::read(&r.child("limits")?)?.issues())),
        other => Err(format!("Bad request: unknown op {other:?}.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use serde_json::{json, Value};

    fn call(request: Value) -> Value {
        serde_json::from_str(&invoke(request.to_string().as_bytes())).unwrap()
    }

    fn cube_init() -> Value {
        call(json!({
            "op": "sceneInit",
            "camera": { "type": "perspective", "fov": 45 },
            "limits": { "minDistance": 2, "maxDistance": 20, "minPolar": 10, "maxPolar": 170, "pan": true, "zoom": true },
            "bounds": { "min": [-1, -1, -1], "max": [1, 1, 1] },
            "viewport": { "w": 800, "h": 600 }
        }))
    }

    #[test]
    fn reports_its_version() {
        assert_eq!(call(json!({ "op": "version" }))["value"]["protocol"], PROTOCOL_VERSION);
    }

    #[test]
    fn scene_ops_round_trip_over_json() {
        let init = cube_init();
        assert_eq!(init["ok"], true, "{init}");
        let state = init["value"].clone();
        assert_eq!(state["limits"]["minDistance"], 2.0);
        let stepped = call(json!({
            "op": "sceneStep", "state": state, "dt": 0.016, "viewport": { "w": 800, "h": 600 },
            "input": { "orbit": [10, 0] }, "heldActions": ["zoomIn"],
            "options": { "damping": 0.5, "reducedMotion": false, "autoRotate": false, "autoRotateSpeed": 0 },
            "hotspots": [{ "id": "a", "position": [0, 0, 0] }, { "id": "b", "position": [1, 0, 0], "normal": [1, 0, 0] }]
        }));
        let value = &stepped["value"];
        assert_eq!(value["settled"], false, "{stepped}");
        assert_eq!(value["goalReached"], false);
        assert_eq!(value["hotspots"][0]["id"], "a");
        assert!((value["hotspots"][0]["x"].as_f64().unwrap() - 400.0).abs() < 1e-6);
        assert_eq!(value["hotspots"][1]["inFrustum"], true);
        assert!(value["camera"]["near"].as_f64().unwrap() > 0.0);
        assert!(value["state"]["velocity"]["azimuth"].as_f64().unwrap() > 0.0);

        let key = call(
            json!({ "op": "sceneResolveKey", "code": "ArrowLeft", "shift": true, "alt": false, "ctrl": false,
            "meta": false, "keybindings": { "KeyQ": "toggleAutoRotate" } }),
        );
        assert_eq!(key["value"], json!({ "action": "panLeft", "preventDefault": true }));

        let framed =
            call(json!({ "op": "sceneFrameHotspot", "state": state, "position": [1, 0, 0], "normal": [1, 0, 0] }));
        assert!(
            (framed["value"]["azimuth"].as_f64().unwrap() - 90.0).abs() < 1e-9,
            "{framed}"
        );

        let order = call(
            json!({ "op": "sceneReadingOrder", "state": state, "viewport": { "w": 800, "h": 600 },
            "hotspots": [{ "id": "low", "position": [0, -0.5, 0] }, { "id": "high", "position": [0, 0.5, 0] }] }),
        );
        assert_eq!(order["value"], json!(["high", "low"]));

        let issues = call(json!({ "op": "sceneValidateLimits", "limits": { "minPolar": 90, "maxPolar": 10 } }));
        assert_eq!(issues["value"][0]["path"], "maxPolar");
    }

    #[test]
    fn refuses_malformed_input() {
        let state = cube_init()["value"].clone();
        let viewport = json!({ "w": 800, "h": 600 });
        let bounds = json!({ "min": [-1, -1, -1], "max": [1, 1, 1] });
        for request in [
            json!({ "op": "sceneInit", "bounds": { "min": [1, 1, 1], "max": [0, 0, 0] }, "viewport": viewport }),
            json!({ "op": "sceneInit", "bounds": bounds, "viewport": { "w": 0, "h": 600 } }),
            json!({ "op": "sceneInit", "bounds": bounds, "viewport": { "w": 5e-324, "h": 600 } }),
            json!({ "op": "sceneStep", "state": state, "dt": 0.016, "viewport": { "w": 800, "h": 1e-300 } }),
            json!({ "op": "sceneInit", "bounds": bounds, "viewport": viewport, "camera": { "type": "fisheye" } }),
            json!({ "op": "sceneInit", "bounds": bounds, "viewport": viewport, "camera": { "type": "perspective", "fov": 200 } }),
            json!({ "op": "sceneInit", "bounds": { "min": [-1e7, 0, 0], "max": [0, 0, 0] }, "viewport": viewport }),
            json!({ "op": "sceneStep", "state": state, "dt": -1, "viewport": viewport }),
            json!({ "op": "sceneStep", "state": state, "dt": 0.016, "viewport": viewport, "heldActions": ["fly"] }),
            json!({ "op": "sceneStep", "state": state, "dt": 0.016, "viewport": viewport, "options": { "damping": 2 } }),
            json!({ "op": "sceneStep", "state": { "radius": 1 }, "dt": 0.016, "viewport": viewport }),
            json!({ "op": "sceneStep", "state": state, "dt": 0.016, "viewport": viewport,
                "goal": { "azimuth": 0, "polar": 0, "distance": -1, "target": [0, 0, 0] } }),
            json!({ "op": "sceneStep", "state": state, "dt": 0.016, "viewport": viewport,
                "hotspots": [{ "id": "a", "position": [0, 0, 1e9] }] }),
            json!({ "op": "sceneResolveKey", "code": 7 }),
            json!({ "op": "sceneFrameHotspot", "state": state, "position": [0, 0] }),
            json!({ "op": "sceneReadingOrder", "state": state, "viewport": viewport }),
            json!({ "op": "sceneValidateLimits", "limits": { "minPolar": "low" } }),
            json!({ "op": "sceneValidateLimits", "limits": { "speed": 1 } }),
        ] {
            let response = call(request.clone());
            assert_eq!(response["ok"], false, "{request}");
            assert!(response["error"].as_str().is_some_and(|e| !e.is_empty()), "{request}");
        }
    }

    #[test]
    fn errors_are_responses_not_panics() {
        assert_eq!(call(json!({ "op": "nope" }))["ok"], false);
        assert!(invoke(b"not json").contains("\"ok\":false"));
    }

    /// Whether any number came back as `null` (JSON's NaN and infinity).
    fn has_null(value: &Value) -> bool {
        match value {
            Value::Null => true,
            // `limits.azimuth` is null when the azimuth is free.
            Value::Object(map) => map.iter().any(|(key, v)| key != "limits" && has_null(v)),
            Value::Array(items) => items.iter().any(has_null),
            _ => false,
        }
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]

        #[test]
        fn steps_never_produce_nan(
            orbit in prop::array::uniform2(-1e4f64..1e4),
            zoom in -50f64..50.0,
            pan in prop::array::uniform2(-1e3f64..1e3),
            dt in 0f64..10.0,
            damping in prop_oneof![Just(5e-324), Just(1e-320), Just(1e-4), 0f64..=1.0],
            viewport in prop_oneof![Just([5e-324, 200.0]), Just([320.0, 1e-300]), Just([1.0, 1.0]), Just([320.0, 200.0])],
            extreme in prop_oneof![Just(0.0), Just(1e308), Just(-1e308), Just(5e-324)],
            fov in prop_oneof![Just(None), Just(Some(5e-324)), Just(Some(1e-300)), Just(Some(45.0))],
            reduced in any::<bool>(),
            speed in -90f64..=90.0,
            half in prop::array::uniform3(0f64..1e5),
            centre in prop::array::uniform3(-1e5f64..1e5),
            orthographic in any::<bool>(),
            goal in prop::option::of((-720f64..720.0, -10f64..200.0, 1e-3f64..1e6)),
            hotspot in prop::array::uniform3(-1e6f64..1e6),
        ) {
            let min = [centre[0] - half[0], centre[1] - half[1], centre[2] - half[2]];
            let max = [centre[0] + half[0], centre[1] + half[1], centre[2] + half[2]];
            let kind = if orthographic { "orthographic" } else { "perspective" };
            let init = call(json!({ "op": "sceneInit", "camera": { "type": kind }, "bounds": { "min": min, "max": max },
                "viewport": { "w": 320, "h": 200 } }));
            prop_assert_eq!(&init["ok"], &json!(true), "{}", init);
            let mut state = init["value"].clone();
            for _ in 0..3 {
                let goal = goal.map(|(azimuth, polar, distance)| json!({ "azimuth": azimuth, "polar": polar, "distance": distance, "target": centre }));
                if let Some(fov) = fov {
                    state["fov"] = json!(fov);
                }
                let input = json!({ "orbit": [orbit[0] + extreme, orbit[1]], "zoom": zoom + extreme, "pan": [pan[0], pan[1] - extreme] });
                let stepped = call(json!({
                    "op": "sceneStep", "state": state, "dt": dt, "viewport": { "w": viewport[0], "h": viewport[1] },
                    "input": input, "heldActions": ["orbitLeft", "zoomOut"],
                    "options": { "damping": damping, "reducedMotion": reduced, "autoRotate": true, "autoRotateSpeed": speed },
                    "goal": goal, "hotspots": [{ "id": "h", "position": hotspot, "normal": [0, 1, 0] }]
                }));
                // A degenerate viewport or field of view is refused; anything accepted must come back finite.
                let refused = viewport[0] < 1.0 || viewport[1] < 1.0 || fov.is_some_and(|f| f < 1.0);
                prop_assert_eq!(&stepped["ok"], &json!(!refused), "{}", stepped);
                if refused {
                    break;
                }
                prop_assert!(!has_null(&stepped["value"]), "{}", stepped);
                state = stepped["value"]["state"].clone();
            }
        }
    }
}
