package model

import "github.com/qmuntal/gltf"

// checkReferences checks that every index in the document refers to something
// that exists, that the nodes form trees, and that scenes list each tree's
// root once. The checks run in order, and each relies on the ones before it.
func checkReferences(doc *gltf.Document) error {
	for _, check := range []func(*gltf.Document) error{
		checkMeshes, checkNodes, checkScenes, checkMaterials,
		checkTextures, checkImages, checkSkins, checkAnimations,
	} {
		if err := check(doc); err != nil {
			return err
		}
	}
	return nil
}

func checkMeshes(doc *gltf.Document) error {
	for _, m := range doc.Meshes {
		if len(m.Primitives) == 0 {
			return corrupt("a mesh has no primitives")
		}
		for _, p := range m.Primitives {
			if err := checkAttributes(doc, p.Attributes); err != nil {
				return err
			}
			for _, target := range p.Targets {
				if err := checkAttributes(doc, target); err != nil {
					return err
				}
			}
			if err := first(
				optional("material", p.Material, len(doc.Materials)),
				optional("accessor", p.Indices, len(doc.Accessors)),
			); err != nil {
				return err
			}
			if p.Indices != nil && !isIndexAccessor(doc.Accessors[*p.Indices]) {
				return corrupt("a primitive's indices are not unsigned integer scalars")
			}
		}
	}
	return nil
}

func checkAttributes(doc *gltf.Document, attrs gltf.PrimitiveAttributes) error {
	for _, a := range attrs {
		if err := index("accessor", a, len(doc.Accessors)); err != nil {
			return err
		}
	}
	if pos, ok := attrs[gltf.POSITION]; ok {
		a := doc.Accessors[pos]
		if a.Type != gltf.AccessorVec3 || len(a.Min) != 3 || len(a.Max) != 3 {
			return corrupt("a POSITION accessor is not VEC3 with its min and max")
		}
	}
	return nil
}

func isIndexAccessor(a *gltf.Accessor) bool {
	return a.Type == gltf.AccessorScalar && isUnsigned(a.ComponentType)
}

// isUnsigned reports whether c is an unsigned integer type, as indices must be.
func isUnsigned(c gltf.ComponentType) bool {
	return c == gltf.ComponentUbyte || c == gltf.ComponentUshort || c == gltf.ComponentUint
}

// checkNodes checks each node's references, and that no node has two parents
// or is its own ancestor, so walking the hierarchy ends.
func checkNodes(doc *gltf.Document) error {
	n := len(doc.Nodes)
	parent := make([]int, n)
	for i := range parent {
		parent[i] = -1
	}
	for i, node := range doc.Nodes {
		if err := first(
			optional("mesh", node.Mesh, len(doc.Meshes)),
			optional("skin", node.Skin, len(doc.Skins)),
			optional("camera", node.Camera, len(doc.Cameras)),
		); err != nil {
			return err
		}
		for _, child := range node.Children {
			if err := index("node", child, n); err != nil {
				return err
			}
			if parent[child] != -1 || child == i {
				return corrupt("node %d has more than one parent", child)
			}
			parent[child] = i
		}
	}
	for i := range n {
		steps := 0
		for p := parent[i]; p != -1; p = parent[p] {
			if steps++; steps > n {
				return corrupt("node %d is its own ancestor", i)
			}
		}
	}
	return nil
}

// checkScenes checks that each scene lists existing nodes, each once, and
// only roots: glTF forbids the rest, and a root listed many times would be
// drawn (and walked) many times. It needs the nodes checked.
func checkScenes(doc *gltf.Document) error {
	if err := optional("scene", doc.Scene, len(doc.Scenes)); err != nil {
		return err
	}
	child := hasParent(doc)
	for _, s := range doc.Scenes {
		listed := make(map[int]bool, len(s.Nodes))
		for _, n := range s.Nodes {
			if err := index("node", n, len(doc.Nodes)); err != nil {
				return err
			}
			if listed[n] || child[n] {
				return corrupt("a scene lists node %d twice, or though it has a parent", n)
			}
			listed[n] = true
		}
	}
	return nil
}

// hasParent reports, for each node, whether another node lists it as a child.
func hasParent(doc *gltf.Document) []bool {
	child := make([]bool, len(doc.Nodes))
	for _, n := range doc.Nodes {
		for _, c := range n.Children {
			child[c] = true
		}
	}
	return child
}

func checkTextures(doc *gltf.Document) error {
	for _, t := range doc.Textures {
		if err := first(
			optional("image", t.Source, len(doc.Images)),
			optional("sampler", t.Sampler, len(doc.Samplers)),
		); err != nil {
			return err
		}
		if webp := webpSource(t); webp != nil {
			if err := index("image", *webp, len(doc.Images)); err != nil {
				return err
			}
		}
	}
	return nil
}

// webpSource is the image a texture's EXT_texture_webp names, if any.
func webpSource(t *gltf.Texture) *int {
	var ext struct {
		Source *int `json:"source"`
	}
	if !decodeExtension(t.Extensions, extWebP, &ext) {
		return nil
	}
	return ext.Source
}

func checkImages(doc *gltf.Document) error {
	for i, img := range doc.Images {
		switch {
		case img.BufferView != nil:
			if err := index("bufferView", *img.BufferView, len(doc.BufferViews)); err != nil {
				return err
			}
			if doc.Buffers[doc.BufferViews[*img.BufferView].Buffer].Data == nil {
				return corrupt("image %d is in a buffer with no data", i)
			}
		case img.URI == "":
			return corrupt("image %d has no data", i)
		}
	}
	return nil
}

func checkSkins(doc *gltf.Document) error {
	for _, s := range doc.Skins {
		if err := first(
			optional("accessor", s.InverseBindMatrices, len(doc.Accessors)),
			optional("node", s.Skeleton, len(doc.Nodes)),
		); err != nil {
			return err
		}
		for _, j := range s.Joints {
			if err := index("node", j, len(doc.Nodes)); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkAnimations(doc *gltf.Document) error {
	for _, a := range doc.Animations {
		for _, s := range a.Samplers {
			if err := first(
				index("accessor", s.Input, len(doc.Accessors)),
				index("accessor", s.Output, len(doc.Accessors)),
			); err != nil {
				return err
			}
		}
		for _, c := range a.Channels {
			if err := first(
				index("animation sampler", c.Sampler, len(a.Samplers)),
				optional("node", c.Target.Node, len(doc.Nodes)),
			); err != nil {
				return err
			}
		}
	}
	return nil
}
