package storetest

import (
	"bytes"
	"reflect"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

func testAPITokens(t *testing.T, s TestStore) {
	alice, bob := User(t, s, "alice"), User(t, s, "bob")
	blog := store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: alice.ID, CreatedAt: base}
	docs := store.Site{ID: store.NewID(store.PrefixSite), Name: "docs", CreatedBy: alice.ID, CreatedAt: base}
	must(t, s.CreateSite(ctx, blog))
	must(t, s.CreateSite(ctx, docs))
	used := at(5)
	tok := store.APIToken{
		ID: "abcdefgh", UserID: alice.ID, Name: "laptop", SecretHash: []byte("hash-1"), Scopes: []string{"deploy", "promote"},
		Sites: []store.SiteRef{{ID: blog.ID, Name: "blog"}, {ID: docs.ID, Name: "docs"}}, CreatedAt: at(0), ExpiresAt: at(60),
		LastUsedAt: &used,
	}
	must(t, s.CreateAPIToken(ctx, tok))
	all := store.APIToken{ID: "bcdefghi", UserID: alice.ID, Name: "ci", SecretHash: []byte("hash-2"),
		Scopes: []string{"projects:read"}, AllSites: true, CreatedAt: at(1), ExpiresAt: at(2)}
	must(t, s.CreateAPIToken(ctx, all))
	wantErr(t, s.CreateAPIToken(ctx, all), store.ErrConflict)

	got, err := s.GetAPIToken(ctx, tok.ID)
	must(t, err)
	if !reflect.DeepEqual(got, tok) {
		t.Fatalf("got %+v\nwant %+v", got, tok)
	}
	list, err := s.ListAPITokens(ctx, alice.ID)
	must(t, err)
	if len(list) != 2 || list[0].ID != all.ID || !list[0].AllSites || len(list[0].Sites) != 0 || len(list[1].Sites) != 2 {
		t.Fatalf("list %+v", list)
	}
	if n, err := s.CountAPITokens(ctx, alice.ID, at(3)); err != nil || n != 1 {
		t.Fatalf("count %d %v", n, err)
	}
	must(t, s.TouchAPIToken(ctx, tok.ID, at(10)))
	got, _ = s.GetAPIToken(ctx, tok.ID)
	if !got.LastUsedAt.Equal(at(10)) {
		t.Fatalf("last used %v", got.LastUsedAt)
	}
	// Deleting a site takes it out of its tokens.
	must(t, s.DeleteSite(ctx, docs.ID))
	got, _ = s.GetAPIToken(ctx, tok.ID)
	if len(got.Sites) != 1 || got.Sites[0].Name != "blog" {
		t.Fatalf("sites after delete %+v", got.Sites)
	}
	wantErr(t, s.DeleteAPIToken(ctx, bob.ID, tok.ID), store.ErrNotFound)
	must(t, s.DeleteExpiredAPITokens(ctx, at(3)))
	_, err = s.GetAPIToken(ctx, all.ID)
	wantErr(t, err, store.ErrNotFound)
	must(t, s.DeleteAPIToken(ctx, alice.ID, tok.ID))
	_, err = s.GetAPIToken(ctx, tok.ID)
	wantErr(t, err, store.ErrNotFound)
	wantErr(t, s.TouchAPIToken(ctx, tok.ID, at(11)), store.ErrNotFound)
}

func testCLILogins(t *testing.T, s TestStore) {
	alice := User(t, s, "alice")
	l := store.CLILogin{DeviceCodeHash: []byte("device-1"), UserCode: "BCDFGHJK", Name: "laptop", IPPrefix: "10.0.0.0/24",
		CreatedAt: at(0), ExpiresAt: at(10)}
	must(t, s.CreateCLILogin(ctx, l))
	wantErr(t, s.CreateCLILogin(ctx, store.CLILogin{DeviceCodeHash: []byte("device-2"), UserCode: "BCDFGHJK", Name: "x",
		CreatedAt: at(0), ExpiresAt: at(10)}), store.ErrConflict)
	got, err := s.GetCLILoginByUserCode(ctx, "BCDFGHJK")
	must(t, err)
	if !bytes.Equal(got.DeviceCodeHash, l.DeviceCodeHash) || got.ApprovedBy != "" || got.Denied || got.LastPolledAt != nil {
		t.Fatalf("got %+v", got)
	}
	must(t, s.SetCLILoginPolled(ctx, l.DeviceCodeHash, at(1), at(0)))
	// Too soon after the last poll: refused.
	wantErr(t, s.SetCLILoginPolled(ctx, l.DeviceCodeHash, at(1), at(0)), store.ErrNotFound)
	// An expired login cannot be approved.
	wantErr(t, s.ApproveCLILogin(ctx, store.CLILogin{UserCode: "BCDFGHJK", ApprovedBy: alice.ID}, at(10)), store.ErrNotFound)
	approved := store.CLILogin{UserCode: "BCDFGHJK", ApprovedBy: alice.ID, Scopes: []string{"deploy"}, SiteIDs: []string{"site_a", "site_b"}}
	must(t, s.ApproveCLILogin(ctx, approved, at(2)))
	// Approved once only, and then it cannot be denied.
	wantErr(t, s.ApproveCLILogin(ctx, approved, at(2)), store.ErrNotFound)
	wantErr(t, s.DenyCLILogin(ctx, "BCDFGHJK", at(2)), store.ErrNotFound)
	got, err = s.GetCLILogin(ctx, l.DeviceCodeHash)
	must(t, err)
	if got.ApprovedBy != alice.ID || !reflect.DeepEqual(got.Scopes, []string{"deploy"}) ||
		!reflect.DeepEqual(got.SiteIDs, []string{"site_a", "site_b"}) || !got.LastPolledAt.Equal(at(1)) {
		t.Fatalf("approved %+v", got)
	}
	must(t, s.DeleteCLILogin(ctx, l.DeviceCodeHash))
	wantErr(t, s.DeleteCLILogin(ctx, l.DeviceCodeHash), store.ErrNotFound)

	denied := store.CLILogin{DeviceCodeHash: []byte("device-3"), UserCode: "CDFGHJKL", Name: "ci", CreatedAt: at(0), ExpiresAt: at(10)}
	must(t, s.CreateCLILogin(ctx, denied))
	must(t, s.DenyCLILogin(ctx, "CDFGHJKL", at(1)))
	wantErr(t, s.ApproveCLILogin(ctx, store.CLILogin{UserCode: "CDFGHJKL", ApprovedBy: alice.ID}, at(1)), store.ErrNotFound)
	got, _ = s.GetCLILogin(ctx, denied.DeviceCodeHash)
	if !got.Denied {
		t.Fatal("not denied")
	}
	must(t, s.DeleteExpiredCLILogins(ctx, at(10)))
	_, err = s.GetCLILogin(ctx, denied.DeviceCodeHash)
	wantErr(t, err, store.ErrNotFound)
}
