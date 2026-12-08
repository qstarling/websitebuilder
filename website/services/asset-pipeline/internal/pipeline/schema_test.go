package pipeline

import (
	"encoding/json"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// The document schema is the contract between this service and the TypeScript side. These tests fail when a
// Ref no longer fits website/schema/site-document.schema.json.

type schemaDef struct {
	Required   []string                   `json:"required"`
	Properties map[string]json.RawMessage `json:"properties"`
}

func loadDefs(t *testing.T) map[string]schemaDef {
	t.Helper()
	raw, err := os.ReadFile("../../../../schema/site-document.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Defs map[string]schemaDef `json:"$defs"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	return schema.Defs
}

func keysOf(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, _ := json.Marshal(v)
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func checkFits(t *testing.T, name string, def schemaDef, value map[string]any) {
	t.Helper()
	for key := range value {
		if _, ok := def.Properties[key]; !ok {
			t.Errorf("%s: the schema has no property %q", name, key)
		}
	}
	for _, key := range def.Required {
		if _, ok := value[key]; !ok {
			t.Errorf("%s: required property %q is missing", name, key)
		}
	}
}

func TestRefFitsTheDocumentSchema(t *testing.T) {
	defs := loadDefs(t)
	asset, _, err := Process(photo(t, 200, 100, false), "pic.jpg", smallOptions())
	if err != nil {
		t.Fatal(err)
	}
	ref := asset.Ref("https://assets.example.com/files")
	checkFits(t, "AssetRef", defs["AssetRef"], keysOf(t, ref))
	checkFits(t, "AssetVariant", defs["AssetVariant"], keysOf(t, ref.Variants[0]))

	var file struct {
		Pattern string `json:"pattern"`
	}
	_ = json.Unmarshal(defs["AssetVariant"].Properties["file"], &file)
	pattern, err := regexp.Compile(file.Pattern)
	if err != nil {
		t.Fatalf("schema file pattern %q: %v", file.Pattern, err)
	}
	var mime struct {
		Enum []string `json:"enum"`
	}
	_ = json.Unmarshal(defs["AssetVariant"].Properties["mimeType"], &mime)
	for _, v := range ref.Variants {
		if !pattern.MatchString(v.File) {
			t.Errorf("schema rejects file name %q", v.File)
		}
		if !slices.Contains(mime.Enum, v.MimeType) {
			t.Errorf("schema rejects type %q", v.MimeType)
		}
	}
}

// v9Model mirrors AssetRef.model as schema v9 adds it (the shape agreed with
// the 3D layer). While the schema in this tree lacks it, a model's ref is
// checked against this copy; once the schema has it, against the schema.
var v9Model = struct {
	def         schemaDef
	filePattern string
}{
	def: schemaDef{
		Required: []string{"file", "bytes", "sha256", "triangles", "vertices", "textures", "bounds", "extensions"},
		Properties: map[string]json.RawMessage{
			"file": nil, "bytes": nil, "sha256": nil, "triangles": nil, "vertices": nil,
			"textures": nil, "bounds": nil, "extensions": nil,
		},
	},
	filePattern: `^[a-z0-9][a-z0-9-]*\.[0-9a-f]{12}\.glb$`,
}

// modelDef is the schema's definition of AssetRef.model (inline or by $ref),
// or v9Model's while the schema has none.
func modelDef(t *testing.T, defs map[string]schemaDef) (schemaDef, string) {
	t.Helper()
	raw, ok := defs["AssetRef"].Properties["model"]
	if !ok {
		return v9Model.def, v9Model.filePattern
	}
	var ref struct {
		Ref string `json:"$ref"`
	}
	var def schemaDef
	if err := json.Unmarshal(raw, &ref); err == nil && ref.Ref != "" {
		def = defs[strings.TrimPrefix(ref.Ref, "#/$defs/")]
	} else if err := json.Unmarshal(raw, &def); err != nil {
		t.Fatal(err)
	}
	var file struct {
		Pattern string `json:"pattern"`
	}
	_ = json.Unmarshal(def.Properties["file"], &file)
	return def, file.Pattern
}

func TestModelRefFitsTheDocumentSchema(t *testing.T) {
	defs := loadDefs(t)
	asset := Asset{
		ID: "mdl-0123456789abcdef", Type: TypeModel, Hash: "sha256:" + strings.Repeat("ab", 32),
		File: "chair.0123456789ab.glb", MimeType: "model/gltf-binary",
		Model: &Model{
			File: "chair.0123456789ab.glb", Bytes: 1234, SHA256: "0123456789ab" + strings.Repeat("0", 52),
			Triangles: 12, Vertices: 8, Textures: 1, Extensions: []string{},
			Bounds: Bounds{Min: [3]float64{-1, -1, -1}, Max: [3]float64{1, 1, 1}},
		},
		OriginalFormat: "glb", OriginalBytes: 4321,
	}
	ref := keysOf(t, asset.Ref("https://assets.example.com/files"))
	model, _ := ref["model"].(map[string]any)
	if _, ok := defs["AssetRef"].Properties["model"]; !ok {
		delete(ref, "model") // the schema in this tree predates it
	}
	checkFits(t, "AssetRef", defs["AssetRef"], ref)
	var types struct {
		Enum []string `json:"enum"`
	}
	_ = json.Unmarshal(defs["AssetRef"].Properties["type"], &types)
	if !slices.Contains(types.Enum, ref["type"].(string)) {
		t.Errorf("schema rejects type %q", ref["type"])
	}
	def, filePattern := modelDef(t, defs)
	checkFits(t, "AssetRef.model", def, model)
	if !regexp.MustCompile(filePattern).MatchString(asset.Model.File) || !ModelFilePattern.MatchString(asset.Model.File) {
		t.Errorf("file %q does not match %s", asset.Model.File, filePattern)
	}
	if ext, ok := model["extensions"].([]any); !ok || ext == nil {
		t.Errorf("extensions must be an array: %v", model["extensions"])
	}
}
