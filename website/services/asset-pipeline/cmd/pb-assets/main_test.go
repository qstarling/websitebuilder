package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/model/modeltest"
)

func noEnv(string) string { return "" }

func TestAddPrintsAssetRefs(t *testing.T) {
	dir := t.TempDir()
	img := image.NewNRGBA(image.Rect(0, 0, 120, 60))
	for x := range 120 {
		img.SetNRGBA(x, 10, color.NRGBA{255, 0, 0, 255})
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	src := filepath.Join(dir, "Logo.png")
	_ = os.WriteFile(src, buf.Bytes(), 0o644)

	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"add", "-store", filepath.Join(dir, "store"), "-widths", "60,120",
		"-formats", "webp", "-base-url", "https://cdn.example.com/", src}, &stdout, &stderr, noEnv)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	var refs map[string]struct {
		URL      string
		Variants []struct{ File string }
	}
	if err := json.Unmarshal(stdout.Bytes(), &refs); err != nil {
		t.Fatalf("%v: %s", err, stdout.String())
	}
	if len(refs) != 1 {
		t.Fatalf("refs %v", refs)
	}
	for _, ref := range refs {
		if !strings.HasPrefix(ref.URL, "https://cdn.example.com/files/logo-120w.") || len(ref.Variants) != 4 {
			t.Fatalf("ref %+v", ref)
		}
		for _, v := range ref.Variants {
			if _, err := os.Stat(filepath.Join(dir, "store", "files", v.File)); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func TestAddModel(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "Robot.glb")
	_ = os.WriteFile(src, modeltest.GLB(t, modeltest.Sphere(t, 8)), 0o644)
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"add", "-store", filepath.Join(dir, "store"), "-model-simplify", "0.5", src},
		&stdout, &stderr, noEnv)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	var refs map[string]struct {
		Type  string
		URL   string
		Model struct{ File string }
	}
	if err := json.Unmarshal(stdout.Bytes(), &refs); err != nil || len(refs) != 1 {
		t.Fatalf("%v: %s", err, stdout.String())
	}
	for id, ref := range refs {
		if !strings.HasPrefix(id, "mdl-") || ref.Type != "model" || !strings.HasPrefix(ref.Model.File, "robot.") {
			t.Fatalf("%s: %+v", id, ref)
		}
		if _, err := os.Stat(filepath.Join(dir, "store", "files", ref.Model.File)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAddReportsBadFiles(t *testing.T) {
	dir := t.TempDir()
	bad := filepath.Join(dir, "notes.txt")
	_ = os.WriteFile(bad, []byte("hello"), 0o644)
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"add", "-store", filepath.Join(dir, "s"), bad, filepath.Join(dir, "missing.png")},
		&stdout, &stderr, noEnv)
	if code != 1 || !strings.Contains(stderr.String(), "unsupported image format") {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
}

func TestUsageErrors(t *testing.T) {
	cases := map[string][]string{
		"no command":        {},
		"unknown command":   {"resize"},
		"add without files": {"add"},
		"bad widths":        {"add", "-widths", "abc", "x.png"},
		"bad format":        {"add", "-formats", "bmp", "x.png"},
		"public token":      {"serve", "-addr", "0.0.0.0:0"},
		"bad public url":    {"serve", "-public-url", "ftp://x"},
		// H1: with *, every website could upload; it needs a token.
		"any origin, no token":   {"serve", "-allow-origin", "*"},
		"no memory budget":       {"serve", "-memory-budget-mb", "0"},
		"no uploads per hour":    {"serve", "-uploads-per-hour", "0"},
		"bad simplify":           {"add", "-model-simplify", "2", "x.glb"},
		"too much model memory":  {"add", "-model-memory-mb", "5000", "x.glb"},
		"bad log format":         {"serve", "-log-format", "yaml"},
		"check with arguments":   {"check", "x"},
		"backup without -out":    {"backup"},
		"health with arguments":  {"health", "x"},
		"version with arguments": {"version", "x"},
		"gc without a command":   {"gc"},
		"gc restore without id":  {"gc", "restore"},
		"bad gc grace":           {"serve", "-gc-grace", "soon"},
		"bad gc fraction":        {"serve", "-gc-max-fraction", "2"},
	}
	for name, args := range cases {
		var stdout, stderr bytes.Buffer
		if code := run(context.Background(), args, &stdout, &stderr, noEnv); code != 2 {
			t.Errorf("%s: exit %d (%s)", name, code, stderr.String())
		}
	}
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), []string{"--help"}, &stdout, &stderr, noEnv); code != 0 {
		t.Errorf("--help: exit %d", code)
	}
}

func TestServeStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var stdout, stderr bytes.Buffer
	code := run(ctx, []string{"serve", "-addr", "127.0.0.1:0", "-store", t.TempDir()}, &stdout, &stderr, noEnv)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
}

func TestServeLogsJSONWithoutTheToken(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var stdout, stderr bytes.Buffer
	env := func(name string) string {
		if name == TokenEnv {
			return "s3cret-token"
		}
		return ""
	}
	code := run(ctx, []string{"serve", "-addr", "127.0.0.1:0", "-store", t.TempDir(), "-log-format", "json"}, &stdout, &stderr, env)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	var line struct {
		Msg   string `json:"msg"`
		Token bool   `json:"token"`
	}
	if err := json.Unmarshal([]byte(strings.SplitN(stderr.String(), "\n", 2)[0]), &line); err != nil || line.Msg != "asset pipeline listening" || !line.Token {
		t.Fatalf("first line %q: %v", stderr.String(), err)
	}
	if strings.Contains(stderr.String(), "s3cret") {
		t.Errorf("the token was logged: %s", stderr.String())
	}
}

func TestIsLoopback(t *testing.T) {
	for addr, want := range map[string]bool{
		"127.0.0.1:8787": true, "localhost:1": true, "[::1]:80": true,
		"0.0.0.0:80": false, ":8787": false, "example.com:80": false, "nonsense": false,
	} {
		if got := isLoopback(addr); got != want {
			t.Errorf("isLoopback(%q) = %v", addr, got)
		}
	}
}
