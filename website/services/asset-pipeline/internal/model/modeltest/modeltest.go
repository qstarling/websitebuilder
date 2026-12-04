// Package modeltest builds small glTF models for tests.
package modeltest

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
	"testing"

	"github.com/qmuntal/gltf"
	"github.com/qmuntal/gltf/modeler"
)

// Sphere is a UV sphere with segments×segments quads: (segments+1)² vertices
// and 2·segments² triangles, with normals and texture coordinates, one
// material and one node.
func Sphere(t testing.TB, segments int) *gltf.Document {
	t.Helper()
	var positions, normals [][3]float32
	var uvs [][2]float32
	for i := 0; i <= segments; i++ {
		lat := math.Pi * float64(i) / float64(segments)
		for j := 0; j <= segments; j++ {
			lon := 2 * math.Pi * float64(j) / float64(segments)
			n := [3]float32{
				float32(math.Sin(lat) * math.Cos(lon)),
				float32(math.Cos(lat)),
				float32(math.Sin(lat) * math.Sin(lon)),
			}
			positions = append(positions, n)
			normals = append(normals, n)
			uvs = append(uvs, [2]float32{float32(j) / float32(segments), float32(i) / float32(segments)})
		}
	}
	var indices []uint32
	row := uint32(segments + 1)
	for i := range uint32(segments) {
		for j := range uint32(segments) {
			a, b := i*row+j, (i+1)*row+j
			indices = append(indices, a, b, a+1, a+1, b, b+1)
		}
	}
	doc := gltf.NewDocument()
	attrs, err := modeler.WritePrimitiveAttributes(doc,
		modeler.PrimitiveAttribute{Name: gltf.POSITION, Data: positions},
		modeler.PrimitiveAttribute{Name: gltf.NORMAL, Data: normals},
		modeler.PrimitiveAttribute{Name: gltf.TEXCOORD_0, Data: uvs},
	)
	if err != nil {
		t.Fatal(err)
	}
	doc.Materials = []*gltf.Material{{Name: "skin", PBRMetallicRoughness: &gltf.PBRMetallicRoughness{}}}
	doc.Meshes = []*gltf.Mesh{{Name: "sphere", Primitives: []*gltf.Primitive{{
		Attributes: attrs, Indices: gltf.Index(modeler.WriteIndices(doc, indices)), Material: gltf.Index(0),
	}}}}
	doc.Nodes = []*gltf.Node{{Name: "ball", Mesh: gltf.Index(0)}}
	doc.Scenes[0].Nodes = []int{0}
	return doc
}

// AddTexture stores img in doc's buffer and makes it the first material's base colour.
func AddTexture(t testing.TB, doc *gltf.Document, mimeType string, img []byte) {
	t.Helper()
	doc.Materials[0].PBRMetallicRoughness.BaseColorTexture = &gltf.TextureInfo{Index: Texture(t, doc, mimeType, img)}
}

// Texture stores img in doc's buffer as a new texture, and returns its index.
func Texture(t testing.TB, doc *gltf.Document, mimeType string, img []byte) int {
	t.Helper()
	source, err := modeler.WriteImage(doc, "texture", mimeType, bytes.NewReader(img))
	if err != nil {
		t.Fatal(err)
	}
	doc.Textures = append(doc.Textures, &gltf.Texture{Source: gltf.Index(source)})
	return len(doc.Textures) - 1
}

// PNG is a w×h opaque gradient.
func PNG(t testing.TB, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.SetNRGBA(x, y, color.NRGBA{uint8(x), uint8(y), uint8(x ^ y), 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// GLB encodes doc as a binary glTF.
func GLB(t testing.TB, doc *gltf.Document) []byte {
	t.Helper()
	return encode(t, doc, true)
}

// JSON encodes doc as a .gltf, with its buffers as data: URIs.
func JSON(t testing.TB, doc *gltf.Document) []byte {
	t.Helper()
	return encode(t, doc, false)
}

func encode(t testing.TB, doc *gltf.Document, binary bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	enc := gltf.NewEncoder(&buf)
	enc.AsBinary = binary
	if err := enc.Encode(doc); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
