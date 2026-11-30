package model

import (
	"encoding/json"
	"math"
	"strings"

	"github.com/qmuntal/gltf"
)

// maxTexCoord bounds a texCoord: glTF names texture coordinate sets
// TEXCOORD_0, TEXCOORD_1, and so on, and no renderer reads more than a few.
const maxTexCoord = 15

// textureSlot is one place a material uses a texture: the slot's name (such as
// "baseColorTexture" or, from KHR_materials_clearcoat, "clearcoatNormalTexture")
// and the texture's index.
type textureSlot struct {
	name    string
	texture int
}

// textureSlots lists every texture a material uses, in its core slots and in
// its extensions alike. In glTF, a texture reference is an object with an
// "index" under a key ending in "Texture"; every one must name an existing
// texture, and every texCoord (of a reference, or of KHR_texture_transform
// inside one) must be a small non-negative integer. A material extension that
// is not a JSON object is refused. Extras are application data and are not
// read.
func textureSlots(m *gltf.Material, textures int) ([]textureSlot, error) {
	for name, ext := range m.Extensions {
		raw, err := json.Marshal(ext)
		var obj map[string]any
		if err != nil || json.Unmarshal(raw, &obj) != nil || obj == nil {
			return nil, corrupt("a material's %s is not an object", truncate(name, 64))
		}
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, corrupt("a material could not be read: %v", err)
	}
	var tree map[string]any
	if err := json.Unmarshal(raw, &tree); err != nil {
		return nil, corrupt("a material could not be read: %v", err)
	}
	var slots []textureSlot
	return slots, walkMaterial(tree, "", textures, &slots)
}

func walkMaterial(v any, key string, textures int, slots *[]textureSlot) error {
	switch v := v.(type) {
	case []any:
		for _, item := range v {
			if err := walkMaterial(item, key, textures, slots); err != nil {
				return err
			}
		}
	case map[string]any:
		if strings.HasSuffix(key, "Texture") {
			i, ok := smallInt(v["index"], textures-1)
			if !ok {
				return corrupt("a material's %s refers to texture %v, which does not exist", truncate(key, 64), v["index"])
			}
			*slots = append(*slots, textureSlot{name: key, texture: i})
		}
		for k, child := range v {
			if k == "extras" {
				continue
			}
			if _, ok := smallInt(child, maxTexCoord); k == "texCoord" && !ok {
				return corrupt("a material uses texCoord %v; at most %d is supported", child, maxTexCoord)
			}
			if err := walkMaterial(child, k, textures, slots); err != nil {
				return err
			}
		}
	}
	return nil
}

// smallInt is v as an integer when it is a JSON number from 0 to max.
func smallInt(v any, max int) (int, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < 0 || f > float64(max) {
		return 0, false
	}
	return int(f), true
}

func checkMaterials(doc *gltf.Document) error {
	for _, m := range doc.Materials {
		if _, err := textureSlots(m, len(doc.Textures)); err != nil {
			return err
		}
	}
	return nil
}
