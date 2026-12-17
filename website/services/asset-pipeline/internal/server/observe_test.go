package server

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/observe"
)

// loggedServer is a server that logs JSON into the returned buffer.
func loggedServer(t *testing.T, token string) (*Server, *bytes.Buffer) {
	t.Helper()
	var logs bytes.Buffer
	s := newServer(t, func(c *Config) {
		c.Token = token
		c.Logger = slog.New(slog.NewJSONHandler(&logs, nil))
	})
	return s, &logs
}

// logLines decodes the JSON lines in logs.
func logLines(t *testing.T, logs *bytes.Buffer) []map[string]any {
	t.Helper()
	var lines []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("log line %q: %v", line, err)
		}
		lines = append(lines, entry)
	}
	return lines
}

func TestRequestIDIsKeptOrMadeAndLogged(t *testing.T) {
	s, logs := loggedServer(t, "")
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.Header.Set(observe.RequestIDHeader, "proxy-42")
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	if got := rec.Header().Get(observe.RequestIDHeader); got != "proxy-42" {
		t.Errorf("X-Request-ID = %q, want the incoming one", got)
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/assets/img-0000000000000000", nil)
	req.Header.Set(observe.RequestIDHeader, "bad id\nwith a newline")
	rec = httptest.NewRecorder()
	s.ServeHTTP(rec, req)
	made := rec.Header().Get(observe.RequestIDHeader)
	if len(made) != 32 {
		t.Errorf("X-Request-ID = %q, want a new one in place of the malformed one", made)
	}

	lines := logLines(t, logs)
	if len(lines) != 2 {
		t.Fatalf("want one line per request, got %v", lines)
	}
	first, second := lines[0], lines[1]
	if first["msg"] != "request" || first["request_id"] != "proxy-42" || first["route"] != "GET /healthz" || first["status"] != float64(200) {
		t.Errorf("first line: %v", first)
	}
	if second["request_id"] != made || second["route"] != "GET /v1/assets/{id}" || second["status"] != float64(404) {
		t.Errorf("second line: %v", second)
	}
}

func TestLogsNeverHoldTheToken(t *testing.T) {
	const secret = "s3cret-upload-token"
	s, logs := loggedServer(t, secret)
	// A good upload, a refused one, and a token in places it does not belong.
	ok := multipartUpload(t, "file", "photo.jpg", testJPEG(t, 80, 60))
	ok.Header.Set("Authorization", "Bearer "+secret)
	bad := multipartUpload(t, "file", "photo.jpg", []byte("not an image"))
	bad.Header.Set("Authorization", "Bearer "+secret)
	wrong := multipartUpload(t, "file", "photo.jpg", testJPEG(t, 8, 8))
	wrong.Header.Set("Authorization", "Bearer "+secret+"-wrong")
	query := httptest.NewRequest(http.MethodGet, "/v1/assets/x?token="+secret, nil)
	query.Header.Set(observe.RequestIDHeader, "id")
	for _, req := range []*http.Request{ok, bad, wrong, query} {
		s.ServeHTTP(httptest.NewRecorder(), req)
	}
	metrics := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	metrics.Header.Set("Authorization", "Bearer "+secret)
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, metrics)

	if strings.Contains(logs.String(), "s3cret") || strings.Contains(rec.Body.String(), "s3cret") {
		t.Errorf("the token reached the logs or the metrics:\n%s\n%s", logs.String(), rec.Body.String())
	}
	if !strings.Contains(logs.String(), `"msg":"upload"`) || !strings.Contains(logs.String(), `"msg":"upload rejected"`) {
		t.Errorf("the uploads were not logged:\n%s", logs.String())
	}
}

func TestHandlerLinesCarryTheRequestID(t *testing.T) {
	s, logs := loggedServer(t, "")
	req := multipartUpload(t, "file", "photo.jpg", testJPEG(t, 80, 60))
	req.Header.Set(observe.RequestIDHeader, "up-1")
	s.ServeHTTP(httptest.NewRecorder(), req)
	for _, line := range logLines(t, logs) {
		if line["request_id"] != "up-1" {
			t.Errorf("line without the request's ID: %v", line)
		}
	}
}

func TestMetrics(t *testing.T) {
	s, _ := loggedServer(t, "tok")
	get := func(path, token string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec := httptest.NewRecorder()
		s.ServeHTTP(rec, req)
		return rec
	}
	get("/healthz", "")
	get("/files/nope.png", "")
	upload := multipartUpload(t, "file", "photo.jpg", testJPEG(t, 80, 60))
	upload.Header.Set("Authorization", "Bearer tok")
	s.ServeHTTP(httptest.NewRecorder(), upload)

	if rec := get("/metrics", ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("metrics without the token: %d", rec.Code)
	}
	rec := get("/metrics", "tok")
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != observe.ContentType {
		t.Fatalf("metrics: %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	body := rec.Body.String()
	for _, want := range []string{
		`pb_assets_http_requests_total{route="GET /healthz",status="200"} 1`,
		`pb_assets_http_requests_total{route="GET /files/{name}",status="404"} 1`,
		`pb_assets_http_requests_total{route="POST /v1/assets",status="201"} 1`,
		`pb_assets_http_requests_total{route="GET /metrics",status="401"} 1`,
		`pb_assets_http_request_duration_seconds_count{route="POST /v1/assets"} 1`,
		`pb_assets_memory_budget_wait_seconds_count{kind="image"} 1`,
		"pb_assets_uploads_waiting 0",
		"pb_assets_uploads_active 0",
		"pb_assets_memory_budget_waiting 0",
		"pb_assets_memory_budget_used_bytes 0",
		"pb_assets_memory_budget_bytes 2.147483648e+09",
		`pb_assets_build_info{version="dev",commit="",goversion="` + runtime.Version() + `"} 1`,
	} {
		if !strings.Contains(body, want+"\n") {
			t.Errorf("metrics lack %q:\n%s", want, body)
		}
	}
}
