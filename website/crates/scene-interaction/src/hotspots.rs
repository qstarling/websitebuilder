//! Hotspots on screen: where each one projects to, whether the camera can see it, the view that
//! frames it, and an order to read them in.
//!
//! Visibility here is only what is cheap every frame: inside the view, in front of the camera,
//! and facing it (by the hotspot's optional `normal`). Whether the model itself hides a hotspot
//! is checked by the page against a depth buffer once the camera settles, using `depth`.

use crate::parse::Json;

use crate::camera::{Bounds, CameraState, Projection, ResolvedLimits, View, Viewport};
use crate::check_vec3;
use crate::json::{object, Reader, ToJson};
use crate::math::{
    dot, multiply, normalize, orthographic_matrix, perspective_matrix, spherical_angles, spherical_direction, sub,
    transform_point, view_matrix, Mat4, Vec3,
};

#[derive(Debug, Clone)]
pub struct HotspotIn {
    pub id: String,
    pub position: Vec3,
    pub normal: Option<Vec3>,
}

impl HotspotIn {
    pub fn check(&self) -> Result<(), String> {
        check_vec3("hotspot.position", self.position)?;
        if let Some(normal) = self.normal {
            check_vec3("hotspot.normal", normal)?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProjectedHotspot {
    pub id: String,
    /// CSS pixels from the viewport's top left.
    pub x: f64,
    pub y: f64,
    /// 0 at the near plane to 1 at the far one, as the depth buffer stores it.
    pub depth: f64,
    pub in_frustum: bool,
    /// The hotspot's normal points toward the camera (always true without a normal).
    pub facing: bool,
}

impl HotspotIn {
    pub fn read(value: &Json, path: &str) -> Result<Self, String> {
        let r = Reader::new(value, path)?;
        Ok(HotspotIn {
            id: r.str("id")?.to_owned(),
            position: r.vec3("position")?,
            normal: r.opt_vec3("normal")?,
        })
    }
}

impl ToJson for ProjectedHotspot {
    fn write(&self, out: &mut String) {
        object(out)
            .field("id", &self.id)
            .field("x", &self.x)
            .field("y", &self.y)
            .field("depth", &self.depth)
            .field("inFrustum", &self.in_frustum)
            .field("facing", &self.facing)
            .end();
    }
}

/// The matrix from world space to clip space, as three's `camera.projectionMatrix · camera.matrixWorldInverse`.
pub fn view_projection(state: &CameraState, viewport: &Viewport) -> Mat4 {
    let camera = state.camera();
    let aspect = viewport.aspect();
    let projection = match camera.projection {
        Projection::Perspective => perspective_matrix(camera.fov, aspect, camera.near, camera.far),
        Projection::Orthographic => orthographic_matrix(camera.height, aspect, camera.zoom, camera.near, camera.far),
    };
    multiply(&projection, &view_matrix(camera.position, camera.target, camera.up))
}

pub fn project(state: &CameraState, viewport: &Viewport, hotspots: &[HotspotIn]) -> Vec<ProjectedHotspot> {
    let matrix = view_projection(state, viewport);
    let eye = state.eye();
    let view_dir = spherical_direction(state.azimuth, state.polar);
    hotspots
        .iter()
        .map(|hotspot| project_one(&matrix, eye, view_dir, state.projection, viewport, hotspot))
        .collect()
}

fn project_one(
    matrix: &Mat4,
    eye: Vec3,
    view_dir: Vec3,
    projection: Projection,
    viewport: &Viewport,
    hotspot: &HotspotIn,
) -> ProjectedHotspot {
    let [cx, cy, cz, w] = transform_point(matrix, hotspot.position);
    let facing = match hotspot.normal.and_then(normalize) {
        None => true,
        Some(normal) => {
            // An orthographic camera looks the same way at every point.
            let toward = match projection {
                Projection::Perspective => sub(eye, hotspot.position),
                Projection::Orthographic => view_dir,
            };
            dot(normal, toward) > 0.0
        }
    };
    if w <= 1e-12 {
        // Behind the camera: there is no point on screen to report.
        return ProjectedHotspot {
            id: hotspot.id.clone(),
            x: -1.0,
            y: -1.0,
            depth: 1.0,
            in_frustum: false,
            facing,
        };
    }
    let (nx, ny, nz) = (cx / w, cy / w, cz / w);
    let inside = |v: f64| (-1.0..=1.0).contains(&v);
    ProjectedHotspot {
        id: hotspot.id.clone(),
        x: (nx + 1.0) / 2.0 * viewport.w,
        y: (1.0 - ny) / 2.0 * viewport.h,
        depth: (nz + 1.0) / 2.0,
        in_frustum: inside(nx) && inside(ny) && inside(nz),
        facing,
    }
}

/// The ids top to bottom, then left to right within a row. Hotspots within 5% of the view's height
/// of each other share a row, and ties keep their authored order. Those not in view come last, in
/// authored order. For the editor's "Sort hotspots in reading order"; the page never reorders.
pub fn reading_order(state: &CameraState, viewport: &Viewport, hotspots: &[HotspotIn]) -> Vec<String> {
    let projected = project(state, viewport, hotspots);
    // Indices into `projected`, which is in authored order, so comparing them breaks ties.
    let (mut seen, hidden): (Vec<usize>, Vec<usize>) = (0..projected.len()).partition(|&i| projected[i].in_frustum);
    insertion_sort(&mut seen, |&a, &b| projected[a].y < projected[b].y);
    let row_gap = viewport.h * 0.05;
    let mut rows: Vec<Vec<usize>> = Vec::new();
    for i in seen {
        match rows.last_mut() {
            Some(row) if projected[i].y - projected[row[0]].y <= row_gap => row.push(i),
            _ => rows.push(vec![i]),
        }
    }
    for row in &mut rows {
        insertion_sort(row, |&a, &b| {
            let (xa, xb) = (projected[a].x, projected[b].x);
            xa < xb || (xa == xb && a < b)
        });
    }
    rows.into_iter()
        .flatten()
        .chain(hidden)
        .map(|i| projected[i].id.clone())
        .collect()
}

/// Sorts by `before`, keeping items it does not order in their order. A handful of hotspots needs nothing faster,
/// and the standard library's sorts add several KB to the module.
fn insertion_sort(items: &mut [usize], before: impl Fn(&usize, &usize) -> bool) {
    for i in 1..items.len() {
        let mut j = i;
        while j > 0 && before(&items[j], &items[j - 1]) {
            items.swap(j, j - 1);
            j -= 1;
        }
    }
}

/// The view that looks at a hotspot: along its normal when it has one, from the side of the model it is on
/// otherwise, at the current distance, within the limits. With panning off, the target stays and the camera turns
/// toward the hotspot instead.
pub fn frame_hotspot(
    state: &CameraState,
    position: Vec3,
    normal: Option<Vec3>,
    limits: &ResolvedLimits,
    bounds: &Bounds,
) -> Result<View, String> {
    check_vec3("position", position)?;
    if let Some(normal) = normal {
        check_vec3("normal", normal)?;
    }
    let current = spherical_direction(state.azimuth, state.polar);
    let normal = normal.and_then(normalize);
    let (target, direction) = if limits.pan {
        let outward = normal.or_else(|| normalize(sub(position, bounds.center())));
        (bounds.grown(1.5).clamp(position), outward.unwrap_or(current))
    } else {
        let toward = normal.or_else(|| normalize(sub(position, state.target)));
        (state.target, toward.unwrap_or(current))
    };
    let (azimuth, polar) = spherical_angles(direction).unwrap_or((state.azimuth, state.polar));
    Ok(View {
        azimuth: limits.clamp_azimuth(azimuth),
        polar: limits.clamp_polar(polar),
        distance: limits.clamp_distance(state.distance()),
        target,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::add;
    use crate::step::tests::cube_state;

    const VIEW: Viewport = Viewport { w: 400.0, h: 300.0 };

    fn hotspot(id: &str, position: Vec3, normal: Option<Vec3>) -> HotspotIn {
        HotspotIn {
            id: id.into(),
            position,
            normal,
        }
    }

    /// The camera straight in front of the origin on +Z at distance 5, looking at it.
    fn front_state(projection: Projection) -> CameraState {
        let mut state = cube_state("{}");
        state.projection = projection;
        state.azimuth = 0.0;
        state.polar = 90.0;
        state.radius = 5.0;
        state.fov = 90.0;
        state.zoom = 1.0;
        state.height = 4.0;
        state
    }

    #[test]
    fn projects_like_hand_computed_matrices() {
        let state = front_state(Projection::Perspective);
        // fov 90: tan(45°) = 1, so at distance 5 the view is 10 tall and 10·4/3 wide.
        let [centre, right, up] = [[0.0, 0.0, 0.0], [5.0 * 4.0 / 3.0 / 2.0, 0.0, 0.0], [0.0, 2.5, 0.0]];
        let projected = project(
            &state,
            &VIEW,
            &[
                hotspot("c", centre, None),
                hotspot("r", right, None),
                hotspot("u", up, None),
            ],
        );
        assert!((projected[0].x - 200.0).abs() < 1e-9 && (projected[0].y - 150.0).abs() < 1e-9);
        assert!((projected[1].x - 300.0).abs() < 1e-9, "{}", projected[1].x);
        assert!((projected[2].y - 75.0).abs() < 1e-9);
        // Depth from the camera's near and far, as OpenGL writes it.
        let camera = state.camera();
        let (n, f, z) = (camera.near, camera.far, 5.0);
        let expected = ((f + n) / (f - n) - 2.0 * f * n / ((f - n) * z) + 1.0) / 2.0;
        assert!((projected[0].depth - expected).abs() < 1e-9);
        assert!(projected.iter().all(|h| h.in_frustum && h.facing));

        let ortho = front_state(Projection::Orthographic);
        // Height 4 at zoom 1: y = 1 is a quarter of the way down from the centre to the top.
        let projected = project(
            &ortho,
            &VIEW,
            &[
                hotspot("u", [0.0, 1.0, 0.0], None),
                hotspot("r", [2.0 * 4.0 / 3.0, 0.0, 3.0], None),
            ],
        );
        assert!((projected[0].y - 75.0).abs() < 1e-9);
        assert!((projected[1].x - 400.0).abs() < 1e-9);
    }

    #[test]
    fn behind_the_camera_and_facing_away() {
        let state = front_state(Projection::Perspective);
        let projected = project(
            &state,
            &VIEW,
            &[
                hotspot("behind", [0.0, 0.0, 9.0], None),
                hotspot("towards", [0.0, 0.0, 1.0], Some([0.0, 0.0, 1.0])),
                hotspot("away", [0.0, 0.0, -1.0], Some([0.0, 0.0, -1.0])),
                hotspot("aside", [-3.0, 0.0, 0.0], Some([1.0, 0.0, 0.0])),
                hotspot("outside", [100.0, 0.0, 0.0], None),
            ],
        );
        assert!(!projected[0].in_frustum);
        assert!(projected[1].facing && !projected[2].facing);
        // Perspective sees the side of a box it is off-centre from; orthographic does not.
        assert!(projected[3].facing);
        let ortho = project(
            &front_state(Projection::Orthographic),
            &VIEW,
            &[hotspot("aside", [-3.0, 0.0, 0.0], Some([1.0, 0.0, 0.0]))],
        );
        assert!(!ortho[0].facing);
        assert!(!projected[4].in_frustum);
    }

    #[test]
    fn reading_order_reads_rows_and_keeps_ties_authored() {
        let state = front_state(Projection::Perspective);
        let hotspots = [
            hotspot("bottom", [0.0, -2.0, 0.0], None),
            hotspot("top-right", [2.0, 2.0, 0.0], None),
            hotspot("top-left", [-2.0, 2.05, 0.0], None),
            hotspot("same-a", [0.0, 0.0, 0.0], None),
            hotspot("off", [0.0, 0.0, 20.0], None),
            hotspot("same-b", [0.0, 0.0, 0.0], None),
        ];
        assert_eq!(
            reading_order(&state, &VIEW, &hotspots),
            ["top-left", "top-right", "same-a", "same-b", "bottom", "off"]
        );
    }

    #[test]
    fn framing_a_hotspot_looks_along_its_normal_within_limits() {
        let state = cube_state("{}");
        let view = frame_hotspot(
            &state,
            [1.0, 0.0, 0.0],
            Some([1.0, 0.0, 0.0]),
            &state.limits,
            &state.bounds,
        )
        .unwrap();
        assert!((view.azimuth - 90.0).abs() < 1e-9 && (view.polar - 90.0).abs() < 1e-9);
        assert_eq!(view.target, [1.0, 0.0, 0.0]);
        // No normal: from the side of the model the hotspot is on.
        let view = frame_hotspot(&state, [0.0, 0.0, -1.0], None, &state.limits, &state.bounds).unwrap();
        assert!((view.azimuth.abs() - 180.0).abs() < 1e-9);

        let limited =
            cube_state(r#"{"maxPolar": 90, "minAzimuth": -30, "maxAzimuth": 30, "pan": false, "maxDistance": 3}"#);
        let view = frame_hotspot(
            &limited,
            [0.0, -1.0, 0.0],
            Some([0.3, -1.0, 0.1]),
            &limited.limits,
            &limited.bounds,
        )
        .unwrap();
        assert_eq!(view.polar, 90.0);
        assert!(view.azimuth.abs() <= 30.0);
        assert!(view.distance <= 3.0);
        assert_eq!(view.target, limited.target);
        let away = add(limited.target, [0.0, 0.0, 1.0]);
        let view = frame_hotspot(&limited, away, None, &limited.limits, &limited.bounds).unwrap();
        assert!(view.azimuth.abs() < 1e-9);
    }
}
