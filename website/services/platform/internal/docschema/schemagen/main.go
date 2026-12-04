// Command schemagen copies website/schema/*.json into internal/docschema/schemas,
// so the service embeds the same schemas the TypeScript packages generate
// from. Run by go generate in internal/docschema; CI fails if the copies
// differ from the originals.
package main

import (
	"fmt"
	"os"
	"path/filepath"
)

const (
	source = "../../../../schema"
	target = "schemas"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "schemagen:", err)
		os.Exit(1)
	}
}

func run() error {
	files, err := filepath.Glob(filepath.Join(source, "*.json"))
	if err != nil {
		return err
	}
	if len(files) == 0 {
		return fmt.Errorf("no schemas in %s", source)
	}
	stale, err := filepath.Glob(filepath.Join(target, "*.json"))
	if err != nil {
		return err
	}
	for _, f := range stale {
		if err := os.Remove(f); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(target, 0o755); err != nil {
		return err
	}
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(target, filepath.Base(f)), data, 0o644); err != nil {
			return err
		}
	}
	return nil
}
