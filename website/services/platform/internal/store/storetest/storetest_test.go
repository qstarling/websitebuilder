package storetest

import (
	"context"
	"errors"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

func TestConformance(t *testing.T) {
	Each(t, func(t *testing.T, open func(testing.TB) TestStore) { Run(t, open) })
}

func TestMigrations(t *testing.T) {
	Each(t, func(t *testing.T, open func(testing.TB) TestStore) {
		s := open(t)
		p, err := s.Migrations()
		if err != nil {
			t.Fatal(err)
		}
		ctx := context.Background()
		if pending, err := p.HasPending(ctx); err != nil || pending {
			t.Fatalf("pending %v, %v", pending, err)
		}
		if err := store.CheckMigrations(ctx, s, false); err != nil {
			t.Fatal(err)
		}
		// Rolled back, the store refuses to be used until migrated again.
		if _, err := p.Down(ctx); err != nil {
			t.Fatal(err)
		}
		if err := store.CheckMigrations(ctx, s, false); !errors.Is(err, store.ErrPendingMigrations) {
			t.Fatalf("got %v", err)
		}
		if err := store.CheckMigrations(ctx, s, true); err != nil {
			t.Fatal(err)
		}
	})
}
