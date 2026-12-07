package loadtest

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
)

// baseDocument is website/testdata/documents/valid/empty.json, embedded so
// pb-load runs anywhere; a test checks the two are the same.
//
//go:embed document.json
var baseDocument []byte

// document is a valid site document of about size bytes (at least the base
// document's), unique to tag: one page whose description carries the tag
// and the padding.
func document(tag string, size int) ([]byte, error) {
	var doc map[string]any
	if err := json.Unmarshal(baseDocument, &doc); err != nil {
		return nil, err
	}
	page := map[string]any{"id": "home", "route": "/", "title": "Load test", "description": tag}
	doc["pages"] = map[string]any{"home": page}
	small, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	if pad := size - len(small) - 1; pad > 0 {
		page["description"] = tag + " " + strings.Repeat("x", pad)
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, fmt.Errorf("make a document: %w", err)
	}
	return out, nil
}
