// Package docschema checks site documents exactly as the editor does
// (packages/document's getDocumentErrors): the JSON schemas in
// website/schema, then the checks the schemas cannot express. A document
// is accepted here if and only if the editor accepts it; the parity corpus
// in website/testdata/documents holds both to that.
package docschema

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
	"golang.org/x/text/language"
	"golang.org/x/text/message"
)

//go:generate go run ./schemagen

//go:embed schemas/*.json
var schemaFiles embed.FS

// resourceBase is where the schemas' relative $ids resolve, so their
// references to each other ("content.schema.json#/...") resolve too.
const resourceBase = "https://schemas.pb-api.invalid/"

const rootSchema = "site-document.schema.json"

// idKeyedMaps are the document's maps whose entries carry their own id.
var idKeyedMaps = []string{"pages", "nodes", "animations", "scenes", "assets"}

// requiredFields are the fields getDocumentErrors reports as missing when falsy.
var requiredFields = []string{"tokens", "pages", "nodes", "animations"}

// Errors for a check that could not run.
var (
	ErrBusy    = errors.New("docschema: too many documents are being checked")
	ErrTimeout = errors.New("docschema: the check took too long")
)

// Issue is one reason a document is refused: a JSON pointer and a message.
type Issue struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// Result is a document's check.
type Result struct {
	Issues []Issue
	// UnsupportedVersion is set when schemaVersion is not the current one.
	UnsupportedVersion bool
}

// OK reports whether the document is accepted.
func (r Result) OK() bool { return len(r.Issues) == 0 }

// Validator checks documents. It is safe for concurrent use.
type Validator struct {
	schema  *jsonschema.Schema
	version float64
	sem     chan struct{}
	timeout time.Duration
	printer *message.Printer
}

// Options bound the work of checking.
type Options struct {
	// Concurrency is how many documents are checked at once (default GOMAXPROCS).
	Concurrency int
	// Timeout bounds the wait for a turn plus the check itself (default 5s).
	Timeout time.Duration
}

// New compiles the embedded schemas.
func New(opts Options) (*Validator, error) {
	if opts.Concurrency <= 0 {
		opts.Concurrency = runtime.GOMAXPROCS(0)
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 5 * time.Second
	}
	c := jsonschema.NewCompiler()
	c.AssertFormat()
	c.UseRegexpEngine(jsRegexp)
	for _, f := range Formats {
		c.RegisterFormat(f)
	}
	var version float64
	err := fs.WalkDir(schemaFiles, "schemas", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		doc, id, err := readSchema(p)
		if err != nil {
			return err
		}
		if id == rootSchema {
			if version, err = currentVersion(doc); err != nil {
				return err
			}
		}
		return c.AddResource(resourceBase+id, doc)
	})
	if err != nil {
		return nil, err
	}
	schema, err := c.Compile(resourceBase + rootSchema)
	if err != nil {
		return nil, err
	}
	return &Validator{
		schema: schema, version: version, sem: make(chan struct{}, opts.Concurrency), timeout: opts.Timeout,
		printer: message.NewPrinter(language.English),
	}, nil
}

func readSchema(p string) (any, string, error) {
	data, err := schemaFiles.ReadFile(p)
	if err != nil {
		return nil, "", err
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(data))
	if err != nil {
		return nil, "", fmt.Errorf("%s: %w", p, err)
	}
	obj, _ := doc.(map[string]any)
	id, _ := obj["$id"].(string)
	if id != path.Base(p) {
		return nil, "", fmt.Errorf("%s: its $id is %q, not its file name", p, id)
	}
	return doc, id, nil
}

// currentVersion is the schema's schemaVersion const.
func currentVersion(doc any) (float64, error) {
	props, _ := doc.(map[string]any)["properties"].(map[string]any)
	sv, _ := props["schemaVersion"].(map[string]any)
	n, ok := sv["const"].(json.Number)
	if !ok {
		return 0, errors.New("site-document.schema.json has no schemaVersion const")
	}
	return n.Float64()
}

// SchemaVersion is the document version this server accepts.
func (v *Validator) SchemaVersion() int { return int(v.version) }

// Check checks a document given as JSON. The caller has bounded its size and
// depth (ScanJSON). At most Concurrency checks run at once, and a check that
// cannot finish within the timeout returns ErrBusy or ErrTimeout.
func (v *Validator) Check(ctx context.Context, raw []byte) (Result, error) {
	ctx, cancel := context.WithTimeout(ctx, v.timeout)
	defer cancel()
	select {
	case v.sem <- struct{}{}:
	case <-ctx.Done():
		return Result{}, ErrBusy
	}
	done := make(chan Result, 1)
	go func() {
		// The turn is given back when the check ends, even after a timeout, so
		// abandoned checks still count against the concurrency.
		defer func() { <-v.sem }()
		done <- v.checkJSON(raw)
	}()
	select {
	case r := <-done:
		return r, nil
	case <-ctx.Done():
		return Result{}, ErrTimeout
	}
}

func (v *Validator) checkJSON(raw []byte) Result {
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return Result{Issues: []Issue{{Path: "", Message: "is not valid JSON"}}}
	}
	return v.CheckValue(doc)
}

// CheckValue checks a decoded document (from jsonschema.UnmarshalJSON). It
// is getDocumentErrors: the version and required fields first, then the
// schema and the semantic checks on the document as the editor normalizes it.
func (v *Validator) CheckValue(doc any) Result {
	obj, ok := doc.(map[string]any)
	if !ok {
		return Result{Issues: []Issue{{Path: "", Message: "must be an object"}}}
	}
	var r Result
	if !v.isCurrentVersion(obj["schemaVersion"]) {
		r.UnsupportedVersion = true
		r.Issues = append(r.Issues, Issue{Path: "/schemaVersion", Message: "must be " + strconv.Itoa(v.SchemaVersion())})
	}
	var missing []string
	for _, field := range requiredFields {
		if value, present := obj[field]; !present || falsy(value) {
			missing = append(missing, field)
			r.Issues = append(r.Issues, Issue{Path: pointer(field), Message: "is required"})
		}
	}
	reported := map[string]bool{}
	for _, issue := range r.Issues {
		reported[issue.Path] = true
	}
	for _, issue := range v.collectIssues(normalize(obj), reported) {
		if !reported[issue.Path] {
			r.Issues = append(r.Issues, issue)
		}
	}
	return r
}

func (v *Validator) isCurrentVersion(value any) bool {
	n, ok := value.(json.Number)
	if !ok {
		return false
	}
	// JavaScript compares numbers as doubles, so 9.0 and 9e0 are 9 too.
	f, _ := strconv.ParseFloat(string(n), 64)
	return f == v.version
}

// falsy is JavaScript's !value for a JSON value.
func falsy(value any) bool {
	switch x := value.(type) {
	case nil:
		return true
	case bool:
		return !x
	case string:
		return x == ""
	case json.Number:
		f, _ := strconv.ParseFloat(string(x), 64)
		return f == 0
	}
	return false
}

// normalize builds the document the editor checks: only the known top-level
// fields, with missing or null scenes and assets as empty maps.
func normalize(obj map[string]any) map[string]any {
	out := map[string]any{}
	for _, field := range []string{"schemaVersion", "tokens", "pages", "nodes", "animations", "content", "site"} {
		if value, present := obj[field]; present {
			out[field] = value
		}
	}
	for _, field := range []string{"scenes", "assets"} {
		if value := obj[field]; value != nil {
			out[field] = value
		} else {
			out[field] = map[string]any{}
		}
	}
	return out
}

// collectIssues is the schema's errors, then the key/id, duplicate-id and
// locked-parent checks. A missing required property already reported is left out.
func (v *Validator) collectIssues(doc map[string]any, reported map[string]bool) []Issue {
	var issues []Issue
	if err := v.schema.Validate(doc); err != nil {
		var ve *jsonschema.ValidationError
		if !errors.As(err, &ve) {
			return []Issue{{Path: "", Message: err.Error()}}
		}
		issues = v.leafIssues(ve, reported, issues)
	}
	issues = append(issues, keyIDMismatches(doc)...)
	issues = append(issues, duplicateContentIDs(doc)...)
	return append(issues, childrenOfLocked(doc)...)
}

func (v *Validator) leafIssues(e *jsonschema.ValidationError, reported map[string]bool, issues []Issue) []Issue {
	if len(e.Causes) > 0 {
		for _, cause := range e.Causes {
			issues = v.leafIssues(cause, reported, issues)
		}
		return issues
	}
	at := pointer(e.InstanceLocation...)
	if req, ok := e.ErrorKind.(*kind.Required); ok && at == "" {
		// The editor drops "must have required property 'tokens'" when it has
		// reported /tokens as missing already.
		var left []string
		for _, name := range req.Missing {
			if !reported[pointer(name)] {
				left = append(left, name)
			}
		}
		if len(left) == 0 {
			return issues
		}
		e = &jsonschema.ValidationError{InstanceLocation: e.InstanceLocation, ErrorKind: &kind.Required{Missing: left}}
	}
	return append(issues, Issue{Path: at, Message: e.ErrorKind.LocalizedString(v.printer)})
}

// keyIDMismatches are entries of the id-keyed maps whose key is not their id.
func keyIDMismatches(doc map[string]any) []Issue {
	var issues []Issue
	for _, name := range idKeyedMaps {
		for _, kv := range entries(doc[name]) {
			entry, _ := kv.value.(map[string]any)
			if id, ok := entry["id"].(string); ok && id != kv.key {
				issues = append(issues, Issue{
					Path:    pointer(name, kv.key, "id"),
					Message: `id "` + id + `" does not match its key "` + kv.key + `"`,
				})
			}
		}
	}
	return issues
}

// duplicateContentIDs are posts or projects reusing an id taken earlier in their collection.
func duplicateContentIDs(doc map[string]any) []Issue {
	content, ok := doc["content"].(map[string]any)
	if !ok {
		return nil
	}
	var issues []Issue
	for _, kind := range []string{"posts", "projects"} {
		items, _ := content[kind].([]any)
		seen := map[string]bool{}
		for i, item := range items {
			obj, _ := item.(map[string]any)
			id, ok := obj["id"].(string)
			if !ok {
				continue
			}
			if seen[id] {
				issues = append(issues, Issue{Path: pointer("content", kind, strconv.Itoa(i), "id"), Message: `id "` + id + `" is used by another item`})
			}
			seen[id] = true
		}
	}
	return issues
}

// childrenOfLocked are nodes whose parent is a locked block. A locked block is
// a leaf: nothing under it is rendered or published, so a child there could
// only carry assets, styles or scenes the page never shows.
func childrenOfLocked(doc map[string]any) []Issue {
	nodes, ok := doc["nodes"].(map[string]any)
	if !ok {
		return nil
	}
	var issues []Issue
	for _, kv := range entries(nodes) {
		entry, _ := kv.value.(map[string]any)
		parentID, ok := entry["parentId"].(string)
		if !ok {
			continue
		}
		if parent, _ := nodes[parentID].(map[string]any); parent["type"] == "locked" {
			issues = append(issues, Issue{
				Path:    pointer("nodes", kv.key, "parentId"),
				Message: `parent "` + parentID + `" is a locked block`,
			})
		}
	}
	return issues
}

type keyValue struct {
	key   string
	value any
}

// entries is JavaScript's Object.entries for a JSON object or array, keys sorted.
func entries(value any) []keyValue {
	var out []keyValue
	switch x := value.(type) {
	case map[string]any:
		for k, v := range x {
			out = append(out, keyValue{k, v})
		}
		slices.SortFunc(out, func(a, b keyValue) int { return strings.Compare(a.key, b.key) })
	case []any:
		for i, v := range x {
			out = append(out, keyValue{strconv.Itoa(i), v})
		}
	}
	return out
}

// pointer is a JSON pointer (RFC 6901) to segments, as packages/document's pointer.
func pointer(segments ...string) string {
	var b strings.Builder
	for _, s := range segments {
		b.WriteByte('/')
		b.WriteString(strings.ReplaceAll(strings.ReplaceAll(s, "~", "~0"), "/", "~1"))
	}
	return b.String()
}
