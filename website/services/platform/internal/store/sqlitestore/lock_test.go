package sqlitestore_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/sqlitestore"
)

// A database opened by another name, through a symbolic link, shares its
// asset references lock, also when the link is the name that created it.
func TestAnotherNameSharesTheLock(t *testing.T) {
	for _, names := range [][]string{{"real.db", "alias.db"}, {"alias.db", "real.db"}} {
		t.Run(names[0]+" first", func(t *testing.T) { testSharedLock(t, names) })
	}
}

func testSharedLock(t *testing.T, names []string) {
	ctx := context.Background()
	dir := t.TempDir()
	target := filepath.Join(dir, "real.db")
	if err := os.Symlink(target, filepath.Join(dir, "alias.db")); err != nil {
		t.Skip(err)
	}
	stores := make([]*sqlitestore.Store, 2)
	for i, name := range names {
		s, err := sqlitestore.Open(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		stores[i] = s
	}
	release, through := make(chan struct{}), make(chan struct{})
	holding := make(chan struct{})
	go stores[1].HoldAssetRefs(ctx, func(store.Queries) error {
		close(holding)
		<-release
		return nil
	})
	<-holding
	go func() {
		_ = stores[0].RefTx(ctx, func(store.Queries) error { return nil })
		close(through)
	}()
	select {
	case <-through:
		t.Fatal("a write through the other name went on during the hold")
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	<-through
}
