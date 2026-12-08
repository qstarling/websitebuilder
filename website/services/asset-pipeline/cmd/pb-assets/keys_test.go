package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/uploadtoken"
)

func TestServeWithDeployKeys(t *testing.T) {
	dir := t.TempDir()
	keys := filepath.Join(dir, "keys.json")
	zero := make([]byte, 32)
	list := `[{"kid":"` + uploadtoken.KeyID(zero) + `","publicKey":"` + strings.Repeat("A", 43) + `"}]`
	if err := os.WriteFile(keys, []byte(list), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	// Deploy keys guard a server on the network as a token does.
	var stdout, stderr bytes.Buffer
	if code := run(ctx, []string{"serve", "-addr", "0.0.0.0:0", "-store", filepath.Join(dir, "s"), "-deploy-keys", keys}, &stdout, &stderr, noEnv); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	env := func(name string) string {
		switch name {
		case DeployKeysEnv:
			return keys
		case TokenEnv:
			return "legacy"
		}
		return ""
	}
	stderr.Reset()
	if code := run(ctx, []string{"serve", "-addr", "0.0.0.0:0", "-store", filepath.Join(dir, "s")}, &stdout, &stderr, env); code != 0 ||
		!strings.Contains(stderr.String(), "legacy upload token") {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	for _, file := range []string{filepath.Join(dir, "missing.json"), filepath.Join(dir, "s")} {
		if code := run(ctx, []string{"serve", "-store", filepath.Join(dir, "s2"), "-deploy-keys", file}, &stdout, &stderr, noEnv); code != 2 {
			t.Errorf("%s: exit %d", file, code)
		}
	}
}
