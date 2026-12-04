package model

import (
	"encoding/binary"
	"testing"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

// FuzzSplitGLB fuzzes the GLB container: the header and its chunks. Whatever is accepted must be a
// JSON chunk and an optional binary chunk that lie inside the file and fill it, as the header says.
func FuzzSplitGLB(f *testing.F) {
	f.Add(modeltest.GLB(f, modeltest.Sphere(f, 1)))
	f.Add(modeltest.GLB(f, texturedSphere(f, 1)))
	f.Add([]byte("glTF\x02\x00\x00\x00\x14\x00\x00\x00\x00\x00\x00\x00JSON"))
	f.Fuzz(func(t *testing.T, data []byte) {
		c, err := split(data, DefaultLimits)
		if err != nil {
			return
		}
		if format, _ := Sniff(data); format == GLTF {
			if len(c.json) != len(data) || c.bin != nil {
				t.Fatalf("a .gltf split into %d and %d bytes", len(c.json), len(c.bin))
			}
			return
		}
		used := glbHeaderSize + chunkHeader + len(c.json)
		if c.bin != nil {
			used += chunkHeader + len(c.bin)
		}
		if used != len(data) || int(binary.LittleEndian.Uint32(data[8:])) != len(data) {
			t.Fatalf("chunks of %d and %d bytes in a %d-byte file", len(c.json), len(c.bin), len(data))
		}
	})
}

// FuzzCheckReferences fuzzes a .gltf's JSON through every check up to and including the reference
// checks, and then checks independently that what passed refers only to things that exist and that
// its node hierarchy is a forest, which the later stages (bounds, geometry counts, gltfpack) rely on.
func FuzzCheckReferences(f *testing.F) {
	f.Add(modeltest.JSON(f, modeltest.Sphere(f, 1)))
	f.Add(modeltest.JSON(f, texturedSphere(f, 1)))
	f.Add(withJSONDoc(f, func(doc *gltf.Document) {
		doc.Nodes = append(doc.Nodes, &gltf.Node{Children: []int{0}}, &gltf.Node{Mesh: gltf.Index(0)})
		doc.Scenes[0].Nodes = []int{1, 2}
		doc.Skins = []*gltf.Skin{{Joints: []int{0, 1}, Skeleton: gltf.Index(1)}}
		doc.Animations = []*gltf.Animation{{
			Samplers: []*gltf.AnimationSampler{{Input: 0, Output: 0}},
			Channels: []*gltf.AnimationChannel{{Sampler: 0, Target: gltf.AnimationChannelTarget{Node: gltf.Index(2), Path: gltf.TRSRotation}}},
		}}
	}))
	f.Fuzz(func(t *testing.T, data []byte) {
		c, err := split(data, DefaultLimits)
		if err != nil {
			return
		}
		doc, err := decodeDocument(c, DefaultLimits)
		if err != nil || first(checkNoNulls(doc), checkCounts(doc, DefaultLimits)) != nil {
			return
		}
		if loadBuffers(doc, c.bin, DefaultLimits) != nil || checkRanges(doc, DefaultLimits) != nil {
			return
		}
		if checkReferences(doc) != nil {
			return
		}
		if msg := danglingReference(doc); msg != "" {
			t.Fatal(msg)
		}
		// What the later stages do with the hierarchy must end.
		perMesh, _ := countGeometry(doc)
		drawnTriangles(doc, perMesh)
	})
}

// withJSONDoc is a one-triangle-per-face sphere as a .gltf, changed by mutate.
func withJSONDoc(tb testing.TB, mutate func(*gltf.Document)) []byte {
	tb.Helper()
	doc := modeltest.Sphere(tb, 1)
	mutate(doc)
	return modeltest.JSON(tb, doc)
}

// danglingReference describes the first index in doc that names nothing, or the first node with two
// parents or in a cycle; it is "" when there is none. It is written apart from checkReferences, as
// the fuzz target's oracle.
func danglingReference(doc *gltf.Document) string {
	ok := func(i, n int) bool { return i >= 0 && i < n }
	opt := func(i *int, n int) bool { return i == nil || ok(*i, n) }
	nodes, accessors := len(doc.Nodes), len(doc.Accessors)
	for _, m := range doc.Meshes {
		for _, p := range m.Primitives {
			for _, a := range p.Attributes {
				if !ok(a, accessors) {
					return "a primitive attribute names a missing accessor"
				}
			}
			if !opt(p.Indices, accessors) || !opt(p.Material, len(doc.Materials)) {
				return "a primitive names a missing accessor or material"
			}
		}
	}
	parents := make([]int, nodes)
	for i, n := range doc.Nodes {
		if !opt(n.Mesh, len(doc.Meshes)) || !opt(n.Skin, len(doc.Skins)) || !opt(n.Camera, len(doc.Cameras)) {
			return "a node names a missing mesh, skin or camera"
		}
		for _, c := range n.Children {
			if !ok(c, nodes) {
				return "a node names a missing child"
			}
			if parents[c]++; parents[c] > 1 || c == i {
				return "a node has two parents"
			}
		}
	}
	// Every node is reached once from the roots, or the hierarchy has a cycle.
	seen := make([]bool, nodes)
	var walk func(i int) bool
	walk = func(i int) bool {
		if seen[i] {
			return false
		}
		seen[i] = true
		for _, c := range doc.Nodes[i].Children {
			if !walk(c) {
				return false
			}
		}
		return true
	}
	for i := range nodes {
		if parents[i] == 0 && !walk(i) {
			return "the node hierarchy has a cycle"
		}
	}
	for i := range nodes {
		if !seen[i] {
			return "the node hierarchy has a cycle"
		}
	}
	if !opt(doc.Scene, len(doc.Scenes)) {
		return "the default scene is missing"
	}
	for _, s := range doc.Scenes {
		for _, n := range s.Nodes {
			if !ok(n, nodes) || parents[n] != 0 {
				return "a scene lists a missing node, or one with a parent"
			}
		}
	}
	for _, tex := range doc.Textures {
		if !opt(tex.Source, len(doc.Images)) || !opt(tex.Sampler, len(doc.Samplers)) {
			return "a texture names a missing image or sampler"
		}
	}
	for _, img := range doc.Images {
		if !opt(img.BufferView, len(doc.BufferViews)) {
			return "an image names a missing buffer view"
		}
	}
	for _, s := range doc.Skins {
		if !opt(s.InverseBindMatrices, accessors) || !opt(s.Skeleton, nodes) {
			return "a skin names a missing accessor or node"
		}
		for _, j := range s.Joints {
			if !ok(j, nodes) {
				return "a skin names a missing joint"
			}
		}
	}
	for _, a := range doc.Animations {
		for _, s := range a.Samplers {
			if !ok(s.Input, accessors) || !ok(s.Output, accessors) {
				return "an animation sampler names a missing accessor"
			}
		}
		for _, c := range a.Channels {
			if !ok(c.Sampler, len(a.Samplers)) || !opt(c.Target.Node, nodes) {
				return "an animation channel names a missing sampler or node"
			}
		}
	}
	return ""
}
