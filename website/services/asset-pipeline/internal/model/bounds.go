package model

import (
	"math"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

// MaxCoordinate bounds every corner of a model's box: larger values are
// almost always a unit mistake, and would break the viewer's camera.
const MaxCoordinate = 1e6

// mat4 is a column-major 4×4 matrix, as glTF stores them.
type mat4 [16]float64

var identity = mat4{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}

func (a mat4) mul(b mat4) mat4 {
	var m mat4
	for col := range 4 {
		for row := range 4 {
			for k := range 4 {
				m[col*4+row] += a[k*4+row] * b[col*4+k]
			}
		}
	}
	return m
}

func (a mat4) apply(p [3]float64) [3]float64 {
	var out [3]float64
	for row := range 3 {
		out[row] = a[row]*p[0] + a[4+row]*p[1] + a[8+row]*p[2] + a[12+row]
	}
	return out
}

// local is a node's transform: its matrix, or its translation, rotation and
// scale (glTF allows one or the other; the absent one is the identity).
func local(n *gltf.Node) mat4 {
	t, r, s := n.Translation, n.Rotation, n.Scale
	x, y, z, w := r[0], r[1], r[2], r[3]
	trs := mat4{
		(1 - 2*(y*y+z*z)) * s[0], 2 * (x*y + z*w) * s[0], 2 * (x*z - y*w) * s[0], 0,
		2 * (x*y - z*w) * s[1], (1 - 2*(x*x+z*z)) * s[1], 2 * (y*z + x*w) * s[1], 0,
		2 * (x*z + y*w) * s[2], 2 * (y*z - x*w) * s[2], (1 - 2*(x*x+y*y)) * s[2], 0,
		t[0], t[1], t[2], 1,
	}
	return mat4(n.Matrix).mul(trs)
}

// box accumulates points into an axis-aligned box.
type box struct {
	min, max [3]float64
	empty    bool
}

func (b *box) add(p [3]float64) {
	for i, v := range p {
		if b.empty || v < b.min[i] {
			b.min[i] = v
		}
		if b.empty || v > b.max[i] {
			b.max[i] = v
		}
	}
	b.empty = false
}

// sceneBounds is the box around every mesh of the default scene (the first, or
// every root node when there is no scene), after node transforms. Each
// primitive contributes the eight corners of its POSITION accessor's box, so
// the result can be a little larger than the geometry under rotation. Nodes
// must already be checked to form trees.
func sceneBounds(doc *gltf.Document) (pipeline.Bounds, error) {
	b := box{empty: true}
	var visit func(node int, parent mat4)
	visit = func(node int, parent mat4) {
		n := doc.Nodes[node]
		world := parent.mul(local(n))
		if n.Mesh != nil {
			for _, prim := range doc.Meshes[*n.Mesh].Primitives {
				if pos, ok := prim.Attributes[gltf.POSITION]; ok {
					addCorners(&b, world, doc.Accessors[pos])
				}
			}
		}
		for _, c := range n.Children {
			visit(c, world)
		}
	}
	for _, root := range sceneRoots(doc) {
		visit(root, identity)
	}
	for _, v := range append(b.min[:], b.max[:]...) {
		if math.IsNaN(v) || math.Abs(v) > MaxCoordinate {
			return pipeline.Bounds{}, corrupt("its coordinates reach beyond ±%g", float64(MaxCoordinate))
		}
	}
	return pipeline.Bounds{Min: b.min, Max: b.max}, nil
}

func sceneRoots(doc *gltf.Document) []int {
	if len(doc.Scenes) > 0 {
		scene := 0
		if doc.Scene != nil {
			scene = *doc.Scene
		}
		return doc.Scenes[scene].Nodes
	}
	hasParent := make([]bool, len(doc.Nodes))
	for _, n := range doc.Nodes {
		for _, c := range n.Children {
			hasParent[c] = true
		}
	}
	var roots []int
	for i, child := range hasParent {
		if !child {
			roots = append(roots, i)
		}
	}
	return roots
}

func addCorners(b *box, m mat4, a *gltf.Accessor) {
	lo, hi := dequantize(a, a.Min), dequantize(a, a.Max)
	for corner := range 8 {
		var p [3]float64
		for axis := range 3 {
			p[axis] = lo[axis]
			if corner&(1<<axis) != 0 {
				p[axis] = hi[axis]
			}
		}
		b.add(m.apply(p))
	}
}

// dequantize turns an accessor's min or max into floats: a normalized integer
// accessor (KHR_mesh_quantization) stores them as raw integers.
func dequantize(a *gltf.Accessor, v []float64) [3]float64 {
	var out [3]float64
	copy(out[:], v)
	if !a.Normalized {
		return out
	}
	scale, floor := 1.0, -1.0
	switch a.ComponentType {
	case gltf.ComponentByte:
		scale = 127
	case gltf.ComponentUbyte:
		scale, floor = 255, 0
	case gltf.ComponentShort:
		scale = 32767
	case gltf.ComponentUshort:
		scale, floor = 65535, 0
	default: // only integers are normalized
		return out
	}
	for i := range out {
		out[i] = max(out[i]/scale, floor)
	}
	return out
}
