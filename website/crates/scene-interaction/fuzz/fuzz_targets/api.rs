//! The JSON requests a published page sends the scene module, through the crate's own JSON parser and
//! writer. Whatever the bytes, the answer must be one well-formed JSON object, `{"ok": true, "value": ...}`
//! or `{"ok": false, "error": "..."}`, never a panic (a trap in the Wasm module), and an accepted
//! request's numbers must all be finite (written as `null` otherwise).
#![no_main]

use libfuzzer_sys::fuzz_target;
use serde_json::Value;

/// Whether any number came back as `null`. `limits.azimuth` is null when the azimuth is free, and a
/// hit test or a goal can be absent.
fn has_null(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Object(map) => map
            .iter()
            .any(|(key, v)| key != "limits" && key != "goal" && has_null(v)),
        Value::Array(items) => items.iter().any(has_null),
        _ => false,
    }
}

fuzz_target!(|data: &[u8]| {
    let out = scene_interaction::api::invoke(data);
    let response: Value = serde_json::from_str(&out).unwrap_or_else(|e| panic!("not JSON ({e}): {out}"));
    match response["ok"] {
        Value::Bool(true) => {
            let value = response.get("value").unwrap_or_else(|| panic!("no value: {out}"));
            let op = serde_json::from_slice::<Value>(data)
                .ok()
                .and_then(|r| r["op"].as_str().map(str::to_owned));
            if matches!(op.as_deref(), Some("sceneInit" | "sceneStep" | "sceneFrameHotspot")) {
                assert!(!has_null(value), "a non-finite number in {out}");
            }
        }
        Value::Bool(false) => assert!(response["error"].as_str().is_some_and(|e| !e.is_empty()), "{out}"),
        _ => panic!("no ok flag: {out}"),
    }
});
