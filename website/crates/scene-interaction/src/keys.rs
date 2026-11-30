//! Which camera action a key press means.
//!
//! Tab, Escape, Enter and Space are never resolved here: they move focus, close panels and press
//! hotspots, which the page does itself. Any press with Ctrl, Meta or Alt is left to the browser,
//! so its shortcuts keep working. Shift with an arrow pans; Shift with any other key means the
//! same as the key alone, so `+` (Shift+Equal) zooms in.

use std::collections::BTreeMap;

use crate::parse::Json;

use crate::json::{object, Reader, ToJson};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Action {
    OrbitLeft,
    OrbitRight,
    OrbitUp,
    OrbitDown,
    PanLeft,
    PanRight,
    PanUp,
    PanDown,
    ZoomIn,
    ZoomOut,
    Reset,
    ToggleAutoRotate,
}

impl Action {
    /// Every action, in the order the schema's `SceneAction` enum lists them (a test checks).
    pub const ALL: [Action; 12] = [
        Action::OrbitLeft,
        Action::OrbitRight,
        Action::OrbitUp,
        Action::OrbitDown,
        Action::PanLeft,
        Action::PanRight,
        Action::PanUp,
        Action::PanDown,
        Action::ZoomIn,
        Action::ZoomOut,
        Action::Reset,
        Action::ToggleAutoRotate,
    ];
}

impl Action {
    /// The action's name in documents and requests.
    pub fn name(self) -> &'static str {
        match self {
            Action::OrbitLeft => "orbitLeft",
            Action::OrbitRight => "orbitRight",
            Action::OrbitUp => "orbitUp",
            Action::OrbitDown => "orbitDown",
            Action::PanLeft => "panLeft",
            Action::PanRight => "panRight",
            Action::PanUp => "panUp",
            Action::PanDown => "panDown",
            Action::ZoomIn => "zoomIn",
            Action::ZoomOut => "zoomOut",
            Action::Reset => "reset",
            Action::ToggleAutoRotate => "toggleAutoRotate",
        }
    }

    pub fn from_name(name: &str) -> Option<Action> {
        Action::ALL.into_iter().find(|action| action.name() == name)
    }

    /// An action from a JSON string, `path` naming it in the error.
    pub fn read(value: &Json, path: &str) -> Result<Action, String> {
        value
            .as_str()
            .and_then(Action::from_name)
            .ok_or_else(|| format!("{path} must be an action name."))
    }
}

/// Keys the page handles itself, which no binding can take.
pub const RESERVED: [&str; 4] = ["Tab", "Escape", "Enter", "Space"];

#[derive(Debug, Clone, Default)]
pub struct KeyPress {
    pub code: String,
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
    pub meta: bool,
    /// The scene's own bindings from `event.code` to an action, on top of the defaults.
    pub keybindings: BTreeMap<String, Action>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Resolved {
    pub action: Option<Action>,
    /// Whether the page should stop the browser's own handling (an arrow would otherwise scroll it).
    pub prevent_default: bool,
}

fn default_binding(code: &str) -> Option<Action> {
    Some(match code {
        "ArrowLeft" => Action::OrbitLeft,
        "ArrowRight" => Action::OrbitRight,
        "ArrowUp" => Action::OrbitUp,
        "ArrowDown" => Action::OrbitDown,
        "Equal" | "NumpadAdd" | "PageUp" => Action::ZoomIn,
        "Minus" | "NumpadSubtract" | "PageDown" => Action::ZoomOut,
        "Home" => Action::Reset,
        _ => return None,
    })
}

fn shift_arrow(code: &str) -> Option<Action> {
    Some(match code {
        "ArrowLeft" => Action::PanLeft,
        "ArrowRight" => Action::PanRight,
        "ArrowUp" => Action::PanUp,
        "ArrowDown" => Action::PanDown,
        _ => return None,
    })
}

impl KeyPress {
    pub fn read(r: &Reader) -> Result<Self, String> {
        let mut keybindings = BTreeMap::new();
        if let Some(value) = r.get("keybindings") {
            let path = r.name("keybindings");
            let bindings = value.as_object().ok_or_else(|| format!("{path} must be an object."))?;
            for (code, action) in bindings {
                keybindings.insert(code.to_string(), Action::read(action, &format!("{path}.{code}"))?);
            }
        }
        Ok(KeyPress {
            code: r.str("code")?.to_owned(),
            shift: r.bool_or("shift", false)?,
            alt: r.bool_or("alt", false)?,
            ctrl: r.bool_or("ctrl", false)?,
            meta: r.bool_or("meta", false)?,
            keybindings,
        })
    }
}

impl ToJson for Resolved {
    fn write(&self, out: &mut String) {
        object(out)
            .field("action", &self.action.map(Action::name))
            .field("preventDefault", &self.prevent_default)
            .end();
    }
}

pub fn resolve_key(press: &KeyPress) -> Resolved {
    let unhandled = Resolved {
        action: None,
        prevent_default: false,
    };
    if press.ctrl || press.meta || press.alt || RESERVED.contains(&press.code.as_str()) {
        return unhandled;
    }
    let shifted = if press.shift { shift_arrow(&press.code) } else { None };
    let action = shifted
        .or_else(|| press.keybindings.get(&press.code).copied())
        .or_else(|| default_binding(&press.code));
    Resolved {
        action,
        prevent_default: action.is_some(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn press(code: &str) -> KeyPress {
        KeyPress {
            code: code.into(),
            ..KeyPress::default()
        }
    }

    #[test]
    fn the_schema_lists_the_same_actions() {
        let schema = include_str!("../../../schema/site-document.schema.json");
        let schema = crate::parse::parse(schema.as_bytes()).unwrap();
        let field = |value: &Json<'static>, key: &str| -> Json<'static> {
            value
                .as_object()
                .unwrap()
                .iter()
                .find(|(k, _)| k == key)
                .unwrap()
                .1
                .clone()
        };
        let actions = field(&field(&field(&schema, "$defs"), "SceneAction"), "enum");
        let names: Vec<&str> = actions
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_str().unwrap())
            .collect();
        assert_eq!(names, Action::ALL.map(Action::name));
    }

    #[test]
    fn defaults_orbit_pan_zoom_and_reset() {
        assert_eq!(resolve_key(&press("ArrowLeft")).action, Some(Action::OrbitLeft));
        assert_eq!(
            resolve_key(&KeyPress {
                shift: true,
                ..press("ArrowUp")
            })
            .action,
            Some(Action::PanUp)
        );
        for code in ["Equal", "NumpadAdd", "PageUp"] {
            assert_eq!(resolve_key(&press(code)).action, Some(Action::ZoomIn));
        }
        for code in ["Minus", "NumpadSubtract", "PageDown"] {
            assert_eq!(resolve_key(&press(code)).action, Some(Action::ZoomOut));
        }
        assert_eq!(
            resolve_key(&press("Home")),
            Resolved {
                action: Some(Action::Reset),
                prevent_default: true
            }
        );
        assert_eq!(
            resolve_key(&KeyPress {
                shift: true,
                ..press("Equal")
            })
            .action,
            Some(Action::ZoomIn)
        );
        assert_eq!(
            resolve_key(&press("KeyQ")),
            Resolved {
                action: None,
                prevent_default: false
            }
        );
    }

    #[test]
    fn reserved_keys_and_modifiers_are_left_alone() {
        let mut bound = press("Tab");
        bound.keybindings.insert("Tab".into(), Action::ZoomIn);
        bound.keybindings.insert("Space".into(), Action::ZoomIn);
        for code in RESERVED {
            let unhandled = resolve_key(&KeyPress {
                code: code.into(),
                ..bound.clone()
            });
            assert_eq!(
                unhandled,
                Resolved {
                    action: None,
                    prevent_default: false
                },
                "{code}"
            );
        }
        for modified in [
            KeyPress {
                ctrl: true,
                ..press("ArrowLeft")
            },
            KeyPress {
                meta: true,
                ..press("Equal")
            },
            KeyPress {
                alt: true,
                ..press("Home")
            },
            KeyPress {
                ctrl: true,
                shift: true,
                ..press("ArrowUp")
            },
        ] {
            assert_eq!(resolve_key(&modified).action, None, "{modified:?}");
            assert!(!resolve_key(&modified).prevent_default);
        }
    }

    #[test]
    fn scene_bindings_add_to_and_override_the_defaults() {
        let mut keybindings = BTreeMap::new();
        keybindings.insert("KeyA".into(), Action::OrbitLeft);
        keybindings.insert("Home".into(), Action::ToggleAutoRotate);
        keybindings.insert("ArrowUp".into(), Action::ZoomIn);
        let with = |code: &str, shift: bool| KeyPress {
            code: code.into(),
            shift,
            keybindings: keybindings.clone(),
            ..KeyPress::default()
        };
        assert_eq!(resolve_key(&with("KeyA", false)).action, Some(Action::OrbitLeft));
        assert_eq!(resolve_key(&with("KeyA", true)).action, Some(Action::OrbitLeft));
        assert_eq!(resolve_key(&with("Home", false)).action, Some(Action::ToggleAutoRotate));
        assert_eq!(resolve_key(&with("ArrowUp", false)).action, Some(Action::ZoomIn));
        // Shift with an arrow still pans, whatever the arrow alone is bound to.
        assert_eq!(resolve_key(&with("ArrowUp", true)).action, Some(Action::PanUp));
        assert_eq!(resolve_key(&with("ArrowLeft", false)).action, Some(Action::OrbitLeft));
    }
}
