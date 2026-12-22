//! Reads the layout-relevant parts of a `SiteDocument`: the node tree, each node's
//! per-breakpoint rects, and its flow rules.
//!
//! The document is untrusted JSON. Like the TypeScript renderer, nothing here fails on
//! bad document data: a bad rect or rule is skipped and reported as a [`Warning`], with
//! the same codes and the same rules for what counts as bad. Keep the two in step
//! (`packages/renderer/src/layout.ts` and `flow.ts`).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value};

/// Deepest nesting laid out, the same guard the renderer uses.
pub const MAX_DEPTH: usize = 200;

/// `Number.MAX_SAFE_INTEGER`, the sort key of a node without a usable `order`.
const UNORDERED: f64 = 9_007_199_254_740_991.0;

/// Node types that render their own content and cannot hold children. Must match
/// `LEAF_TYPES` in `packages/renderer/src/nodes.ts` (a test below checks). A `component` node
/// is an instance whose content is the component it names, which the solver cannot see, so it is
/// sized from the canvas like text; so is a `nav` node, whose links are the site's navigation, and a
/// `locked` node, whose content is encrypted.
pub const LEAF_TYPES: [&str; 9] = [
    "text",
    "heading",
    "image",
    "button",
    "vector",
    "model3d",
    "component",
    "nav",
    "locked",
];

pub const DEFAULT_BREAKPOINTS: [(&str, f64); 5] = [
    ("base", 0.0),
    ("sm", 640.0),
    ("md", 768.0),
    ("lg", 1024.0),
    ("xl", 1280.0),
];

/// Something in the document that was skipped or read differently than written.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}

impl Warning {
    pub fn new(code: &'static str, message: impl Into<String>, node_id: Option<&str>) -> Self {
        Warning {
            code,
            message: message.into(),
            node_id: node_id.map(str::to_owned),
        }
    }
}

/// Breakpoint name -> minimum width in px.
#[derive(Debug, Clone)]
pub struct Breakpoints(HashMap<String, f64>);

impl Breakpoints {
    /// The defaults plus `custom` (which may override them). Errors on a negative or non-finite width.
    pub fn new(custom: Option<&BTreeMap<String, f64>>) -> Result<Self, String> {
        let mut map: HashMap<String, f64> = DEFAULT_BREAKPOINTS
            .iter()
            .map(|(name, width)| ((*name).to_owned(), *width))
            .collect();
        for (name, width) in custom.into_iter().flatten() {
            if !width.is_finite() || *width < 0.0 {
                return Err(format!(
                    "Breakpoint \"{name}\" must be a finite, non-negative width (got {width})."
                ));
            }
            map.insert(name.clone(), *width);
        }
        Ok(Breakpoints(map))
    }

    pub fn get(&self, name: &str) -> Option<f64> {
        self.0.get(name).copied()
    }
}

/// A node's geometry from one breakpoint upwards.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub min_width: f64,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Row,
    Column,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Align {
    Start,
    Center,
    End,
    Stretch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Justify {
    Start,
    Center,
    End,
    SpaceBetween,
}

/// How a flow container arranges its children from one breakpoint upwards.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FlowRule {
    pub min_width: f64,
    pub direction: Direction,
    pub gap: f64,
    pub padding: f64,
    pub align: Align,
    pub justify: Justify,
    pub wrap: bool,
}

impl FlowRule {
    /// What a flow container uses below its first rule's breakpoint.
    pub const DEFAULT: FlowRule = FlowRule {
        min_width: 0.0,
        direction: Direction::Column,
        gap: 0.0,
        padding: 0.0,
        align: Align::Stretch,
        justify: Justify::Start,
        wrap: false,
    };
}

/// The rule (or rect) in effect at `width`: the last one whose breakpoint is at or below it.
pub fn effective<T, F: Fn(&T) -> f64>(items: &[T], width: f64, min_width: F) -> Option<&T> {
    items.iter().rev().find(|item| min_width(item) <= width)
}

/// One node of the laid-out tree, in document order.
#[derive(Debug, Clone)]
pub struct TreeNode {
    pub id: String,
    pub node_type: String,
    pub rects: Vec<Rect>,
    /// Empty unless the node is a flow container.
    pub flow: Vec<FlowRule>,
    pub children: Vec<TreeNode>,
}

impl TreeNode {
    pub fn is_leaf(&self) -> bool {
        LEAF_TYPES.contains(&self.node_type.as_str())
    }

    pub fn is_flow(&self) -> bool {
        !self.flow.is_empty() && !self.is_leaf()
    }
}

/// The page's children, built like the renderer walks them: siblings by `order` then id,
/// repeats and too-deep nesting skipped with a warning.
pub struct PageTree {
    pub children: Vec<TreeNode>,
    pub warnings: Vec<Warning>,
}

/// Builds the tree under `page_id`, or a `missing-page` warning if there is no such page.
pub fn read_page(doc: &Value, page_id: &str, breakpoints: &Breakpoints) -> Result<PageTree, Warning> {
    let page_exists = doc
        .get("pages")
        .and_then(Value::as_object)
        .and_then(|pages| pages.get(page_id))
        .is_some_and(truthy);
    if !page_exists {
        return Err(Warning::new(
            "missing-page",
            format!("Page \"{page_id}\" does not exist."),
            None,
        ));
    }

    let mut warnings = Vec::new();
    let index = index_children(doc, &mut warnings);
    let mut walk = Walk {
        index: &index,
        breakpoints,
        visited: HashSet::from([page_id.to_owned()]),
        warnings,
    };
    let children = walk.children(page_id, 0);
    Ok(PageTree {
        children,
        warnings: walk.warnings,
    })
}

/// JavaScript truthiness, for "the page entry exists".
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// JavaScript string order (UTF-16 code units), so sibling order matches the renderer exactly.
fn compare_js(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn order_of(node: &Map<String, Value>) -> f64 {
    node.get("order")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        .unwrap_or(UNORDERED)
}

fn index_children<'a>(doc: &'a Value, warnings: &mut Vec<Warning>) -> HashMap<&'a str, Vec<&'a Map<String, Value>>> {
    let mut children: HashMap<&str, Vec<&Map<String, Value>>> = HashMap::new();
    let Some(nodes) = doc.get("nodes").and_then(Value::as_object) else {
        return children;
    };
    for value in nodes.values() {
        let Some(node) = value.as_object() else { continue };
        let id = node.get("id").and_then(Value::as_str);
        let parent = node.get("parentId").and_then(Value::as_str);
        match (id, parent) {
            (Some(_), Some(parent)) => children.entry(parent).or_default().push(node),
            // Detached nodes (parentId null or missing) are not on any page; anything else is malformed.
            _ if !matches!(node.get("parentId"), None | Some(Value::Null)) => warnings.push(Warning::new(
                "invalid-node",
                "A node without a string id/parentId was skipped.",
                None,
            )),
            _ => {}
        }
    }
    for siblings in children.values_mut() {
        siblings.sort_by(|a, b| {
            order_of(a)
                .partial_cmp(&order_of(b))
                .unwrap_or(Ordering::Equal)
                .then_with(|| {
                    compare_js(
                        a.get("id").and_then(Value::as_str).unwrap_or_default(),
                        b.get("id").and_then(Value::as_str).unwrap_or_default(),
                    )
                })
        });
    }
    children
}

struct Walk<'a> {
    index: &'a HashMap<&'a str, Vec<&'a Map<String, Value>>>,
    breakpoints: &'a Breakpoints,
    visited: HashSet<String>,
    warnings: Vec<Warning>,
}

impl Walk<'_> {
    fn children(&mut self, parent_id: &str, depth: usize) -> Vec<TreeNode> {
        let mut out = Vec::new();
        let Some(siblings) = self.index.get(parent_id) else {
            return out;
        };
        for node in siblings {
            let id = node.get("id").and_then(Value::as_str).unwrap_or_default();
            if self.visited.contains(id) {
                self.warnings.push(Warning::new(
                    "cycle",
                    format!("Node \"{id}\" appears more than once in the tree; the repeat was skipped."),
                    Some(id),
                ));
                continue;
            }
            if depth >= MAX_DEPTH {
                self.warnings.push(Warning::new(
                    "depth-limit",
                    format!("Nesting deeper than {MAX_DEPTH} levels was skipped."),
                    Some(id),
                ));
                continue;
            }
            self.visited.insert(id.to_owned());
            out.push(self.node(node, id, depth));
        }
        out
    }

    fn node(&mut self, node: &Map<String, Value>, id: &str, depth: usize) -> TreeNode {
        let node_type = node.get("type").and_then(Value::as_str).unwrap_or_default().to_owned();
        let mut children = self.children(id, depth + 1);
        let leaf = LEAF_TYPES.contains(&node_type.as_str());
        if leaf && !children.is_empty() {
            self.warnings.push(Warning::new(
                "ignored-children",
                format!("A \"{node_type}\" node cannot contain children; they were not rendered."),
                Some(id),
            ));
            children.clear();
        }
        let rects = read_rects(node.get("layout"), self.breakpoints, id, &mut self.warnings);
        let flow = if leaf {
            Vec::new()
        } else {
            read_flow(node.get("flow"), self.breakpoints, id, &mut self.warnings)
        };
        TreeNode {
            id: id.to_owned(),
            node_type,
            rects,
            flow,
            children,
        }
    }
}

/// `String(value)` for the breakpoint field, close enough for lookups.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
            _ => n.to_string(),
        },
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => other.to_string(),
    }
}

fn breakpoint_of(
    entry: &Map<String, Value>,
    breakpoints: &Breakpoints,
    id: &str,
    warnings: &mut Vec<Warning>,
    what: &str,
) -> Option<(String, f64)> {
    let name = js_string(entry.get("breakpoint"));
    match breakpoints.get(&name) {
        Some(width) => Some((name, width)),
        None => {
            warnings.push(Warning::new(
                "unknown-breakpoint",
                format!("Unknown breakpoint \"{name}\"; its {what} was skipped."),
                Some(id),
            ));
            None
        }
    }
}

/// Mirrors `resolveRects` in the renderer: sorted by breakpoint width, the last rect wins at a width.
pub fn read_rects(
    layout: Option<&Value>,
    breakpoints: &Breakpoints,
    id: &str,
    warnings: &mut Vec<Warning>,
) -> Vec<Rect> {
    let Some(layout) = layout else { return Vec::new() };
    let Some(entries) = layout.as_array() else {
        warnings.push(Warning::new(
            "invalid-layout",
            "layout must be an array of rects.",
            Some(id),
        ));
        return Vec::new();
    };
    let mut by_width: Vec<Rect> = Vec::new();
    for entry in entries {
        let Some(entry) = entry.as_object() else {
            warnings.push(Warning::new(
                "invalid-layout",
                "A layout rect must be an object.",
                Some(id),
            ));
            continue;
        };
        let Some((name, min_width)) = breakpoint_of(entry, breakpoints, id, warnings, "rect") else {
            continue;
        };
        let num = |key: &str| entry.get(key).and_then(Value::as_f64).filter(|n| n.is_finite());
        let (Some(x), Some(y), Some(width), Some(height)) = (num("x"), num("y"), num("width"), num("height")) else {
            warnings.push(invalid_rect(&name, id));
            continue;
        };
        if width < 0.0 || height < 0.0 {
            warnings.push(invalid_rect(&name, id));
            continue;
        }
        upsert(
            &mut by_width,
            Rect {
                min_width,
                x,
                y,
                width,
                height,
            },
            |r| r.min_width,
            min_width,
            id,
            warnings,
            "rect",
        );
    }
    by_width.sort_by(|a, b| a.min_width.total_cmp(&b.min_width));
    by_width
}

fn invalid_rect(name: &str, id: &str) -> Warning {
    Warning::new(
        "invalid-layout",
        format!("Rect for \"{name}\" needs finite x/y and non-negative width/height."),
        Some(id),
    )
}

/// Replaces the entry at the same width (warning once per clash) or appends.
fn upsert<T>(
    items: &mut Vec<T>,
    item: T,
    width_of: fn(&T) -> f64,
    width: f64,
    id: &str,
    warnings: &mut Vec<Warning>,
    what: &str,
) {
    if let Some(existing) = items.iter_mut().find(|existing| width_of(existing) == width) {
        warnings.push(Warning::new(
            "duplicate-breakpoint",
            format!("More than one {what} applies at {width}px; the last one wins."),
            Some(id),
        ));
        *existing = item;
    } else {
        items.push(item);
    }
}

/// Mirrors `resolveFlow` in the renderer. A rule missing a field takes the default for it.
pub fn read_flow(
    flow: Option<&Value>,
    breakpoints: &Breakpoints,
    id: &str,
    warnings: &mut Vec<Warning>,
) -> Vec<FlowRule> {
    let Some(flow) = flow else { return Vec::new() };
    let Some(entries) = flow.as_array() else {
        warnings.push(Warning::new(
            "invalid-flow",
            "flow must be an array of rules.",
            Some(id),
        ));
        return Vec::new();
    };
    let mut rules: Vec<FlowRule> = Vec::new();
    for entry in entries {
        let Some(entry) = entry.as_object() else {
            warnings.push(Warning::new("invalid-flow", "A flow rule must be an object.", Some(id)));
            continue;
        };
        let Some((name, min_width)) = breakpoint_of(entry, breakpoints, id, warnings, "flow rule") else {
            continue;
        };
        match parse_rule(entry, min_width) {
            Ok(rule) => upsert(&mut rules, rule, |r| r.min_width, min_width, id, warnings, "flow rule"),
            Err(problem) => warnings.push(Warning::new(
                "invalid-flow",
                format!("Flow rule for \"{name}\" was skipped: {problem}."),
                Some(id),
            )),
        }
    }
    rules.sort_by(|a, b| a.min_width.total_cmp(&b.min_width));
    rules
}

fn parse_rule(entry: &Map<String, Value>, min_width: f64) -> Result<FlowRule, String> {
    let d = FlowRule::DEFAULT;
    let length = |key: &str, fallback: f64| -> Result<f64, String> {
        match entry.get(key) {
            None => Ok(fallback),
            Some(value) => value
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .ok_or_else(|| format!("{key} must be a non-negative number")),
        }
    };
    let keyword = |key: &str, allowed: &[&str]| -> Result<Option<String>, String> {
        match entry.get(key) {
            None => Ok(None),
            Some(Value::String(s)) if allowed.contains(&s.as_str()) => Ok(Some(s.clone())),
            Some(_) => Err(format!("{key} must be one of {}", allowed.join(", "))),
        }
    };
    let direction = match keyword("direction", &["row", "column"])?.as_deref() {
        Some("row") => Direction::Row,
        Some(_) => Direction::Column,
        None => return Err("direction is required".to_owned()),
    };
    let align = match keyword("align", &["start", "center", "end", "stretch"])?.as_deref() {
        Some("start") => Align::Start,
        Some("center") => Align::Center,
        Some("end") => Align::End,
        Some(_) => Align::Stretch,
        None => d.align,
    };
    let justify = match keyword("justify", &["start", "center", "end", "space-between"])?.as_deref() {
        Some("start") => Justify::Start,
        Some("center") => Justify::Center,
        Some("end") => Justify::End,
        Some(_) => Justify::SpaceBetween,
        None => d.justify,
    };
    let wrap = match entry.get("wrap") {
        None => d.wrap,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("wrap must be true or false".to_owned()),
    };
    Ok(FlowRule {
        min_width,
        direction,
        gap: length("gap", d.gap)?,
        padding: length("padding", d.padding)?,
        align,
        justify,
        wrap,
    })
}

/// The `min-height` a non-flow container gets so it contains its positioned children at
/// `width`: the lowest bottom edge among their rects in effect there, rounded up. Mirrors
/// `containmentHeights` in the renderer, read at one width.
pub fn containment_height(children: &[TreeNode], width: f64) -> Option<f64> {
    let mut tallest: Option<f64> = None;
    for child in children {
        if let Some(rect) = effective(&child.rects, width, |r| r.min_width) {
            let bottom = rect.y + rect.height;
            tallest = Some(tallest.map_or(bottom, |t: f64| t.max(bottom)));
        }
    }
    tallest.map(|t| t.ceil().max(0.0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bps() -> Breakpoints {
        Breakpoints::new(None).unwrap()
    }

    #[test]
    fn rects_are_sorted_and_the_last_duplicate_wins() {
        let mut warnings = Vec::new();
        let layout = json!([
            { "breakpoint": "lg", "x": 3, "y": 3, "width": 3, "height": 3 },
            { "breakpoint": "base", "x": 1, "y": 1, "width": 1, "height": 1 },
            { "breakpoint": "base", "x": 9, "y": 9, "width": 9, "height": 9 },
        ]);
        let rects = read_rects(Some(&layout), &bps(), "n", &mut warnings);
        assert_eq!(rects.iter().map(|r| r.min_width).collect::<Vec<_>>(), vec![0.0, 1024.0]);
        assert_eq!(rects[0].x, 9.0);
        assert_eq!(
            warnings.iter().map(|w| w.code).collect::<Vec<_>>(),
            vec!["duplicate-breakpoint"]
        );
    }

    #[test]
    fn bad_rects_are_skipped_with_the_renderers_codes() {
        let mut warnings = Vec::new();
        let layout = json!([
            "nope",
            { "breakpoint": "huge", "x": 0, "y": 0, "width": 1, "height": 1 },
            { "breakpoint": "__proto__", "x": 0, "y": 0, "width": 1, "height": 1 },
            { "breakpoint": "md", "x": 0, "y": 0, "width": -1, "height": 1 },
            { "breakpoint": "md", "x": "0", "y": 0, "width": 1, "height": 1 },
        ]);
        assert!(read_rects(Some(&layout), &bps(), "n", &mut warnings).is_empty());
        let codes: Vec<_> = warnings.iter().map(|w| w.code).collect();
        assert_eq!(
            codes,
            [
                "invalid-layout",
                "unknown-breakpoint",
                "unknown-breakpoint",
                "invalid-layout",
                "invalid-layout"
            ]
        );

        let mut warnings = Vec::new();
        assert!(read_rects(Some(&json!({})), &bps(), "n", &mut warnings).is_empty());
        assert_eq!(warnings[0].code, "invalid-layout");
    }

    #[test]
    fn flow_rules_fill_in_defaults_and_reject_bad_fields() {
        let mut warnings = Vec::new();
        let flow = json!([
            { "breakpoint": "md", "direction": "row", "gap": 8, "wrap": true, "justify": "space-between" },
            { "breakpoint": "base", "direction": "column" },
            { "breakpoint": "lg", "direction": "diagonal" },
            { "breakpoint": "xl", "direction": "row", "gap": -2 },
            { "breakpoint": "sm" },
        ]);
        let rules = read_flow(Some(&flow), &bps(), "n", &mut warnings);
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0], FlowRule::DEFAULT);
        assert_eq!(
            rules[1],
            FlowRule {
                min_width: 768.0,
                direction: Direction::Row,
                gap: 8.0,
                wrap: true,
                justify: Justify::SpaceBetween,
                ..FlowRule::DEFAULT
            }
        );
        assert_eq!(warnings.iter().filter(|w| w.code == "invalid-flow").count(), 3);
    }

    #[test]
    fn custom_breakpoints_override_and_validate() {
        let custom: BTreeMap<String, f64> = [("tablet".to_owned(), 620.0), ("md".to_owned(), 800.0)].into();
        let b = Breakpoints::new(Some(&custom)).unwrap();
        assert_eq!(b.get("tablet"), Some(620.0));
        assert_eq!(b.get("md"), Some(800.0));
        assert_eq!(b.get("lg"), Some(1024.0));
        let bad: BTreeMap<String, f64> = [("x".to_owned(), -1.0)].into();
        assert!(Breakpoints::new(Some(&bad)).is_err());
    }

    #[test]
    fn siblings_sort_by_order_then_id_and_repeats_are_skipped() {
        let doc = json!({
            "pages": { "home": { "id": "home" } },
            "nodes": {
                "b": { "id": "b", "type": "container", "parentId": "home", "order": 1 },
                "a": { "id": "a", "type": "container", "parentId": "home", "order": 1 },
                "z": { "id": "z", "type": "container", "parentId": "home", "order": 0 },
                "u": { "id": "u", "type": "container", "parentId": "home" },
                "dup": { "id": "a", "type": "text", "parentId": "z" },
                "loose": { "id": "loose", "type": "text", "parentId": null },
                "bad": { "id": 4, "type": "text", "parentId": "home" },
            }
        });
        let tree = read_page(&doc, "home", &bps()).unwrap();
        let ids: Vec<_> = tree.children.iter().map(|c| c.id.as_str()).collect();
        // "z" (order 0) and its child "a" come first, so the top-level "a" is the repeat.
        assert_eq!(ids, ["z", "b", "u"]);
        let codes: Vec<_> = tree.warnings.iter().map(|w| w.code).collect();
        assert!(codes.contains(&"cycle"));
    }

    /// The solver and the renderer must agree on which nodes are leaves, or the parity
    /// between solved frames and rendered CSS breaks. Reads the renderer's list from source.
    #[test]
    fn leaf_types_match_the_renderer() {
        let source = include_str!("../../../packages/renderer/src/nodes.ts");
        let start = source
            .find("const LEAF_TYPES")
            .expect("packages/renderer/src/nodes.ts no longer defines LEAF_TYPES; update this test");
        // The first `[...]` after the `=`, whether the list is `new Set([...])` or an array.
        let rest = &source[start..];
        let rest = &rest[rest.find('=').unwrap()..];
        let list = &rest[rest.find('[').unwrap() + 1..rest.find(']').unwrap()];
        let mut renderer: Vec<&str> = list
            .split(',')
            .map(|item| item.trim().trim_matches(|c| c == '\'' || c == '"'))
            .filter(|item| !item.is_empty())
            .collect();
        let mut solver = LEAF_TYPES.to_vec();
        renderer.sort_unstable();
        solver.sort_unstable();
        assert_eq!(
            solver, renderer,
            "LEAF_TYPES differs from packages/renderer/src/nodes.ts"
        );
    }

    #[test]
    fn a_missing_page_is_reported() {
        let warning = read_page(&json!({ "pages": {}, "nodes": {} }), "nope", &bps())
            .err()
            .unwrap();
        assert_eq!(warning.code, "missing-page");
    }

    #[test]
    fn leaves_drop_children_and_never_flow() {
        let doc = json!({
            "pages": { "p": { "id": "p" } },
            "nodes": {
                "t": { "id": "t", "type": "text", "parentId": "p", "flow": [{ "breakpoint": "base", "direction": "row" }] },
                "c": { "id": "c", "type": "container", "parentId": "t" },
            }
        });
        let tree = read_page(&doc, "p", &bps()).unwrap();
        assert!(tree.children[0].children.is_empty());
        assert!(!tree.children[0].is_flow());
        assert_eq!(tree.warnings[0].code, "ignored-children");
    }

    #[test]
    fn containment_uses_the_rects_in_effect_and_rounds_up() {
        let child = |rects: Vec<Rect>| TreeNode {
            id: "c".into(),
            node_type: "container".into(),
            rects,
            flow: vec![],
            children: vec![],
        };
        let r = |min_width, y, height| Rect {
            min_width,
            x: 0.0,
            y,
            width: 10.0,
            height,
        };
        let children = vec![
            child(vec![r(0.0, 10.0, 20.5), r(768.0, 0.0, 5.0)]),
            child(vec![r(1024.0, 100.0, 1.0)]),
            child(vec![]),
        ];
        assert_eq!(containment_height(&children, 0.0), Some(31.0));
        assert_eq!(containment_height(&children, 800.0), Some(5.0));
        assert_eq!(containment_height(&children, 1100.0), Some(101.0));
        assert_eq!(containment_height(&[child(vec![r(768.0, 0.0, 5.0)])], 500.0), None);
    }
}
