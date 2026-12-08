//! The JSON requests the editor sends the vector module. Whatever the bytes, the answer is one JSON
//! object, `{"ok": true, "value": ...}` or `{"ok": false, "error": "..."}`, never a panic (a trap in
//! the Wasm module).
#![no_main]

use libfuzzer_sys::fuzz_target;
use serde_json::Value;

fuzz_target!(|data: &[u8]| {
    let out = vector_geometry::api::invoke(data);
    let response: Value = serde_json::from_str(&out).unwrap_or_else(|e| panic!("not JSON ({e}): {out}"));
    match response["ok"] {
        Value::Bool(true) => assert!(response.get("value").is_some(), "{out}"),
        Value::Bool(false) => assert!(response["error"].as_str().is_some_and(|e| !e.is_empty()), "{out}"),
        _ => panic!("no ok flag: {out}"),
    }
});
