package server

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/gc"
)

// gcToken signs a token as pb-api's garbage collector would.
func gcToken(t *testing.T, edit func(map[string]any)) string {
	return uploadToken(t, func(c map[string]any) {
		c["sub"], c["act"] = "pb-api", []string{"gc"}
		delete(c, "qb")
		if edit != nil {
			edit(c)
		}
	})
}

func postMark(s http.Handler, token string, mark gc.Mark, zip bool) *httptest.ResponseRecorder {
	body, _ := json.Marshal(mark)
	req := httptest.NewRequest(http.MethodPost, "/v1/admin/gc", bytes.NewReader(body))
	if zip {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		zw.Write(body)
		zw.Close()
		req = httptest.NewRequest(http.MethodPost, "/v1/admin/gc", &buf)
		req.Header.Set("Content-Encoding", "gzip")
	}
	if token != "" {
		withToken(req, token)
	}
	return do(s, req)
}

func TestGCMark(t *testing.T) {
	s := newServer(t, func(c *Config) {
		c.DeployKeys = testKeys()
		c.Token = "legacy-token"
	})
	if rec := uploadWith(t, s, "x.jpg", testJPEG(t, 40, 40), uploadToken(t, nil)); rec.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	mark := gc.Mark{Instance: "inst_a", Live: gc.Live{IDs: []string{"img-0000000000000000"}}, DryRun: true}
	token := gcToken(t, nil)
	rec := postMark(s, token, mark, true)
	var report gc.Report
	if err := json.Unmarshal(rec.Body.Bytes(), &report); rec.Code != http.StatusOK || err != nil || report.Owned != 1 || !report.DryRun {
		t.Fatalf("mark: %d %s", rec.Code, rec.Body)
	}
	if rec := postMark(s, token, gc.Mark{Instance: "inst_a"}, false); rec.Code != http.StatusConflict || errorCode(t, rec) != "empty-live-set" {
		t.Errorf("empty: %d %s", rec.Code, rec.Body)
	}
	mark.DryRun = false
	if rec := postMark(s, token, mark, false); rec.Code != http.StatusOK {
		t.Fatalf("mark: %d %s", rec.Code, rec.Body)
	}
	// Past its token's expiry (within the leeway for clocks), a real mark is
	// refused; a dry run, which holds nothing, goes on.
	late := gcToken(t, func(c map[string]any) { c["exp"] = time.Now().Unix() - 10 })
	if rec := postMark(s, late, mark, false); rec.Code != http.StatusConflict || errorCode(t, rec) != "too-late" {
		t.Errorf("past the deadline: %d %s", rec.Code, rec.Body)
	}
	mark.DryRun = true
	if rec := postMark(s, late, mark, false); rec.Code != http.StatusOK {
		t.Errorf("a dry run past the deadline: %d %s", rec.Code, rec.Body)
	}
	mark.DryRun = false
	mark.Instance = "inst_b"
	if rec := postMark(s, token, mark, false); rec.Code != http.StatusConflict || errorCode(t, rec) != "foreign-instance" {
		t.Errorf("another instance: %d %s", rec.Code, rec.Body)
	}

	for name, tc := range map[string]struct {
		token  string
		status int
		code   string
	}{
		"upload token":   {uploadToken(t, nil), 403, "not-allowed"},
		"a user's token": {gcToken(t, func(c map[string]any) { c["sub"] = "usr_alice" }), 403, "not-allowed"},
		"more than gc":   {gcToken(t, func(c map[string]any) { c["act"] = []string{"gc", "upload"} }), 403, "not-allowed"},
		"wrong audience": {gcToken(t, func(c map[string]any) { c["aud"] = "pb-host"; c["site"] = "blog" }), 401, "token-invalid"},
		"legacy token":   {"legacy-token", 403, "not-allowed"},
		"no token":       {"", 401, "unauthorized"},
	} {
		if rec := postMark(s, tc.token, mark, false); rec.Code != tc.status || errorCode(t, rec) != tc.code {
			t.Errorf("%s: %d %s, want %d %s", name, rec.Code, rec.Body, tc.status, tc.code)
		}
	}
	if rec := uploadWith(t, s, "y.jpg", testJPEG(t, 30, 30), token); rec.Code != http.StatusForbidden {
		t.Errorf("a gc token uploaded: %d", rec.Code)
	}
	// Without pb-api's keys there is no garbage collector.
	if rec := postMark(newServer(t, func(c *Config) { c.Token = "legacy-token" }), "legacy-token", mark, false); rec.Code != http.StatusNotFound {
		t.Errorf("without deploy keys: %d", rec.Code)
	}
}
