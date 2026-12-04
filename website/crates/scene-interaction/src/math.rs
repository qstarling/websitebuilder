//! Vectors and the two camera matrices, written to match three.js (`Matrix4.lookAt`,
//! `makePerspective`, `makeOrthographic`) so that a point projects to the same pixel here as in
//! the WebGL canvas. Matrices are row-major `[[f64; 4]; 4]`, applied to column vectors.

pub type Vec3 = [f64; 3];
pub type Mat4 = [[f64; 4]; 4];

pub fn add(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

pub fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

pub fn scale(a: Vec3, s: f64) -> Vec3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

pub fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

pub fn length(a: Vec3) -> f64 {
    dot(a, a).sqrt()
}

/// `a` scaled to length 1, or `None` when it is too short to have a direction.
pub fn normalize(a: Vec3) -> Option<Vec3> {
    let len = length(a);
    (len > 1e-12 && len.is_finite()).then(|| scale(a, 1.0 / len))
}

/// `value` limited to `[min, max]`. Unlike `f64::clamp` it cannot panic, and that panic's message formats floats,
/// which alone added about 20 KB to the module.
pub fn clamp(value: f64, min: f64, max: f64) -> f64 {
    value.max(min).min(max)
}

pub fn lerp(a: Vec3, b: Vec3, t: f64) -> Vec3 {
    add(a, scale(sub(b, a), t))
}

/// The unit offset from the target to the camera for an azimuth and polar angle in degrees,
/// as three's `Vector3.setFromSphericalCoords` (theta from +Z toward +X, phi from +Y).
pub fn spherical_direction(azimuth: f64, polar: f64) -> Vec3 {
    let (theta, phi) = (azimuth.to_radians(), polar.to_radians());
    [phi.sin() * theta.sin(), phi.cos(), phi.sin() * theta.cos()]
}

/// Azimuth and polar angle in degrees of a non-zero offset, as three's `Spherical.setFromVector3`.
pub fn spherical_angles(offset: Vec3) -> Option<(f64, f64)> {
    let dir = normalize(offset)?;
    Some((
        dir[0].atan2(dir[2]).to_degrees(),
        clamp(dir[1], -1.0, 1.0).acos().to_degrees(),
    ))
}

/// An angle in degrees brought into (-180, 180].
pub fn wrap_degrees(angle: f64) -> f64 {
    let wrapped = (angle + 180.0).rem_euclid(360.0) - 180.0;
    if wrapped == -180.0 {
        180.0
    } else {
        wrapped
    }
}

/// The view matrix of a camera at `eye` looking at `target` with `up`: the inverse of three's
/// camera world matrix after `lookAt`.
pub fn view_matrix(eye: Vec3, target: Vec3, up: Vec3) -> Mat4 {
    let z = normalize(sub(eye, target)).unwrap_or([0.0, 0.0, 1.0]);
    // three nudges z when up and z are parallel; the orbit never gets there (polar is clamped
    // away from the poles), but a fallback keeps the matrix finite.
    let x = normalize(cross(up, z)).unwrap_or([1.0, 0.0, 0.0]);
    let y = cross(z, x);
    [
        [x[0], x[1], x[2], -dot(x, eye)],
        [y[0], y[1], y[2], -dot(y, eye)],
        [z[0], z[1], z[2], -dot(z, eye)],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

/// three's `PerspectiveCamera` projection (vertical `fov` in degrees, no view offset, zoom 1).
pub fn perspective_matrix(fov: f64, aspect: f64, near: f64, far: f64) -> Mat4 {
    let f = 1.0 / (fov.to_radians() / 2.0).tan();
    [
        [f / aspect, 0.0, 0.0, 0.0],
        [0.0, f, 0.0, 0.0],
        [0.0, 0.0, -(far + near) / (far - near), -2.0 * far * near / (far - near)],
        [0.0, 0.0, -1.0, 0.0],
    ]
}

/// three's `OrthographicCamera` projection for a view `height` tall at zoom 1, centred.
pub fn orthographic_matrix(height: f64, aspect: f64, zoom: f64, near: f64, far: f64) -> Mat4 {
    let half_h = height / 2.0 / zoom;
    let half_w = half_h * aspect;
    [
        [1.0 / half_w, 0.0, 0.0, 0.0],
        [0.0, 1.0 / half_h, 0.0, 0.0],
        [0.0, 0.0, -2.0 / (far - near), -(far + near) / (far - near)],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

pub fn multiply(a: &Mat4, b: &Mat4) -> Mat4 {
    let mut out = [[0.0; 4]; 4];
    for (row, out_row) in out.iter_mut().enumerate() {
        for (col, cell) in out_row.iter_mut().enumerate() {
            *cell = (0..4).map(|k| a[row][k] * b[k][col]).sum();
        }
    }
    out
}

/// `m · (p, 1)`: clip coordinates `[x, y, z, w]`.
pub fn transform_point(m: &Mat4, p: Vec3) -> [f64; 4] {
    let mut out = [0.0; 4];
    for (row, cell) in out.iter_mut().enumerate() {
        *cell = m[row][0] * p[0] + m[row][1] * p[1] + m[row][2] * p[2] + m[row][3];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spherical_round_trip() {
        for azimuth in [-179.0, -90.0, -30.0, 0.0, 45.0, 135.0, 180.0] {
            for polar in [0.5, 30.0, 90.0, 150.0, 179.5] {
                let (a, p) = spherical_angles(spherical_direction(azimuth, polar)).unwrap();
                assert!((wrap_degrees(a - azimuth)).abs() < 1e-9, "{azimuth} {polar} gave {a}");
                assert!((p - polar).abs() < 1e-9);
            }
        }
        assert_eq!(spherical_angles([0.0, 0.0, 0.0]), None);
    }

    #[test]
    fn wraps_degrees_into_half_open_range() {
        assert_eq!(wrap_degrees(180.0), 180.0);
        assert_eq!(wrap_degrees(-180.0), 180.0);
        assert_eq!(wrap_degrees(190.0), -170.0);
        assert_eq!(wrap_degrees(-725.0), -5.0);
    }

    #[test]
    fn view_matrix_moves_the_eye_to_the_origin_looking_down_minus_z() {
        let view = view_matrix([0.0, 0.0, 5.0], [0.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        assert_eq!(transform_point(&view, [0.0, 0.0, 5.0]), [0.0, 0.0, 0.0, 1.0]);
        assert_eq!(transform_point(&view, [1.0, 2.0, 0.0]), [1.0, 2.0, -5.0, 1.0]);
    }
}
