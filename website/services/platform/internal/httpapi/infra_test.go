package httpapi

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

func TestHeadersOnEveryAnswer(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	c := h.anonymous()
	for _, r := range []response{
		c.do("GET", "/healthz", nil),
		c.do("GET", api+"/session", nil),
		c.do("GET", api+"/nowhere", nil),
		c.do("POST", api+"/auth/login/begin", map[string]any{}, "Origin", "https://evil.example"),
	} {
		want := map[string]string{
			"Content-Security-Policy": "default-src 'none'", "X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
		}
		for k, v := range want {
			if got := r.header.Get(k); got != v {
				t.Errorf("%s: %q", k, got)
			}
		}
		if len(r.header.Get("X-Request-ID")) != 32 {
			t.Errorf("request ID %q", r.header.Get("X-Request-ID"))
		}
	}
	r := c.do("GET", "/healthz", nil, "X-Request-ID", "proxy-123:abc")
	if r.header.Get("X-Request-ID") != "proxy-123:abc" {
		t.Errorf("the client's request ID was not kept: %q", r.header.Get("X-Request-ID"))
	}
	r = c.do("GET", "/healthz", nil, "X-Request-ID", "bad id\"")
	if strings.Contains(r.header.Get("X-Request-ID"), "bad") {
		t.Error("an invalid request ID was echoed")
	}
}

func TestRoutingErrors(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	c := h.anonymous()
	expect(t, c.do("GET", api+"/nowhere", nil), http.StatusNotFound, "not-found")
	r := c.do("PUT", api+"/session", map[string]any{})
	expect(t, r, http.StatusMethodNotAllowed, "method-not-allowed")
	if !strings.Contains(r.header.Get("Allow"), "GET") {
		t.Errorf("Allow %q", r.header.Get("Allow"))
	}
	expect(t, c.do("GET", "/readyz", nil), http.StatusOK, "")
	expect(t, c.do("GET", "/healthz", nil), http.StatusOK, "")
}

func TestMetrics(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	c := h.anonymous()
	h.signUp("alice")
	expect(t, c.do("GET", "/metrics", nil), http.StatusUnauthorized, "unauthenticated")
	expect(t, c.do("GET", "/metrics", nil, "Authorization", "Bearer wrong"), http.StatusUnauthorized, "unauthenticated")
	r := c.do("GET", "/metrics", nil, "Authorization", "Bearer metrics-token-for-tests")
	expect(t, r, http.StatusOK, "")
	for _, name := range []string{
		"pb_api_http_requests_total{route=\"POST /api/v1/auth/register/finish\",status=\"201\"} 1",
		"pb_api_http_request_duration_seconds_bucket", "pb_api_auth_events_total{kind=\"register\",result=\"ok\"} 1",
		"pb_api_db_open_connections", "# TYPE pb_api_rate_limited_total counter",
		"# TYPE pb_api_document_validation_seconds histogram", "# TYPE pb_api_revisions_created_total counter",
	} {
		if !strings.Contains(string(r.body), name) {
			t.Errorf("metrics lack %s", name)
		}
	}
	off := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.MetricsToken = "" })
	expect(t, off.anonymous().do("GET", "/metrics", nil), http.StatusNotFound, "not-found")
}

func TestEditor(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html><title>editor</title>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "app.js"), []byte("console.log(1)"), 0o644); err != nil {
		t.Fatal(err)
	}
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) {
		c.Editor = EditorConfig{Dir: dir, AssetsURL: "http://localhost:8787", HostURL: "https://host.example.net", Dev: true}
	})
	c := h.anonymous()
	for _, path := range []string{"/", "/projects/prj_x", "/app.js"} {
		r := c.do("GET", path, nil)
		expect(t, r, http.StatusOK, "")
		csp := r.header.Get("Content-Security-Policy")
		for _, part := range []string{
			"connect-src 'self' data: blob: http://localhost:8787 https://host.example.net http://localhost:* http://127.0.0.1:*",
			"img-src 'self' https: data: blob: http://localhost:8787 http://localhost:*",
			"script-src 'self' 'wasm-unsafe-eval'", "form-action 'none'", "frame-ancestors 'none'", "object-src 'none'",
		} {
			if !strings.Contains(csp, part) {
				t.Errorf("%s: CSP %q lacks %q", path, csp, part)
			}
		}
	}
	if r := c.do("GET", "/projects/prj_x", nil); !strings.Contains(string(r.body), "<title>editor</title>") {
		t.Error("a route of the editor did not get its page")
	}
	expect(t, c.do("POST", "/", map[string]any{}), http.StatusMethodNotAllowed, "method-not-allowed")
	// The API keeps its own headers.
	if r := c.do("GET", "/healthz", nil); r.header.Get("Content-Security-Policy") != "default-src 'none'" {
		t.Error("the API lost its CSP")
	}
	if !strings.Contains(EditorCSP(EditorConfig{}), "connect-src 'self' data: blob:;") {
		t.Errorf("without services: %s", EditorCSP(EditorConfig{}))
	}
}
