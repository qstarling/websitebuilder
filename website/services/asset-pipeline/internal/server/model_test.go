package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/qmuntal/gltf"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
)

func testGLB(t *testing.T) []byte {
	t.Helper()
	doc := modeltest.Sphere(t, 8)
	modeltest.AddTexture(t, doc, "image/png", modeltest.PNG(t, 16, 16))
	return modeltest.GLB(t, doc)
}

func TestModelUploadThenFetch(t *testing.T) {
	s := newServer(t, nil)
	data := testGLB(t)
	rec := do(s, multipartUpload(t, "file", "Desk Lamp.glb", data))
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	ref := decodeRef(t, rec)
	if ref.ID != pipeline.ModelIDFor(data) || ref.Type != "model" || ref.MimeType != model.MimeType ||
		ref.Model == nil || ref.Width != 0 || len(ref.Variants) != 0 {
		t.Fatalf("ref %+v", ref)
	}
	if ref.URL != "https://assets.example.com/files/"+ref.Model.File || !strings.HasPrefix(ref.Model.File, "desk-lamp.") {
		t.Fatalf("url %q, file %q", ref.URL, ref.Model.File)
	}
	if ref.Model.Triangles != 128 || ref.Model.Textures != 1 {
		t.Fatalf("model %+v", ref.Model)
	}

	again := do(s, multipartUpload(t, "file", "copy.glb", data))
	if again.Code != http.StatusOK || decodeRef(t, again).URL != ref.URL {
		t.Fatalf("second upload: %d %s", again.Code, again.Body)
	}
	if got := do(s, httptest.NewRequest(http.MethodGet, "/v1/assets/"+ref.ID, nil)); got.Code != http.StatusOK {
		t.Fatalf("get asset: %d", got.Code)
	}

	file := do(s, httptest.NewRequest(http.MethodGet, "/files/"+ref.Model.File, nil))
	h := file.Header()
	if file.Code != http.StatusOK || h.Get("Content-Type") != model.MimeType || file.Body.Len() != ref.Model.Bytes ||
		h.Get("Cache-Control") != "public, max-age=31536000, immutable" || !bytes.HasPrefix(file.Body.Bytes(), []byte("glTF")) {
		t.Fatalf("file: %d %v, %d bytes", file.Code, h, file.Body.Len())
	}
}

// Any page may read a model, as a 3D viewer's fetch() needs; image variants
// keep the editor-only CORS answer.
func TestModelFilesAllowAnyOrigin(t *testing.T) {
	s := newServer(t, nil)
	ref := decodeRef(t, do(s, multipartUpload(t, "file", "m.glb", testGLB(t))))
	for _, origin := range []string{"", "https://published.example", "http://localhost:5173"} {
		req := httptest.NewRequest(http.MethodGet, "/files/"+ref.Model.File, nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if rec := do(s, req); rec.Header().Get("Access-Control-Allow-Origin") != "*" {
			t.Errorf("origin %q: %v", origin, rec.Header())
		}
	}
	img := decodeRef(t, do(s, multipartUpload(t, "file", "x.jpg", testJPEG(t, 40, 40))))
	req := httptest.NewRequest(http.MethodGet, strings.TrimPrefix(img.URL, "https://assets.example.com"), nil)
	req.Header.Set("Origin", "https://published.example")
	if rec := do(s, req); rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Errorf("an image variant allows another origin: %v", rec.Header())
	}
}

func TestModelUploadFromAnotherOriginIsRefused(t *testing.T) {
	s := newServer(t, nil)
	data := testGLB(t)
	req := multipartUpload(t, "file", "m.glb", data)
	req.Header.Set("Origin", "https://evil.example")
	if rec := do(s, req); rec.Code != http.StatusForbidden || errorCode(t, rec) != "forbidden-origin" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	raw := httptest.NewRequest(http.MethodPost, "/v1/assets?name=m.glb", bytes.NewReader(data))
	if rec := do(s, raw); rec.Code != http.StatusForbidden || errorCode(t, rec) != "missing-upload-header" {
		t.Fatalf("no upload header: %d %s", rec.Code, rec.Body)
	}
	if _, err := s.cfg.Store.Get(pipeline.ModelIDFor(data)); err == nil {
		t.Fatal("a refused model was stored")
	}
}

func TestModelUploadErrors(t *testing.T) {
	s := newServer(t, func(c *Config) { c.MaxUploadBytes = 1024 })
	draco := modeltest.Sphere(t, 8)
	draco.ExtensionsUsed = []string{"KHR_draco_mesh_compression"}
	required := modeltest.Sphere(t, 2)
	required.ExtensionsUsed, required.ExtensionsRequired = []string{"EXT_unknown"}, []string{"EXT_unknown"}
	external := modeltest.Sphere(t, 2)
	external.Buffers[0].URI = "geometry.bin"
	deep := modeltest.Sphere(t, 2)
	deep.Nodes = append(deep.Nodes, &gltf.Node{Children: []int{0}})
	deep.Nodes[0].Children = []int{1}
	cases := []struct {
		name string
		data []byte
		code string
	}{
		// Larger than the image limit, within the model limit.
		{"glb over the image limit", testGLB(t), ""},
		{"truncated", testGLB(t)[:100], "corrupt-model"},
		{"external buffer", modeltest.JSON(t, external), "corrupt-model"},
		{"node cycle", modeltest.GLB(t, deep), "corrupt-model"},
		{"Draco", modeltest.GLB(t, draco), "unsupported-extension"},
		{"unknown required extension", modeltest.GLB(t, required), "unsupported-extension"},
	}
	for _, tc := range cases {
		rec := do(s, multipartUpload(t, "file", "m.glb", tc.data))
		if tc.code == "" {
			if rec.Code != http.StatusCreated {
				t.Errorf("%s: %d %s", tc.name, rec.Code, rec.Body)
			}
			continue
		}
		if rec.Code != http.StatusUnprocessableEntity || errorCode(t, rec) != tc.code {
			t.Errorf("%s: %d %s", tc.name, rec.Code, rec.Body)
		}
	}
}

func TestModelTooComplexAndTooLarge(t *testing.T) {
	opts := model.DefaultOptions()
	opts.Limits.MaxTriangles = 10
	opts.Limits.MaxBytes = 4096
	models, err := model.NewProcessor(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	defer models.Close(t.Context())
	s := newServer(t, func(c *Config) { c.Models = models })
	rec := do(s, multipartUpload(t, "file", "m.glb", modeltest.GLB(t, modeltest.Sphere(t, 4))))
	if rec.Code != http.StatusUnprocessableEntity || errorCode(t, rec) != "model-too-complex" ||
		!strings.Contains(rec.Body.String(), "32 triangles") {
		t.Fatalf("too complex: %d %s", rec.Code, rec.Body)
	}
	if rec := do(s, multipartUpload(t, "file", "m.glb", testGLB(t))); rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("too large: %d %s", rec.Code, rec.Body)
	}
}

// A model takes gltfpack's whole memory cap from the budget, however small
// it is, since a hostile one can use all of it. With half of a 1 GB budget
// taken, a tiny model waits; once it is free, the model runs.
func TestModelWaitsForTheMemoryBudget(t *testing.T) {
	s := newServer(t, func(c *Config) { c.MemoryBudget = 1 << 30 })
	held, err := s.memory.acquire(t.Context(), 512<<20)
	if err != nil {
		t.Fatal(err)
	}
	data := modeltest.GLB(t, modeltest.Sphere(t, 2))
	ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel()
	rec := do(s, multipartUpload(t, "file", "m.glb", data).WithContext(ctx))
	if rec.Body.Len() != 0 {
		t.Fatalf("the model did not wait: %d %s", rec.Code, rec.Body)
	}
	s.memory.release(held)
	if rec := do(s, multipartUpload(t, "file", "m.glb", data)); rec.Code != http.StatusCreated {
		t.Fatalf("after the budget was freed: %d %s", rec.Code, rec.Body)
	}
}

func TestModelsDisabled(t *testing.T) {
	s := newServer(t, func(c *Config) { c.Models = nil })
	rec := do(s, multipartUpload(t, "file", "m.glb", modeltest.GLB(t, modeltest.Sphere(t, 2))))
	if rec.Code != http.StatusUnsupportedMediaType || errorCode(t, rec) != "unsupported-format" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}
