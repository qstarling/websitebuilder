//! SVG path data from a document is untrusted. Parsing must never panic, and normalising must be
//! idempotent: the canonical form of a canonical path is itself, with the same model, so the editor
//! can normalise on every edit without the path drifting.
#![no_main]

use libfuzzer_sys::fuzz_target;
use vector_geometry::{normalize_path, parse_path, serialize_path};

fuzz_target!(|data: &[u8]| {
    let Ok(d) = std::str::from_utf8(data) else {
        return;
    };
    let Ok(model) = parse_path(d) else {
        return;
    };
    // Coordinates beyond the limit parse but are refused on the way out.
    let Ok(canonical) = serialize_path(&model) else {
        return;
    };
    let (again, again_model) = normalize_path(&canonical)
        .unwrap_or_else(|e| panic!("{canonical:?}, written from {d:?}, does not read back: {e}"));
    assert_eq!(again, canonical, "normalising {d:?} twice changed it");
    assert_eq!(
        serialize_path(&again_model).as_deref(),
        Ok(canonical.as_str()),
        "the model of {canonical:?} writes back differently"
    );
});
