package server

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/imaging"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

func testJPEG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			img.Set(x, y, color.RGBA{uint8(x), uint8(y), 99, 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// quietLog discards what tests log.
var quietLog = slog.New(slog.NewTextHandler(io.Discard, nil))

func newServer(t *testing.T, mutate func(*Config)) *Server {
	t.Helper()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	opts := pipeline.DefaultOptions()
	opts.Widths = []int{64, 128}
	opts.Modern = []imaging.Output{imaging.OutWebP}
	models, err := model.NewProcessor(context.Background(), model.DefaultOptions())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = models.Close(context.Background()) })
	cfg := Config{
		Store: st, Options: opts, Models: models, PublicURL: "https://assets.example.com/",
		AllowedOrigins: []string{"http://localhost:5173"},
		// httptest.NewRequest's default Host.
		AllowedHosts: []string{"example.com"},
		Logger:       quietLog,
	}
	if mutate != nil {
		mutate(&cfg)
	}
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func multipartUpload(t *testing.T, field, name string, data []byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("note", "ignored")
	fw, _ := mw.CreateFormFile(field, name)
	_, _ = fw.Write(data)
	_ = mw.Close()
	req := httptest.NewRequest(http.MethodPost, "/v1/assets", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set(UploadHeader, "1")
	return req
}

func withUploadHeader(req *http.Request) *http.Request {
	req.Header.Set(UploadHeader, "1")
	return req
}

func do(s http.Handler, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	return rec
}

func decodeRef(t *testing.T, rec *httptest.ResponseRecorder) pipeline.Ref {
	t.Helper()
	var ref pipeline.Ref
	if err := json.Unmarshal(rec.Body.Bytes(), &ref); err != nil {
		t.Fatalf("%v: %s", err, rec.Body)
	}
	return ref
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct{ Error apiError }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("%v: %s", err, rec.Body)
	}
	return body.Error.Code
}

func TestUploadThenFetch(t *testing.T) {
	s := newServer(t, nil)
	data := testJPEG(t, 200, 100)

	rec := do(s, multipartUpload(t, "file", "Team Photo.jpg", data))
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	ref := decodeRef(t, rec)
	if ref.ID != pipeline.IDFor(data) || ref.Width != 200 || ref.Height != 100 || len(ref.Variants) != 4 {
		t.Fatalf("ref %+v", ref)
	}
	if !strings.HasPrefix(ref.URL, "https://assets.example.com/files/team-photo-128w.") {
		t.Fatalf("url %q", ref.URL)
	}

	// The same image again is the same asset, not processed twice.
	again := do(s, multipartUpload(t, "file", "copy.jpg", data))
	if again.Code != http.StatusOK || decodeRef(t, again).URL != ref.URL {
		t.Fatalf("second upload: %d %s", again.Code, again.Body)
	}

	got := do(s, httptest.NewRequest(http.MethodGet, "/v1/assets/"+ref.ID, nil))
	if got.Code != http.StatusOK || decodeRef(t, got).URL != ref.URL {
		t.Fatalf("get asset: %d %s", got.Code, got.Body)
	}

	for _, v := range ref.Variants {
		path := strings.TrimPrefix(v.URL, "https://assets.example.com")
		file := do(s, httptest.NewRequest(http.MethodGet, path, nil))
		if file.Code != http.StatusOK {
			t.Fatalf("%s: %d", path, file.Code)
		}
		h := file.Header()
		if h.Get("Content-Type") != v.MimeType || h.Get("Cache-Control") != "public, max-age=31536000, immutable" ||
			h.Get("X-Content-Type-Options") != "nosniff" || file.Body.Len() != v.Bytes {
			t.Fatalf("%s headers %v, %d bytes", path, h, file.Body.Len())
		}
		cond := httptest.NewRequest(http.MethodGet, path, nil)
		cond.Header.Set("If-None-Match", h.Get("ETag"))
		if r := do(s, cond); r.Code != http.StatusNotModified {
			t.Fatalf("conditional GET: %d", r.Code)
		}
	}
}

func TestRawBodyUpload(t *testing.T) {
	s := newServer(t, nil)
	req := httptest.NewRequest(http.MethodPost, "/v1/assets?name=raw.jpg", bytes.NewReader(testJPEG(t, 100, 100)))
	req.Header.Set("Content-Type", "image/jpeg")
	req.Header.Set(UploadHeader, "1")
	rec := do(s, req)
	if rec.Code != http.StatusCreated || !strings.Contains(decodeRef(t, rec).URL, "/raw-100w.") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestUploadErrors(t *testing.T) {
	s := newServer(t, func(c *Config) { c.MaxUploadBytes = 2048 })
	cases := []struct {
		name   string
		req    *http.Request
		status int
		code   string
	}{
		{"svg", multipartUpload(t, "file", "x.svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg"/>`)), 415, "unsupported-format"},
		{"text", multipartUpload(t, "file", "x.txt", []byte("hello")), 415, "unsupported-format"},
		{"corrupt", multipartUpload(t, "file", "x.jpg", testJPEG(t, 20, 20)[:300]), 422, "corrupt"},
		{"too large", multipartUpload(t, "file", "x.jpg", bytes.Repeat([]byte{0xFF}, 100_000)), 413, "too-large"},
		{"no file field", multipartUpload(t, "image", "x.jpg", testJPEG(t, 20, 20)), 400, "bad-request"},
		{"empty", withUploadHeader(httptest.NewRequest(http.MethodPost, "/v1/assets", nil)), 400, "empty"},
	}
	for _, tc := range cases {
		rec := do(s, tc.req)
		if rec.Code != tc.status || errorCode(t, rec) != tc.code {
			t.Errorf("%s: %d %s", tc.name, rec.Code, rec.Body)
		}
	}
}

func TestTooManyPixels(t *testing.T) {
	s := newServer(t, func(c *Config) { c.Options.Limits.MaxPixels = 100 })
	rec := do(s, multipartUpload(t, "file", "x.jpg", testJPEG(t, 20, 20)))
	if rec.Code != 422 || errorCode(t, rec) != "too-many-pixels" {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestToken(t *testing.T) {
	s := newServer(t, func(c *Config) { c.Token = "s3cret" })
	data := testJPEG(t, 50, 50)
	if rec := do(s, multipartUpload(t, "file", "x.jpg", data)); rec.Code != http.StatusUnauthorized {
		t.Fatalf("no token: %d", rec.Code)
	}
	wrong := multipartUpload(t, "file", "x.jpg", data)
	wrong.Header.Set("Authorization", "Bearer nope")
	if rec := do(s, wrong); rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token: %d", rec.Code)
	}
	right := multipartUpload(t, "file", "x.jpg", data)
	right.Header.Set("Authorization", "Bearer s3cret")
	rec := do(s, right)
	if rec.Code != http.StatusCreated {
		t.Fatalf("right token: %d %s", rec.Code, rec.Body)
	}
	// Reading never needs the token.
	if r := do(s, httptest.NewRequest(http.MethodGet, "/v1/assets/"+decodeRef(t, rec).ID, nil)); r.Code != http.StatusOK {
		t.Fatalf("get: %d", r.Code)
	}
}

func TestNotFound(t *testing.T) {
	s := newServer(t, nil)
	for _, path := range []string{
		"/v1/assets/img-0000000000000000", "/v1/assets/..%2f..%2fetc", "/files/..%2fassets%2fx.json",
		"/files/pic-1w.000000000000.jpg", "/nope",
	} {
		if rec := do(s, httptest.NewRequest(http.MethodGet, path, nil)); rec.Code != http.StatusNotFound {
			t.Errorf("%s: %d", path, rec.Code)
		}
	}
}

func TestCORS(t *testing.T) {
	s := newServer(t, nil)
	pre := httptest.NewRequest(http.MethodOptions, "/v1/assets", nil)
	pre.Header.Set("Origin", "http://localhost:5173")
	pre.Header.Set("Access-Control-Request-Method", "POST")
	rec := do(s, pre)
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != "http://localhost:5173" ||
		!strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), "Authorization") ||
		!strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), UploadHeader) {
		t.Fatalf("allowed origin: %d %v", rec.Code, rec.Header())
	}
	// Files vary by Origin even when fetched without one, so caches keep the two answers apart.
	plain := do(s, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if plain.Header().Get("Vary") != "Origin" || plain.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("no origin: %v", plain.Header())
	}
	other := httptest.NewRequest(http.MethodOptions, "/v1/assets", nil)
	other.Header.Set("Origin", "https://evil.example")
	if rec := do(s, other); rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("other origin allowed: %v", rec.Header())
	}

	any := newServer(t, func(c *Config) { c.AllowedOrigins = []string{"*"} })
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.Header.Set("Origin", "https://anywhere.example")
	if rec := do(any, req); rec.Header().Get("Access-Control-Allow-Origin") != "*" || rec.Body.String() != "ok\n" {
		t.Fatalf("wildcard: %v %q", rec.Header(), rec.Body)
	}
}

func TestIngestReprocessesWhenOptionsChange(t *testing.T) {
	st, _ := store.Open(t.TempDir())
	data := testJPEG(t, 100, 100)
	opts := pipeline.DefaultOptions()
	opts.Widths = []int{50, 100}
	opts.Modern = nil
	first, created, err := Ingest(st, data, "a.jpg", opts)
	if err != nil || !created || len(first.Variants) != 2 {
		t.Fatalf("first: %v %v %d", err, created, len(first.Variants))
	}
	if _, created, _ := Ingest(st, data, "a.jpg", opts); created {
		t.Fatal("same options processed again")
	}
	opts.Modern = []imaging.Output{imaging.OutWebP}
	second, created, err := Ingest(st, data, "a.jpg", opts)
	if err != nil || !created || len(second.Variants) != 4 {
		t.Fatalf("new options: %v %v %d", err, created, len(second.Variants))
	}
}

func TestIngestOfAStoredAssetRenewsIt(t *testing.T) {
	st, _ := store.Open(t.TempDir())
	data := testJPEG(t, 100, 100)
	first, _, err := Ingest(st, data, "a.jpg", pipeline.DefaultOptions())
	if err != nil {
		t.Fatal(err)
	}
	record := filepath.Join(st.Root(), "assets", first.ID+".json")
	old := time.Now().AddDate(-1, 0, 0)
	if err := os.Chtimes(record, old, old); err != nil {
		t.Fatal(err)
	}
	if _, created, err := Ingest(st, data, "a.jpg", pipeline.DefaultOptions()); err != nil || created {
		t.Fatalf("%v %v", created, err)
	}
	// The garbage collector's grace period starts again: on disk, so a restart keeps it.
	if info, err := os.Stat(record); err != nil || time.Since(info.ModTime()) > time.Hour {
		t.Fatalf("the record was not renewed: %v", err)
	}
}

func TestFormatMB(t *testing.T) {
	for n, want := range map[int64]string{25 << 20: "25 MB", 2048: "2 KB", 3 << 19: "1.5 MB"} {
		if got := formatMB(n); got != want {
			t.Errorf("formatMB(%d) = %q, want %q", n, got, want)
		}
	}
}
