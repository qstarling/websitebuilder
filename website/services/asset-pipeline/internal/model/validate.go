package model

import (
	"slices"
	"strings"

	"github.com/qmuntal/gltf"
)

// Extensions the pipeline reads or writes.
const (
	extMeshopt      = "EXT_meshopt_compression"
	extQuantization = "KHR_mesh_quantization"
	extWebP         = "EXT_texture_webp"
	extTransform    = "KHR_texture_transform"
	extDraco        = "KHR_draco_mesh_compression"
	extBasisu       = "KHR_texture_basisu"
	extLights       = "KHR_lights_punctual"
	extInstancing   = "EXT_mesh_gpu_instancing"
	extXMP          = "KHR_xmp_json_ld"
)

// requiredAllowed reports whether a model may require ext: the extensions
// gltfpack reads and three.js renders, minus Draco and KTX2, which the
// pipeline does not decode.
func requiredAllowed(ext string) bool {
	switch ext {
	case extTransform, extQuantization, extMeshopt, extWebP:
		return true
	}
	return strings.HasPrefix(ext, "KHR_materials_")
}

// usedAllowed reports whether a model may use ext without requiring it:
// whatever it may require, plus lights, GPU instancing and XMP metadata,
// which gltfpack reads and three.js either renders or ignores harmlessly.
//
// Any other used extension is refused rather than dropped. A used extension
// is optional to a viewer, but the author put it there for a reason (a vendor
// material, say): dropping it would publish a model that looks different from
// the one they exported, with nothing to tell them, since an asset has no
// place for warnings. A refusal names the extension, so they can export
// without it, and it keeps every extension in a stored GLB one the pipeline
// has vetted.
func usedAllowed(ext string) bool {
	switch ext {
	case extLights, extInstancing, extXMP:
		return true
	}
	return requiredAllowed(ext)
}

// Parsed is a model that passed Check: its document, with every buffer's
// bytes loaded, the bytes of every image, and its size.
type Parsed struct {
	Doc       *gltf.Document
	Images    [][]byte
	Triangles int
	Vertices  int
	// TexturePixels is the largest texture's width times height.
	TexturePixels int
	// SameAs is, for each image, the first image with the same bytes (itself
	// for the first), so each distinct image is re-encoded once.
	SameAs []int
}

// Check parses and validates an untrusted glTF or GLB upload. It runs every
// check the pipeline makes before gltfpack sees a byte, in order: the format,
// the file's and the JSON's size and structure, embedded data only, every
// index and byte range, the complexity caps, the texture images, and the
// extensions it uses and requires.
func Check(data []byte, limits Limits) (*Parsed, error) {
	c, err := split(data, limits)
	if err != nil {
		return nil, err
	}
	doc, err := decodeDocument(c, limits)
	if err != nil {
		return nil, err
	}
	// Counting first bounds the work every later check does.
	if err := first(checkNoNulls(doc), checkCounts(doc, limits)); err != nil {
		return nil, err
	}
	if err := loadBuffers(doc, c.bin, limits); err != nil {
		return nil, err
	}
	if err := checkRanges(doc, limits); err != nil {
		return nil, err
	}
	if err := checkReferences(doc); err != nil {
		return nil, err
	}
	p := &Parsed{Doc: doc}
	if err := p.checkGeometry(limits); err != nil {
		return nil, err
	}
	if err := p.loadImages(limits); err != nil {
		return nil, err
	}
	if err := checkExtensions(doc); err != nil {
		return nil, err
	}
	return p, nil
}

func checkExtensions(doc *gltf.Document) error {
	for _, ext := range doc.ExtensionsUsed {
		switch ext {
		case extDraco:
			return unsupported("it uses Draco mesh compression (%s); export it without Draco, and the pipeline compresses it with meshopt", ext)
		case extBasisu:
			return unsupported("it uses KTX2 textures (%s); export it with PNG, JPEG or WebP textures", ext)
		}
		if !usedAllowed(ext) {
			return unsupported("it uses %s, which the pipeline does not accept; export it without that extension", truncate(ext, 64))
		}
	}
	for _, ext := range doc.ExtensionsRequired {
		if !requiredAllowed(ext) {
			return unsupported("it requires %s", truncate(ext, 64))
		}
	}
	return nil
}

// checkNoNulls refuses null entries in the document's arrays, which decode as nil.
func checkNoNulls(doc *gltf.Document) error {
	errs := []error{
		nonNil("accessor", doc.Accessors), nonNil("animation", doc.Animations), nonNil("buffer", doc.Buffers),
		nonNil("bufferView", doc.BufferViews), nonNil("camera", doc.Cameras), nonNil("image", doc.Images),
		nonNil("material", doc.Materials), nonNil("mesh", doc.Meshes), nonNil("node", doc.Nodes),
		nonNil("sampler", doc.Samplers), nonNil("scene", doc.Scenes), nonNil("skin", doc.Skins),
		nonNil("texture", doc.Textures),
	}
	for _, m := range doc.Meshes {
		errs = append(errs, nonNil("primitive", m.Primitives))
	}
	for _, a := range doc.Animations {
		errs = append(errs, nonNil("animation channel", a.Channels), nonNil("animation sampler", a.Samplers))
	}
	return first(errs...)
}

func nonNil[T any](what string, list []*T) error {
	if slices.Contains(list, nil) {
		return corrupt("a %s is null", what)
	}
	return nil
}

// first is the first error that is not nil, so a message names one problem.
func first(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

// index checks that i refers to one of n things.
func index(what string, i, n int) error {
	if i < 0 || i >= n {
		return corrupt("it refers to %s %d, which does not exist", what, i)
	}
	return nil
}

// optional is index for an optional reference.
func optional(what string, i *int, n int) error {
	if i == nil {
		return nil
	}
	return index(what, *i, n)
}

// checkCounts checks the number of nodes and textures against the limits.
func checkCounts(doc *gltf.Document, limits Limits) error {
	switch {
	case len(doc.Nodes) > limits.MaxNodes:
		return tooComplex("it has %d nodes (the limit is %d)", len(doc.Nodes), limits.MaxNodes)
	case len(doc.Textures) > limits.MaxTextures || len(doc.Images) > limits.MaxTextures:
		return tooComplex("it has %d textures (the limit is %d)", max(len(doc.Textures), len(doc.Images)), limits.MaxTextures)
	}
	return nil
}

// checkGeometry counts triangles and vertices against the limits: as stored
// (each mesh once), and as drawn (each mesh once for every node that shows it).
func (p *Parsed) checkGeometry(limits Limits) error {
	var perMesh []int
	perMesh, p.Vertices = countGeometry(p.Doc)
	for _, n := range perMesh {
		p.Triangles += n
	}
	switch {
	case p.Triangles > limits.MaxTriangles:
		return tooComplex("it has %d triangles (the limit is %d)", p.Triangles, limits.MaxTriangles)
	case p.Vertices > limits.MaxVertices:
		return tooComplex("it has %d vertices (the limit is %d)", p.Vertices, limits.MaxVertices)
	}
	if drawn := drawnTriangles(p.Doc, perMesh); drawn > limits.MaxDrawnTriangles {
		return tooComplex("a scene draws %d triangles (the limit is %d)", drawn, limits.MaxDrawnTriangles)
	}
	return nil
}

// drawnTriangles is the most triangles any scene draws: every node's mesh,
// once for each node. With no scenes, every root counts as one scene. It
// needs the scenes checked, so each node is visited at most once per scene.
func drawnTriangles(doc *gltf.Document, perMesh []int) int {
	var scenes [][]int
	for _, s := range doc.Scenes {
		scenes = append(scenes, s.Nodes)
	}
	if len(scenes) == 0 {
		scenes = [][]int{sceneRoots(doc)}
	}
	most := 0
	for _, roots := range scenes {
		drawn := 0
		var visit func(int)
		visit = func(i int) {
			if m := doc.Nodes[i].Mesh; m != nil {
				drawn += perMesh[*m]
			}
			for _, c := range doc.Nodes[i].Children {
				visit(c)
			}
		}
		for _, r := range roots {
			visit(r)
		}
		most = max(most, drawn)
	}
	return most
}

// countGeometry counts the triangles of each mesh, and the vertices of every
// distinct POSITION accessor. It needs references already checked.
func countGeometry(doc *gltf.Document) (perMesh []int, vertices int) {
	seen := map[int]bool{}
	perMesh = make([]int, len(doc.Meshes))
	for i, m := range doc.Meshes {
		for _, prim := range m.Primitives {
			pos, ok := prim.Attributes[gltf.POSITION]
			if !ok {
				continue
			}
			n := doc.Accessors[pos].Count
			if !seen[pos] {
				seen[pos] = true
				vertices += n
			}
			if prim.Indices != nil {
				n = doc.Accessors[*prim.Indices].Count
			}
			switch prim.Mode {
			case gltf.PrimitiveTriangles:
				perMesh[i] += n / 3
			case gltf.PrimitiveTriangleStrip, gltf.PrimitiveTriangleFan:
				perMesh[i] += max(n-2, 0)
			}
		}
	}
	return perMesh, vertices
}
