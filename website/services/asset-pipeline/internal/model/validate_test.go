package model

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/png"
	"strings"
	"testing"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

func texturedSphere(t testing.TB, segments int) *gltf.Document {
	t.Helper()
	doc := modeltest.Sphere(t, segments)
	modeltest.AddTexture(t, doc, "image/png", modeltest.PNG(t, 64, 32))
	return doc
}

func TestCheckAcceptsValidModels(t *testing.T) {
	for name, data := range map[string][]byte{
		"glb":          modeltest.GLB(t, modeltest.Sphere(t, 8)),
		"textured glb": modeltest.GLB(t, texturedSphere(t, 8)),
		"gltf":         modeltest.JSON(t, texturedSphere(t, 8)),
	} {
		p, err := Check(data, DefaultLimits)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if p.Triangles != 2*8*8 || p.Vertices != 9*9 {
			t.Errorf("%s: %d triangles, %d vertices", name, p.Triangles, p.Vertices)
		}
	}
}

func TestCheckAcceptsAllowedUsedExtensions(t *testing.T) {
	used := []string{extMeshopt, extQuantization, extWebP, extTransform, extLights, extInstancing, extXMP,
		"KHR_materials_clearcoat", "KHR_materials_variants"}
	data := modeltest.GLB(t, func() *gltf.Document {
		doc := modeltest.Sphere(t, 4)
		doc.ExtensionsUsed = used
		return doc
	}())
	if _, err := Check(data, DefaultLimits); err != nil {
		t.Fatal(err)
	}
}

func TestCheckAcceptsTexturesInMaterialExtensions(t *testing.T) {
	data := withMaterialExtension(t,
		`{"clearcoatFactor":1,"clearcoatTexture":{"index":0,"texCoord":0,"extensions":{"KHR_texture_transform":{"texCoord":0}}}}`)
	if _, err := Check(data, DefaultLimits); err != nil {
		t.Fatal(err)
	}
}

func TestSniff(t *testing.T) {
	for data, want := range map[string]Format{"glTF\x02": GLB, " \n{\"asset\"": GLTF, "\xEF\xBB\xBF{": GLTF} {
		if got, ok := Sniff([]byte(data)); !ok || got != want {
			t.Errorf("Sniff(%q) = %q, %v", data, got, ok)
		}
	}
	for _, data := range []string{"", "\x89PNG", "<svg", "[1]"} {
		if _, ok := Sniff([]byte(data)); ok {
			t.Errorf("Sniff(%q) claims a model", data)
		}
	}
}

// setUint32 overwrites a little-endian uint32 in a copy of data.
func setUint32(data []byte, offset int, v uint32) []byte {
	out := bytes.Clone(data)
	binary.LittleEndian.PutUint32(out[offset:], v)
	return out
}

// hugePNG is a valid PNG header that claims w×h pixels, with no pixels after it.
func hugePNG(t *testing.T, w, h uint32) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 1, 1))); err != nil {
		t.Fatal(err)
	}
	data := bytes.Clone(buf.Bytes())
	binary.BigEndian.PutUint32(data[16:], w)
	binary.BigEndian.PutUint32(data[20:], h)
	binary.BigEndian.PutUint32(data[29:], crc32.ChecksumIEEE(data[12:29]))
	return data
}

// deepJSON nests a value depth arrays deep inside a .gltf's extras.
func deepJSON(t *testing.T, depth int) []byte {
	t.Helper()
	data := modeltest.JSON(t, modeltest.Sphere(t, 2))
	deep := strings.Repeat("[", depth) + strings.Repeat("]", depth)
	return append([]byte(`{"extras":`+deep+`,`), data[1:]...)
}

func withDoc(t testing.TB, mutate func(*gltf.Document)) []byte {
	t.Helper()
	doc := texturedSphere(t, 4)
	mutate(doc)
	return modeltest.GLB(t, doc)
}

// wrappingImageView is a textured model whose image's bufferView has an
// offset and a length of 2⁶², whose sum wraps past the largest int64.
func wrappingImageView(t testing.TB) []byte {
	t.Helper()
	return withDoc(t, func(d *gltf.Document) {
		v := d.BufferViews[*d.Images[0].BufferView]
		v.ByteOffset, v.ByteLength = 1<<62, 1<<62
	})
}

// instances is a sphere of 2·segments² triangles drawn by n nodes, each a
// root of the scene.
func instances(t *testing.T, segments, n int) []byte {
	t.Helper()
	doc := modeltest.Sphere(t, segments)
	doc.Scenes[0].Nodes = nil
	for i := range n {
		if i > 0 {
			doc.Nodes = append(doc.Nodes, &gltf.Node{Mesh: gltf.Index(0), Translation: [3]float64{float64(i), 0, 0},
				Rotation: [4]float64{0, 0, 0, 1}, Scale: [3]float64{1, 1, 1}, Matrix: [16]float64(identity)})
		}
		doc.Scenes[0].Nodes = append(doc.Scenes[0].Nodes, i)
	}
	return modeltest.GLB(t, doc)
}

func TestCheckCountsTrianglesPerScene(t *testing.T) {
	// 2048 triangles drawn 1000 times: under 4M.
	p, err := Check(instances(t, 32, 1000), DefaultLimits)
	if err != nil || p.Triangles != 2048 {
		t.Fatalf("%v, %+v", err, p)
	}
	// The most a scene draws counts, not the sum over scenes.
	doc := modeltest.Sphere(t, 32)
	doc.Scenes = append(doc.Scenes, &gltf.Scene{Nodes: []int{0}})
	limits := DefaultLimits
	limits.MaxDrawnTriangles = 2048
	if _, err := Check(modeltest.GLB(t, doc), limits); err != nil {
		t.Fatal(err)
	}
}

// withMaterialExtension is a textured model whose material has
// KHR_materials_clearcoat set to ext.
func withMaterialExtension(t *testing.T, ext string) []byte {
	t.Helper()
	return withDoc(t, func(d *gltf.Document) {
		d.Materials[0].Extensions = gltf.Extensions{"KHR_materials_clearcoat": json.RawMessage(ext)}
	})
}

func withJSON(t *testing.T, mutate func(*gltf.Document)) []byte {
	t.Helper()
	doc := modeltest.Sphere(t, 4)
	mutate(doc)
	return modeltest.JSON(t, doc)
}

func TestCheckRefusesMalformedModels(t *testing.T) {
	glb := modeltest.GLB(t, modeltest.Sphere(t, 4))
	jsonLen := binary.LittleEndian.Uint32(glb[12:])
	binHeader := 20 + int(jsonLen)
	small := func(mutate func(*Limits)) Limits {
		l := DefaultLimits
		mutate(&l)
		return l
	}
	cases := []struct {
		name   string
		data   []byte
		limits Limits
		want   error
		says   string
	}{
		{"not a model", []byte("hello"), DefaultLimits, ErrCorrupt, "not a glTF"},
		{"too large", glb, small(func(l *Limits) { l.MaxBytes = 100 }), ErrTooLarge, ""},
		{"header shorter than file", setUint32(glb, 8, uint32(len(glb)-4)), DefaultLimits, ErrCorrupt, "header says"},
		{"truncated chunk", setUint32(glb[:len(glb)-8], 8, uint32(len(glb)-8)), DefaultLimits, ErrCorrupt, "more than the file"},
		{"JSON length overflow", setUint32(glb, 12, 0xFFFFFFFF), DefaultLimits, ErrCorrupt, "more than the file"},
		{"BIN length overflow", setUint32(glb, binHeader, 0xFFFFFFF0), DefaultLimits, ErrCorrupt, "more than the file"},
		{"bytes after the BIN chunk", setUint32(append(bytes.Clone(glb), 0, 0, 0, 0), 8, uint32(len(glb)+4)),
			DefaultLimits, ErrCorrupt, "after its binary chunk"},
		{"wrong version", setUint32(glb, 4, 1), DefaultLimits, ErrCorrupt, "version 1"},
		{"JSON too large", glb, small(func(l *Limits) { l.MaxJSONBytes = 64 }), ErrTooComplex, "JSON is larger"},
		{"deep JSON", deepJSON(t, 100), DefaultLimits, ErrTooComplex, "nests deeper"},
		{"null node", bytes.Replace(modeltest.JSON(t, modeltest.Sphere(t, 2)), []byte(`"nodes":[{`), []byte(`"nodes":[null,{`), 1),
			DefaultLimits, ErrCorrupt, "null"},
		{"out-of-range accessor", withDoc(t, func(d *gltf.Document) { d.Accessors[0].ByteOffset = 1 << 20 }),
			DefaultLimits, ErrCorrupt, "accessor 0 does not fit"},
		{"accessor count overflow", withDoc(t, func(d *gltf.Document) { d.Accessors[1].Count = 1 << 40 }),
			DefaultLimits, ErrCorrupt, "impossible count"},
		{"accessor count that wraps when multiplied", withDoc(t, func(d *gltf.Document) { d.Accessors[1].Count = 1 << 60 }),
			DefaultLimits, ErrCorrupt, "impossible count"},
		{"image bufferView whose end wraps", wrappingImageView(t), DefaultLimits, ErrCorrupt, "does not fit"},
		{"accessor offset whose end wraps", withDoc(t, func(d *gltf.Document) { d.Accessors[0].ByteOffset = 1 << 62 }),
			DefaultLimits, ErrCorrupt, "accessor 0 does not fit"},
		{"sparse offset whose end wraps", withDoc(t, func(d *gltf.Document) {
			d.Accessors[0].Sparse = &gltf.Sparse{Count: 1,
				Indices: gltf.SparseIndices{BufferView: 0, ByteOffset: 1 << 62, ComponentType: gltf.ComponentUshort},
				Values:  gltf.SparseValues{BufferView: 0}}
		}), DefaultLimits, ErrCorrupt, "sparse data does not fit"},
		{"missing bufferView", withDoc(t, func(d *gltf.Document) { d.Accessors[0].BufferView = gltf.Index(99) }),
			DefaultLimits, ErrCorrupt, "bufferView 99"},
		{"bufferView past its buffer", withDoc(t, func(d *gltf.Document) { d.BufferViews[0].ByteLength += 1 << 20 }),
			DefaultLimits, ErrCorrupt, "bufferView 0 does not fit"},
		{"missing mesh", withDoc(t, func(d *gltf.Document) { d.Nodes[0].Mesh = gltf.Index(5) }),
			DefaultLimits, ErrCorrupt, "mesh 5"},
		{"missing texture in a core slot", withDoc(t, func(d *gltf.Document) {
			d.Materials[0].NormalTexture = &gltf.NormalTexture{Index: gltf.Index(99)}
		}), DefaultLimits, ErrCorrupt, "normalTexture refers to texture 99"},
		{"missing texture in an extension", withMaterialExtension(t, `{"clearcoatTexture":{"index":99}}`),
			DefaultLimits, ErrCorrupt, "clearcoatTexture refers to texture 99"},
		{"texture index that is not an integer", withMaterialExtension(t, `{"clearcoatTexture":{"index":0.5}}`),
			DefaultLimits, ErrCorrupt, "clearcoatTexture"},
		{"texture reference without an index", withMaterialExtension(t, `{"clearcoatTexture":{}}`),
			DefaultLimits, ErrCorrupt, "clearcoatTexture"},
		{"huge texCoord", withDoc(t, func(d *gltf.Document) { d.Materials[0].PBRMetallicRoughness.BaseColorTexture.TexCoord = 99 }),
			DefaultLimits, ErrCorrupt, "texCoord 99"},
		{"negative texCoord in KHR_texture_transform", withDoc(t, func(d *gltf.Document) {
			d.Materials[0].PBRMetallicRoughness.BaseColorTexture.Extensions = gltf.Extensions{
				extTransform: json.RawMessage(`{"texCoord":-1}`)}
		}), DefaultLimits, ErrCorrupt, "texCoord -1"},
		{"material extension that is not an object", withMaterialExtension(t, `5`),
			DefaultLimits, ErrCorrupt, "is not an object"},
		{"scene listing a root twice", withDoc(t, func(d *gltf.Document) { d.Scenes[0].Nodes = []int{0, 0} }),
			DefaultLimits, ErrCorrupt, "lists node 0 twice"},
		{"scene listing a child", withDoc(t, func(d *gltf.Document) {
			d.Nodes = append(d.Nodes, &gltf.Node{Children: []int{0}})
			d.Scenes[0].Nodes = []int{1, 0}
		}), DefaultLimits, ErrCorrupt, "lists node 0"},
		{"one mesh drawn by many nodes", instances(t, 64, 1000), DefaultLimits, ErrTooComplex, "draws 8192000 triangles"},
		{"node cycle", withDoc(t, func(d *gltf.Document) {
			d.Nodes = append(d.Nodes, &gltf.Node{Children: []int{0}})
			d.Nodes[0].Children = []int{1}
		}), DefaultLimits, ErrCorrupt, "own ancestor"},
		{"external buffer", withJSON(t, func(d *gltf.Document) { d.Buffers[0].URI = "mesh.bin" }),
			DefaultLimits, ErrCorrupt, `"mesh.bin"`},
		{"remote buffer", withJSON(t, func(d *gltf.Document) { d.Buffers[0].URI = "https://example.com/x.bin" }),
			DefaultLimits, ErrCorrupt, "example.com"},
		{"external image", withDoc(t, func(d *gltf.Document) { d.Images[0].BufferView, d.Images[0].URI = nil, "../../etc/passwd" }),
			DefaultLimits, ErrCorrupt, "passwd"},
		{"data: URI shorter than it claims", withJSON(t, func(d *gltf.Document) {
			d.Buffers[0].Data, d.Buffers[0].ByteLength = []byte{1, 2, 3, 4}, 40<<20
		}), DefaultLimits, ErrCorrupt, "less than"},
		{"data: URI claiming gigabytes", withJSON(t, func(d *gltf.Document) {
			d.Buffers[0].URI = "data:application/octet-stream;base64," + base64.StdEncoding.EncodeToString(d.Buffers[0].Data)
			d.Buffers[0].ByteLength = 1 << 32
		}), DefaultLimits, ErrCorrupt, "impossible length"},
		{"data: URI of another type", withJSON(t, func(d *gltf.Document) { d.Buffers[0].URI = "data:text/html;base64,PGI+" }),
			DefaultLimits, ErrCorrupt, "not base64"},
		{"unknown required extension", withDoc(t, func(d *gltf.Document) {
			d.ExtensionsUsed = []string{"EXT_unheard_of"}
			d.ExtensionsRequired = []string{"EXT_unheard_of"}
		}), DefaultLimits, ErrUnsupportedExtension, "EXT_unheard_of"},
		{"unknown used extension", withDoc(t, func(d *gltf.Document) {
			d.ExtensionsUsed = []string{extTransform, "VENDOR_secret_sauce"}
		}), DefaultLimits, ErrUnsupportedExtension, "it uses VENDOR_secret_sauce, which the pipeline does not accept"},
		{"long unknown used extension", withDoc(t, func(d *gltf.Document) {
			d.ExtensionsUsed = []string{strings.Repeat("X", 500)}
		}), DefaultLimits, ErrUnsupportedExtension, strings.Repeat("X", 64) + "…"},
		{"Draco", withDoc(t, func(d *gltf.Document) { d.ExtensionsUsed = []string{extDraco} }),
			DefaultLimits, ErrUnsupportedExtension, "Draco"},
		{"KTX2 texture", withDoc(t, func(d *gltf.Document) {
			d.Images[0].BufferView, d.Images[0].URI = nil, "data:image/ktx2;base64,"+base64.StdEncoding.EncodeToString(ktx2Magic)
		}), DefaultLimits, ErrUnsupportedExtension, "KTX2"},
		{"triangle cap", glb, small(func(l *Limits) { l.MaxTriangles = 31 }), ErrTooComplex, "32 triangles"},
		{"vertex cap", glb, small(func(l *Limits) { l.MaxVertices = 24 }), ErrTooComplex, "25 vertices"},
		{"node cap", glb, small(func(l *Limits) { l.MaxNodes = 0 }), ErrTooComplex, "1 nodes"},
		{"texture cap", modeltest.GLB(t, texturedSphere(t, 2)), small(func(l *Limits) { l.MaxTextures = 0 }), ErrTooComplex, "textures"},
		{"texture claiming 100k pixels a side", withDoc(t, func(d *gltf.Document) {
			d.Images[0].BufferView = nil
			d.Images[0].URI = "data:image/png;base64," + base64.StdEncoding.EncodeToString(hugePNG(t, 100_000, 100_000))
		}), DefaultLimits, ErrTooComplex, "100000x100000"},
		{"texture that is not an image", withDoc(t, func(d *gltf.Document) {
			d.Images[0].BufferView, d.Images[0].URI = nil, "data:image/png;base64,"+base64.StdEncoding.EncodeToString([]byte("<svg/>"))
		}), DefaultLimits, ErrCorrupt, "texture image 0"},
	}
	for _, tc := range cases {
		_, err := Check(tc.data, tc.limits)
		if !errors.Is(err, tc.want) || !strings.Contains(fmtErr(err), tc.says) {
			t.Errorf("%s: got %v, want %v saying %q", tc.name, err, tc.want, tc.says)
		}
	}
}

func fmtErr(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

func FuzzValidateGLB(f *testing.F) {
	f.Add(modeltest.GLB(f, modeltest.Sphere(f, 2)))
	f.Add(modeltest.GLB(f, texturedSphere(f, 2)))
	f.Add(modeltest.JSON(f, modeltest.Sphere(f, 1)))
	f.Add(wrappingImageView(f))
	f.Fuzz(func(t *testing.T, data []byte) {
		p, err := Check(data, DefaultLimits)
		if err == nil && (p.Doc == nil || len(p.Images) != len(p.Doc.Images)) {
			t.Fatalf("accepted without a full result")
		}
	})
}
