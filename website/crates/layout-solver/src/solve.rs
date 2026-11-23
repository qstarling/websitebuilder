//! Lays out one page at one width.
//!
//! The page is turned into a CSS box tree and laid out with Taffy's block and flexbox
//! algorithms, using exactly the CSS the renderer writes for the same document:
//!
//! - A node with a rect in effect, under a non-flow parent, is `position: absolute` at
//!   `left: x; top: y` with the rect's size.
//! - A non-flow container with positioned children is `position: relative` with a
//!   `min-height` that contains their rects (the renderer's containment rule).
//! - A flow container is `display: flex` with the rule in effect; its rect height, if any,
//!   is a minimum so it grows to fit its children.
//! - A child of a flow container is a flex item. With a rect it is `flex: none` at the
//!   rect's size (x/y are ignored); without one it sizes to its content.
//! - Anything else is a static block.
//!
//! Free-form `style` declarations (margins, borders, fonts...) are not read. Leaves
//! without a rect (text, headings...) size to content the solver cannot see, so their
//! size comes from `measured` when the host has it, and is zero otherwise.

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use taffy::prelude::*;

use crate::document::{
    containment_height, effective, read_page, Align, Breakpoints, Direction, FlowRule, Justify, TreeNode, Warning,
};

/// A content size measured by the host (for example from the DOM).
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub struct MeasuredSize {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SolveRequest {
    pub document: Value,
    pub page_id: String,
    /// Width of the page box in px.
    pub width: f64,
    /// Width the breakpoints are matched against. Defaults to `width`.
    #[serde(default)]
    pub viewport_width: Option<f64>,
    #[serde(default)]
    pub breakpoints: Option<BTreeMap<String, f64>>,
    /// Content sizes for leaves without a rect, by node id.
    #[serde(default)]
    pub measured: HashMap<String, MeasuredSize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    /// Placed by its rect, relative to its parent.
    Absolute,
    /// Placed by its parent's flow rule.
    Flow,
    /// In normal block flow.
    Static,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub id: String,
    /// `None` for the page's direct children.
    pub parent_id: Option<String>,
    /// Border box, relative to the page's top-left corner.
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// Offset from the parent's top-left corner.
    pub local_x: f64,
    pub local_y: f64,
    pub placement: Placement,
    /// The size depends on content the solver cannot see (a leaf without a rect).
    pub content_sized: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageLayout {
    pub width: f64,
    pub height: f64,
    pub viewport_width: f64,
    /// Every laid-out node, in document (and paint) order: a parent before its children.
    pub frames: Vec<Frame>,
    pub warnings: Vec<Warning>,
    /// Content-sized leaves that had no entry in `measured`, laid out as zero-sized.
    pub unmeasured: Vec<String>,
}

/// Errors in the request itself (not in the document, which only produces warnings).
pub fn solve(request: &SolveRequest) -> Result<PageLayout, String> {
    let width = request.width;
    if !width.is_finite() || width < 0.0 {
        return Err(format!("width must be a finite, non-negative number (got {width})."));
    }
    let viewport = request.viewport_width.unwrap_or(width);
    if !viewport.is_finite() || viewport < 0.0 {
        return Err(format!(
            "viewportWidth must be a finite, non-negative number (got {viewport})."
        ));
    }
    for (id, size) in &request.measured {
        if !(size.width.is_finite() && size.height.is_finite() && size.width >= 0.0 && size.height >= 0.0) {
            return Err(format!("measured size for \"{id}\" must be finite and non-negative."));
        }
    }
    let breakpoints = Breakpoints::new(request.breakpoints.as_ref())?;

    let tree = match read_page(&request.document, &request.page_id, &breakpoints) {
        Ok(tree) => tree,
        Err(warning) => {
            return Ok(PageLayout {
                width,
                height: 0.0,
                viewport_width: viewport,
                frames: Vec::new(),
                warnings: vec![warning],
                unmeasured: Vec::new(),
            })
        }
    };

    let mut builder = Builder {
        taffy: TaffyTree::new(),
        entries: Vec::new(),
        viewport,
        measured: &request.measured,
        unmeasured: Vec::new(),
    };
    builder.taffy.disable_rounding();
    let mut children = Vec::with_capacity(tree.children.len());
    for child in &tree.children {
        children.push(builder.add(child, None, false)?);
    }
    let root_style = Style {
        display: Display::Block,
        size: Size {
            width: length(width as f32),
            height: auto(),
        },
        min_size: Size {
            width: auto(),
            height: min_height(containment_height(&tree.children, viewport)),
        },
        ..Style::default()
    };
    let root = builder
        .taffy
        .new_with_children(root_style, &children)
        .map_err(|e| e.to_string())?;

    builder
        .taffy
        .compute_layout_with_measure(
            root,
            Size {
                width: AvailableSpace::Definite(width as f32),
                height: AvailableSpace::MaxContent,
            },
            |inputs, _node, context, style| {
                taffy::compute_leaf_layout(
                    inputs,
                    style,
                    |_, _| 0.0,
                    |known, _available| match context {
                        Some(content) => Size {
                            width: known.width.unwrap_or(content.width),
                            height: known.height.unwrap_or(content.height),
                        },
                        None => Size::ZERO,
                    },
                )
            },
        )
        .map_err(|e| e.to_string())?;

    let mut frames: Vec<Frame> = Vec::with_capacity(builder.entries.len());
    for entry in &builder.entries {
        let layout = builder.taffy.layout(entry.node).map_err(|e| e.to_string())?;
        let (origin_x, origin_y) = entry.parent.map_or((0.0, 0.0), |p| (frames[p].x, frames[p].y));
        let local_x = f64::from(layout.location.x);
        let local_y = f64::from(layout.location.y);
        frames.push(Frame {
            id: entry.id.clone(),
            parent_id: entry.parent.map(|p| frames[p].id.clone()),
            x: origin_x + local_x,
            y: origin_y + local_y,
            width: f64::from(layout.size.width),
            height: f64::from(layout.size.height),
            local_x,
            local_y,
            placement: entry.placement,
            content_sized: entry.content_sized,
        });
    }
    for frame in &mut frames {
        for value in [
            &mut frame.x,
            &mut frame.y,
            &mut frame.width,
            &mut frame.height,
            &mut frame.local_x,
            &mut frame.local_y,
        ] {
            *value = tidy(*value);
        }
    }

    let height = tidy(f64::from(
        builder.taffy.layout(root).map_err(|e| e.to_string())?.size.height,
    ));
    Ok(PageLayout {
        width,
        height,
        viewport_width: viewport,
        frames,
        warnings: tree.warnings,
        unmeasured: builder.unmeasured,
    })
}

/// Taffy works in f32; trims the noise that adds (0.1 -> 0.10000000149).
fn tidy(value: f64) -> f64 {
    let rounded = (value * 10_000.0).round() / 10_000.0;
    if rounded == 0.0 {
        0.0
    } else {
        rounded
    }
}

fn min_height(value: Option<f64>) -> LengthPercentageAuto {
    value.map_or_else(auto, |h| length(h as f32))
}

struct Entry {
    id: String,
    parent: Option<usize>,
    node: NodeId,
    placement: Placement,
    content_sized: bool,
}

/// A leaf's content size, for Taffy's measure callback.
#[derive(Clone, Copy)]
struct Content {
    width: f32,
    height: f32,
}

struct Builder<'a> {
    taffy: TaffyTree<Content>,
    entries: Vec<Entry>,
    viewport: f64,
    measured: &'a HashMap<String, MeasuredSize>,
    unmeasured: Vec<String>,
}

impl Builder<'_> {
    fn add(&mut self, node: &TreeNode, parent: Option<usize>, parent_flows: bool) -> Result<NodeId, String> {
        let rect = effective(&node.rects, self.viewport, |r| r.min_width).copied();
        let flow = node.is_flow().then(|| {
            effective(&node.flow, self.viewport, |r| r.min_width)
                .copied()
                .unwrap_or(FlowRule::DEFAULT)
        });

        let mut style = Style {
            display: if flow.is_some() { Display::Flex } else { Display::Block },
            ..Style::default()
        };
        let placement = if parent_flows {
            Placement::Flow
        } else if rect.is_some() {
            Placement::Absolute
        } else {
            Placement::Static
        };
        if let Some(r) = rect {
            style.size.width = length(r.width as f32);
            // A flow container's rect height is a minimum, so it grows to fit its children.
            if flow.is_some() {
                style.min_size.height = length(r.height as f32);
            } else {
                style.size.height = length(r.height as f32);
            }
            match placement {
                Placement::Flow => {
                    style.flex_grow = 0.0;
                    style.flex_shrink = 0.0;
                }
                _ => {
                    style.position = Position::Absolute;
                    style.inset = Rect {
                        left: length(r.x as f32),
                        top: length(r.y as f32),
                        right: auto(),
                        bottom: auto(),
                    };
                }
            }
        }
        if let Some(rule) = flow {
            apply_flow(&mut style, &rule);
        } else if !node.is_leaf() {
            if let Some(h) = containment_height(&node.children, self.viewport) {
                style.min_size.height = length(h as f32);
            }
        }

        let content_sized = node.is_leaf() && rect.is_none();
        let index = self.entries.len();
        let taffy_node = if content_sized {
            let content = match self.measured.get(&node.id) {
                Some(size) => Content {
                    width: size.width as f32,
                    height: size.height as f32,
                },
                None => {
                    self.unmeasured.push(node.id.clone());
                    Content {
                        width: 0.0,
                        height: 0.0,
                    }
                }
            };
            self.taffy.new_leaf_with_context(style, content)
        } else {
            self.taffy.new_leaf(style)
        }
        .map_err(|e| e.to_string())?;
        self.entries.push(Entry {
            id: node.id.clone(),
            parent,
            node: taffy_node,
            placement,
            content_sized,
        });

        let mut children = Vec::with_capacity(node.children.len());
        for child in &node.children {
            children.push(self.add(child, Some(index), flow.is_some())?);
        }
        if !children.is_empty() {
            self.taffy
                .set_children(taffy_node, &children)
                .map_err(|e| e.to_string())?;
        }
        Ok(taffy_node)
    }
}

fn apply_flow(style: &mut Style, rule: &FlowRule) {
    style.flex_direction = match rule.direction {
        Direction::Row => FlexDirection::Row,
        Direction::Column => FlexDirection::Column,
    };
    style.flex_wrap = if rule.wrap { FlexWrap::Wrap } else { FlexWrap::NoWrap };
    let gap = length(rule.gap as f32);
    style.gap = Size {
        width: gap,
        height: gap,
    };
    let padding = length(rule.padding as f32);
    style.padding = Rect {
        left: padding,
        right: padding,
        top: padding,
        bottom: padding,
    };
    style.align_items = match rule.align {
        Align::Start => AlignItems::FLEX_START,
        Align::Center => AlignItems::CENTER,
        Align::End => AlignItems::FLEX_END,
        Align::Stretch => AlignItems::STRETCH,
    };
    style.justify_content = match rule.justify {
        Justify::Start => JustifyContent::FLEX_START,
        Justify::Center => JustifyContent::CENTER,
        Justify::End => JustifyContent::FLEX_END,
        Justify::SpaceBetween => JustifyContent::SPACE_BETWEEN,
    };
    style.align_content = AlignContent::FLEX_START;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(nodes: Value) -> Value {
        json!({ "pages": { "home": { "id": "home", "route": "/", "title": "Home" } }, "nodes": nodes })
    }

    fn solve_at(doc: Value, width: f64) -> PageLayout {
        solve(&SolveRequest {
            document: doc,
            page_id: "home".into(),
            width,
            viewport_width: None,
            breakpoints: None,
            measured: HashMap::new(),
        })
        .unwrap()
    }

    fn frame<'a>(layout: &'a PageLayout, id: &str) -> &'a Frame {
        layout
            .frames
            .iter()
            .find(|f| f.id == id)
            .unwrap_or_else(|| panic!("no frame for {id}"))
    }

    fn rect(bp: &str, x: f64, y: f64, w: f64, h: f64) -> Value {
        json!({ "breakpoint": bp, "x": x, "y": y, "width": w, "height": h })
    }

    #[test]
    fn positions_rects_per_breakpoint_and_contains_them() {
        let doc = page(json!({
            "card": { "id": "card", "type": "container", "parentId": "home",
                      "layout": [rect("base", 10.0, 20.0, 300.0, 100.0), rect("md", 40.0, 60.0, 500.0, 200.0)] },
            "title": { "id": "title", "type": "heading", "parentId": "card", "layout": [rect("base", 5.0, 5.0, 50.0, 10.5)] },
        }));
        let narrow = solve_at(doc.clone(), 375.0);
        assert_eq!((frame(&narrow, "card").x, frame(&narrow, "card").y), (10.0, 20.0));
        assert_eq!((frame(&narrow, "title").x, frame(&narrow, "title").y), (15.0, 25.0));
        assert_eq!(frame(&narrow, "title").parent_id.as_deref(), Some("card"));
        assert_eq!(frame(&narrow, "title").placement, Placement::Absolute);
        // The page is tall enough to contain the card: 20 + 100.
        assert_eq!(narrow.height, 120.0);

        let wide = solve_at(doc, 1024.0);
        let card = frame(&wide, "card");
        assert_eq!((card.x, card.y, card.width, card.height), (40.0, 60.0, 500.0, 200.0));
        assert_eq!(wide.height, 260.0);
    }

    #[test]
    fn a_container_grows_to_contain_children_beyond_its_rect() {
        let doc = page(json!({
            "box": { "id": "box", "type": "container", "parentId": "home", "layout": [rect("base", 0.0, 0.0, 100.0, 50.0)] },
            "deep": { "id": "deep", "type": "container", "parentId": "box", "layout": [rect("base", 0.0, 70.0, 10.0, 10.2)] },
        }));
        let layout = solve_at(doc, 800.0);
        // min-height: ceil(70 + 10.2) beats height: 50, like CSS.
        assert_eq!(frame(&layout, "box").height, 81.0);
        // The page's containment only sees the box's rect.
        assert_eq!(layout.height, 50.0);
    }

    #[test]
    fn static_children_stack_and_take_the_parent_width() {
        let doc = page(json!({
            "a": { "id": "a", "type": "section", "parentId": "home", "order": 0 },
            "a1": { "id": "a1", "type": "container", "parentId": "a", "layout": [rect("base", 0.0, 0.0, 10.0, 40.0)] },
            "b": { "id": "b", "type": "section", "parentId": "home", "order": 1 },
            "t": { "id": "t", "type": "text", "parentId": "b" },
        }));
        let mut request = SolveRequest {
            document: doc,
            page_id: "home".into(),
            width: 600.0,
            viewport_width: None,
            breakpoints: None,
            measured: HashMap::new(),
        };
        let layout = solve(&request).unwrap();
        let a = frame(&layout, "a");
        assert_eq!(
            (a.y, a.width, a.height, a.placement),
            (0.0, 600.0, 40.0, Placement::Static)
        );
        assert_eq!(frame(&layout, "b").y, 40.0);
        assert!(frame(&layout, "t").content_sized);
        assert_eq!(layout.unmeasured, vec!["t".to_owned()]);

        request.measured.insert(
            "t".into(),
            MeasuredSize {
                width: 200.0,
                height: 24.0,
            },
        );
        let measured = solve(&request).unwrap();
        // A block-level paragraph stretches to its container's width; its height is the measured one.
        let t = frame(&measured, "t");
        assert_eq!((t.width, t.height), (600.0, 24.0));
        assert_eq!(measured.height, 64.0);
        assert!(measured.unmeasured.is_empty());
    }

    #[test]
    fn a_row_flow_places_children_by_gap_and_padding_ignoring_their_x_y() {
        let doc = page(json!({
            "row": { "id": "row", "type": "container", "parentId": "home",
                     "layout": [rect("base", 10.0, 10.0, 400.0, 50.0)],
                     "flow": [{ "breakpoint": "base", "direction": "row", "gap": 10, "padding": 20, "align": "center" }] },
            "a": { "id": "a", "type": "container", "parentId": "row", "order": 0, "layout": [rect("base", 999.0, 999.0, 100.0, 40.0)] },
            "b": { "id": "b", "type": "container", "parentId": "row", "order": 1, "layout": [rect("base", 0.0, 0.0, 50.0, 80.0)] },
        }));
        let layout = solve_at(doc, 800.0);
        let row = frame(&layout, "row");
        // Grows past its 50px rect height: 20 + 80 + 20.
        assert_eq!((row.width, row.height), (400.0, 120.0));
        let a = frame(&layout, "a");
        assert_eq!((a.local_x, a.local_y, a.placement), (20.0, 40.0, Placement::Flow));
        assert_eq!((a.x, a.y), (30.0, 50.0));
        let b = frame(&layout, "b");
        assert_eq!((b.local_x, b.local_y), (130.0, 20.0));
    }

    #[test]
    fn flow_rules_change_by_breakpoint_and_wrap() {
        let item = |id: &str, order: u32| json!({ "id": id, "type": "container", "parentId": "grid", "order": order, "layout": [rect("base", 0.0, 0.0, 150.0, 100.0)] });
        let doc = page(json!({
            "grid": { "id": "grid", "type": "section", "parentId": "home",
                      "flow": [
                          { "breakpoint": "base", "direction": "column", "gap": 12 },
                          { "breakpoint": "md", "direction": "row", "gap": 12, "wrap": true, "justify": "center" },
                      ] },
            "a": item("a", 0), "b": item("b", 1), "c": item("c", 2),
        }));
        let mobile = solve_at(doc.clone(), 375.0);
        assert_eq!(frame(&mobile, "c").local_y, 224.0);
        assert_eq!(frame(&mobile, "grid").height, 324.0);

        // 800px fits four 150px items with 12px gaps... but there are three: one centred line of 474px.
        let tablet = solve_at(doc.clone(), 800.0);
        assert_eq!(frame(&tablet, "a").local_x, 163.0);
        assert_eq!(frame(&tablet, "c").local_x, 487.0);
        assert_eq!(frame(&tablet, "grid").height, 100.0);

        // 320px of page at an md viewport: two per line, so c wraps onto a second line.
        let mut request = SolveRequest {
            document: doc,
            page_id: "home".into(),
            width: 320.0,
            viewport_width: Some(800.0),
            breakpoints: None,
            measured: HashMap::new(),
        };
        let wrapped = solve(&request).unwrap();
        assert_eq!(
            (frame(&wrapped, "c").local_x, frame(&wrapped, "c").local_y),
            (85.0, 112.0)
        );
        assert_eq!(frame(&wrapped, "grid").height, 212.0);

        request.breakpoints = Some([("md".to_owned(), 900.0)].into());
        let custom = solve(&request).unwrap();
        assert_eq!(
            frame(&custom, "c").local_y,
            224.0,
            "md now starts at 900px, so the column rule applies"
        );
    }

    #[test]
    fn stretch_fills_the_cross_axis_for_items_without_a_size() {
        let doc = page(json!({
            "col": { "id": "col", "type": "container", "parentId": "home",
                     "flow": [{ "breakpoint": "base", "direction": "column", "padding": 16 }] },
            "inner": { "id": "inner", "type": "container", "parentId": "col" },
            "fixed": { "id": "fixed", "type": "container", "parentId": "inner", "layout": [rect("base", 0.0, 0.0, 10.0, 30.0)] },
        }));
        let layout = solve_at(doc, 500.0);
        let inner = frame(&layout, "inner");
        assert_eq!((inner.width, inner.height), (468.0, 30.0));
        assert_eq!(frame(&layout, "col").height, 62.0);
    }

    #[test]
    fn bad_options_are_errors_and_bad_data_is_warnings() {
        let mut request = SolveRequest {
            document: page(json!({ "n": { "id": "n", "type": "container", "parentId": "home", "layout": "oops" } })),
            page_id: "home".into(),
            width: f64::NAN,
            viewport_width: None,
            breakpoints: None,
            measured: HashMap::new(),
        };
        assert!(solve(&request).is_err());
        request.width = 100.0;
        let layout = solve(&request).unwrap();
        assert_eq!(layout.warnings[0].code, "invalid-layout");
        request.page_id = "missing".into();
        assert_eq!(solve(&request).unwrap().warnings[0].code, "missing-page");
    }
}
