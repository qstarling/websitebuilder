//! Editor geometry on solved frames: hit testing and snapping.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct Box2 {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Box2 {
    fn contains(&self, x: f64, y: f64) -> bool {
        self.width > 0.0
            && self.height > 0.0
            && x >= self.x
            && x < self.x + self.width
            && y >= self.y
            && y < self.y + self.height
    }

    /// Start, centre and end along an axis.
    fn lines(&self, axis: Axis) -> [f64; 3] {
        let (start, size) = match axis {
            Axis::X => (self.x, self.width),
            Axis::Y => (self.y, self.height),
        };
        [start, start + size / 2.0, start + size]
    }

    /// Start and end across an axis (the extent of a guide drawn along it).
    fn span(&self, axis: Axis) -> (f64, f64) {
        match axis {
            Axis::X => (self.y, self.y + self.height),
            Axis::Y => (self.x, self.x + self.width),
        }
    }
}

/// The topmost box under the point, given boxes in paint order (later paints on top).
/// Empty boxes are never hit; the right and bottom edges are outside.
pub fn hit_test(boxes: &[Box2], x: f64, y: f64) -> Option<usize> {
    boxes.iter().rposition(|b| b.contains(x, y))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Axis {
    /// A vertical guide at an x position.
    X,
    /// A horizontal guide at a y position.
    Y,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Guide {
    pub axis: Axis,
    /// Where the guide is: an x for `x` guides, a y for `y` guides.
    pub at: f64,
    /// Extent along the guide, covering the moved box and every box it lines up with.
    pub from: f64,
    pub to: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Snap {
    /// The moved box after snapping.
    #[serde(rename = "box")]
    pub snapped: Box2,
    pub dx: f64,
    pub dy: f64,
    pub guides: Vec<Guide>,
}

/// Lines that count as aligned after snapping, to absorb float noise.
const ALIGNED: f64 = 1e-3;

/// Moves `moving` by the smallest offset, per axis, that lines one of its edges or its
/// centre up with an edge or centre of a target, if that offset is within `threshold`.
/// Returns the guides to draw for every alignment that holds afterwards.
pub fn snap(moving: Box2, targets: &[Box2], threshold: f64) -> Snap {
    let dx = best_offset(moving, targets, Axis::X, threshold);
    let dy = best_offset(moving, targets, Axis::Y, threshold);
    let snapped = Box2 {
        x: moving.x + dx,
        y: moving.y + dy,
        ..moving
    };
    let mut guides = guides_for(snapped, targets, Axis::X);
    guides.extend(guides_for(snapped, targets, Axis::Y));
    Snap {
        snapped,
        dx,
        dy,
        guides,
    }
}

fn best_offset(moving: Box2, targets: &[Box2], axis: Axis, threshold: f64) -> f64 {
    let mut best: Option<f64> = None;
    for target in targets {
        for line in target.lines(axis) {
            for own in moving.lines(axis) {
                let offset = line - own;
                if offset.abs() <= threshold && best.is_none_or(|b| offset.abs() < b.abs()) {
                    best = Some(offset);
                }
            }
        }
    }
    best.unwrap_or(0.0)
}

fn guides_for(snapped: Box2, targets: &[Box2], axis: Axis) -> Vec<Guide> {
    let mut guides: Vec<Guide> = Vec::new();
    for target in targets {
        for line in target.lines(axis) {
            if !snapped.lines(axis).iter().any(|own| (own - line).abs() <= ALIGNED) {
                continue;
            }
            let (a_from, a_to) = snapped.span(axis);
            let (b_from, b_to) = target.span(axis);
            let (from, to) = (a_from.min(b_from), a_to.max(b_to));
            match guides.iter_mut().find(|g| (g.at - line).abs() <= ALIGNED) {
                Some(guide) => {
                    guide.from = guide.from.min(from);
                    guide.to = guide.to.max(to);
                }
                None => guides.push(Guide {
                    axis,
                    at: line,
                    from,
                    to,
                }),
            }
        }
    }
    guides.sort_by(|a, b| a.at.total_cmp(&b.at));
    guides
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn b(x: f64, y: f64, width: f64, height: f64) -> Box2 {
        Box2 { x, y, width, height }
    }

    #[test]
    fn hit_test_picks_the_last_box_under_the_point() {
        let boxes = [
            b(0.0, 0.0, 100.0, 100.0),
            b(10.0, 10.0, 20.0, 20.0),
            b(15.0, 15.0, 0.0, 0.0),
        ];
        assert_eq!(hit_test(&boxes, 15.0, 15.0), Some(1));
        assert_eq!(hit_test(&boxes, 50.0, 50.0), Some(0));
        assert_eq!(hit_test(&boxes, 100.0, 50.0), None, "the right edge is outside");
        assert_eq!(hit_test(&boxes, -1.0, 0.0), None);
    }

    #[test]
    fn snaps_to_the_nearest_line_within_the_threshold() {
        let target = b(100.0, 100.0, 100.0, 50.0);
        // Left edge 4px right of the target's left edge; top 3px below its bottom.
        let result = snap(b(104.0, 153.0, 40.0, 20.0), &[target], 6.0);
        assert_eq!((result.dx, result.dy), (-4.0, -3.0));
        assert_eq!(result.snapped, b(100.0, 150.0, 40.0, 20.0));
        assert_eq!(
            result.guides,
            vec![
                Guide {
                    axis: Axis::X,
                    at: 100.0,
                    from: 100.0,
                    to: 170.0
                },
                Guide {
                    axis: Axis::Y,
                    at: 150.0,
                    from: 100.0,
                    to: 200.0
                },
            ]
        );
    }

    #[test]
    fn centres_snap_and_far_lines_do_not() {
        let target = b(0.0, 0.0, 200.0, 200.0);
        let result = snap(b(78.0, 500.0, 40.0, 40.0), &[target], 5.0);
        // Centre 98 -> 100.
        assert_eq!((result.dx, result.dy), (2.0, 0.0));
        assert_eq!(result.guides.len(), 1);
        assert_eq!(result.guides[0].at, 100.0);
    }

    #[test]
    fn guides_merge_across_targets_on_the_same_line() {
        let targets = [b(0.0, 0.0, 10.0, 10.0), b(0.0, 100.0, 10.0, 10.0)];
        let result = snap(b(1.0, 50.0, 10.0, 10.0), &targets, 2.0);
        let x_guides: Vec<_> = result.guides.iter().filter(|g| g.axis == Axis::X).collect();
        assert_eq!(x_guides.len(), 3, "same width, so left, centre and right all line up");
        assert_eq!((x_guides[0].from, x_guides[0].to), (0.0, 110.0));
    }
}
