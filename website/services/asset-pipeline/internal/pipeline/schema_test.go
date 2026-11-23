package pipeline

import (
	"encoding/json"
	"os"
	"regexp"
	"slices"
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
