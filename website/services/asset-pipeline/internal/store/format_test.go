package store

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFormat(t *testing.T) {
	root := t.TempDir()
	if n, err := ReadFormat(root); n != 0 || err != nil {
		t.Fatalf("a new store: %d %v", n, err)
	}
	if err := RaiseFormat(root, FormatCollected); err != nil {
		t.Fatal(err)
	}
	if n, err := ReadFormat(root); n != FormatCollected || err != nil {
		t.Fatalf("raised: %d %v", n, err)
	}
	// Never lowered.
	if err := RaiseFormat(root, 0); err != nil || mustRead(t, root) != "1\n" {
		t.Fatalf("lowered: %v", err)
	}
	if _, err := Open(root); err != nil {
		t.Fatalf("this release's format: %v", err)
	}
	// A newer release's store is refused, by Open and by Check.
	for _, text := range []string{"2\n", "x"} {
		if err := os.WriteFile(filepath.Join(root, FormatFile), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Open(root); err == nil || !strings.Contains(err.Error(), "format") {
			t.Errorf("%q: opened: %v", text, err)
		}
		if r, err := Check(root, false, time.Now()); err != nil || len(r.Problems) != 1 {
			t.Errorf("%q: check %+v %v", text, r, err)
		}
		if err := RaiseFormat(root, FormatCollected); text == "2\n" && err != nil || text == "x" && err == nil {
			t.Errorf("%q: raised: %v", text, err)
		}
	}
}

func mustRead(t *testing.T, root string) string {
	data, err := os.ReadFile(filepath.Join(root, FormatFile))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// A marker whose folder sync failed is synced again before it counts.
func TestRaiseFormatSyncsAnExistingMarkerAgain(t *testing.T) {
	root := t.TempDir()
	defer func(old func(string) error) { syncDir = old }(syncDir)
	fail := true
	syncs := 0
	syncDir = func(string) error {
		syncs++
		if fail {
			return errors.New("sync failed")
		}
		return nil
	}
	if err := RaiseFormat(root, FormatCollected); err == nil || mustRead(t, root) != "1\n" {
		t.Fatalf("the first sync failed: %v", err)
	}
	if err := RaiseFormat(root, FormatCollected); err == nil {
		t.Fatal("the marker counted without a sync")
	}
	fail = false
	if err := RaiseFormat(root, FormatCollected); err != nil || syncs != 3 {
		t.Fatalf("the retry: %v, %d syncs", err, syncs)
	}
}
