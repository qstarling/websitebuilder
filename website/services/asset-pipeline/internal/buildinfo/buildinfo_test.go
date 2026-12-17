package buildinfo

import (
	"bytes"
	"encoding/json"
	"runtime/debug"
	"strings"
	"testing"
)

func TestFill(t *testing.T) {
	stamped := &debug.BuildInfo{GoVersion: "go1.26.12", Main: debug.Module{Version: "(devel)"}, Settings: []debug.BuildSetting{
		{Key: "vcs.revision", Value: "1db3b6b0123456789abcdef0123456789abcdef0"},
		{Key: "vcs.time", Value: "2026-12-01T10:00:00Z"},
		{Key: "vcs.modified", Value: "true"},
	}}
	got := fill(Info{}, stamped)
	want := Info{Version: "dev", Commit: "1db3b6b0123456789abcdef0123456789abcdef0", Date: "2026-12-01T10:00:00Z", Go: "go1.26.12", Modified: true}
	if got != want {
		t.Errorf("from Go's stamp: %+v", got)
	}
	if s := got.String(); s != "dev (commit 1db3b6b01234, modified, 2026-12-01T10:00:00Z, go1.26.12)" {
		t.Errorf("String: %q", s)
	}
	// What the linker set wins; a module version stands in for a missing one.
	got = fill(Info{Version: "v1.2.3", Commit: "abc", Date: "2026-11-30T00:00:00Z"}, stamped)
	if got.Version != "v1.2.3" || got.Commit != "abc" || got.Date != "2026-11-30T00:00:00Z" {
		t.Errorf("ldflags: %+v", got)
	}
	if got := fill(Info{}, &debug.BuildInfo{Main: debug.Module{Version: "v0.9.0"}}); got.Version != "v0.9.0" {
		t.Errorf("module version: %+v", got)
	}
	if got := fill(Info{}, nil); got.String() != "dev" {
		t.Errorf("nothing known: %q", got.String())
	}
}

func TestCommand(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := Command("pb-x", nil, &stdout, &stderr); code != 0 || !strings.HasPrefix(stdout.String(), "pb-x ") {
		t.Errorf("version: %d %q", code, stdout.String())
	}
	stdout.Reset()
	var info Info
	if code := Command("pb-x", []string{"-json"}, &stdout, &stderr); code != 0 || json.Unmarshal(stdout.Bytes(), &info) != nil || info.Go == "" {
		t.Errorf("version -json: %d %q", code, stdout.String())
	}
	if code := Command("pb-x", []string{"extra"}, &stdout, &stderr); code != 2 || !strings.Contains(stderr.String(), "Usage: pb-x version") {
		t.Errorf("bad usage: %d %q", code, stderr.String())
	}
}
