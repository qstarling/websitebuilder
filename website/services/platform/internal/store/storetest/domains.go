package storetest

import (
	"reflect"
	"testing"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

func testSiteDomains(t *testing.T, s TestStore) {
	alice, bob := User(t, s, "alice"), User(t, s, "bob")
	blog := store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: alice.ID, CreatedAt: base}
	other := store.Site{ID: store.NewID(store.PrefixSite), Name: "other", CreatedBy: bob.ID, CreatedAt: base}
	must(t, s.CreateSite(ctx, blog))
	must(t, s.CreateSite(ctx, other))
	claim := func(site store.Site, domain string, minute int) store.SiteDomain {
		t.Helper()
		d := store.SiteDomain{ID: store.NewID(store.PrefixDomain), SiteID: site.ID, Domain: domain, Token: "token-" + domain,
			CreatedBy: site.CreatedBy, CreatedAt: at(minute)}
		must(t, s.CreateSiteDomain(ctx, d))
		return d
	}
	www := claim(blog, "www.example.com", 0)
	apex := claim(blog, "example.com", 1)
	wantErr(t, s.CreateSiteDomain(ctx, store.SiteDomain{ID: store.NewID(store.PrefixDomain), SiteID: blog.ID,
		Domain: "www.example.com", Token: "t", CreatedBy: alice.ID, CreatedAt: base}), store.ErrConflict)
	// Another site may claim the same domain while it is pending: proof decides.
	rival := claim(other, "www.example.com", 2)

	got, err := s.GetSiteDomain(ctx, blog.ID, "www.example.com")
	must(t, err)
	if !reflect.DeepEqual(got, www) {
		t.Fatalf("got %+v\nwant %+v", got, www)
	}
	_, err = s.GetSiteDomain(ctx, other.ID, "example.com")
	wantErr(t, err, store.ErrNotFound)
	if n, err := s.CountSiteDomains(ctx, blog.ID); err != nil || n != 2 {
		t.Fatalf("count %d %v", n, err)
	}

	// A check is recorded at most once per interval, by a check-and-set.
	must(t, s.SetSiteDomainChecked(ctx, www.ID, at(10), at(10)))
	wantErr(t, s.SetSiteDomainChecked(ctx, www.ID, at(11), at(9)), store.ErrNotFound)
	must(t, s.SetSiteDomainChecked(ctx, www.ID, at(20), at(10)))
	wantErr(t, s.SetSiteDomainChecked(ctx, "dom_missing", at(20), at(20)), store.ErrNotFound)

	// Only the check holding the turn (the latest checked_at) writes its outcome.
	// A failing check starts the failure period; an unavailable one only says why.
	must(t, s.MarkSiteDomainProblem(ctx, www.ID, at(20), "dns-unavailable", false))
	got, _ = s.GetSiteDomain(ctx, blog.ID, "www.example.com")
	if got.FailingSince != nil || got.Problem != "dns-unavailable" {
		t.Fatalf("unavailable %+v", got)
	}
	must(t, s.MarkSiteDomainProblem(ctx, www.ID, at(20), "txt-missing", true))
	must(t, s.SetSiteDomainChecked(ctx, www.ID, at(21), at(21)))
	must(t, s.MarkSiteDomainProblem(ctx, www.ID, at(21), "dns-unavailable", false))
	// The superseded check at 20 changes nothing.
	wantErr(t, s.MarkSiteDomainProblem(ctx, www.ID, at(20), "txt-mismatch", true), store.ErrNotFound)
	wantErr(t, s.MarkSiteDomainVerified(ctx, www.ID, at(20)), store.ErrNotFound)
	got, _ = s.GetSiteDomain(ctx, blog.ID, "www.example.com")
	if got.VerifiedAt != nil || !got.FailingSince.Equal(at(20)) || got.Problem != "dns-unavailable" || !got.CheckedAt.Equal(at(21)) {
		t.Fatalf("failing %+v", got)
	}
	// Verifying clears the failure and keeps the first verification.
	check := func(d store.SiteDomain, minute int) {
		t.Helper()
		must(t, s.SetSiteDomainChecked(ctx, d.ID, at(minute), at(minute)))
	}
	check(www, 22)
	must(t, s.MarkSiteDomainVerified(ctx, www.ID, at(22)))
	check(www, 23)
	must(t, s.MarkSiteDomainVerified(ctx, www.ID, at(23)))
	got, _ = s.GetSiteDomain(ctx, blog.ID, "www.example.com")
	if !got.VerifiedAt.Equal(at(22)) || got.FailingSince != nil || got.Problem != "" {
		t.Fatalf("verified %+v", got)
	}
	// One verified claim per domain: the rival cannot be verified too.
	check(rival, 24)
	wantErr(t, s.MarkSiteDomainVerified(ctx, rival.ID, at(24)), store.ErrConflict)
	check(apex, 25)
	must(t, s.MarkSiteDomainVerified(ctx, apex.ID, at(25)))
	if v, err := s.GetVerifiedSiteDomain(ctx, "www.example.com"); err != nil || v.ID != www.ID {
		t.Fatalf("verified claim %+v %v", v, err)
	}
	_, err = s.GetVerifiedSiteDomain(ctx, "nowhere.example.com")
	wantErr(t, err, store.ErrNotFound)

	// The map, by site and then the earliest verified.
	other2 := store.Site{ID: store.NewID(store.PrefixSite), Name: "aardvark", CreatedBy: bob.ID, CreatedAt: base}
	must(t, s.CreateSite(ctx, other2))
	zoo := claim(other2, "zoo.example.net", 3)
	check(zoo, 30)
	must(t, s.MarkSiteDomainVerified(ctx, zoo.ID, at(30)))
	entries, err := s.ListVerifiedDomainMap(ctx)
	must(t, err)
	want := []store.DomainMapEntry{{Domain: "zoo.example.net", Site: "aardvark"}, {Domain: "www.example.com", Site: "blog"}, {Domain: "example.com", Site: "blog"}}
	if !reflect.DeepEqual(entries, want) {
		t.Fatalf("map %+v", entries)
	}

	// Rechecks are due once checked before the cutoff, least recently checked first.
	due, err := s.ListDomainsToRecheck(ctx, at(29), 10)
	must(t, err)
	if len(due) != 2 || due[0].ID != www.ID || due[1].ID != apex.ID {
		t.Fatalf("due %+v", due)
	}
	if due, _ := s.ListDomainsToRecheck(ctx, at(29), 1); len(due) != 1 {
		t.Fatalf("limit %+v", due)
	}

	// A check lapses a domain only while it holds the turn and the domain
	// has been failing since failingBefore: not within the grace period, not
	// once a newer check has started, and not after a newer check passed.
	check(www, 40)
	must(t, s.MarkSiteDomainProblem(ctx, www.ID, at(40), "txt-missing", true))
	wantErr(t, s.LapseSiteDomain(ctx, www.ID, at(40), at(39)), store.ErrNotFound)
	check(www, 50)
	wantErr(t, s.LapseSiteDomain(ctx, www.ID, at(40), at(40)), store.ErrNotFound)
	must(t, s.MarkSiteDomainVerified(ctx, www.ID, at(50)))
	wantErr(t, s.LapseSiteDomain(ctx, www.ID, at(50), at(50)), store.ErrNotFound)
	check(www, 60)
	must(t, s.MarkSiteDomainProblem(ctx, www.ID, at(60), "txt-missing", true))
	must(t, s.LapseSiteDomain(ctx, www.ID, at(60), at(60)))
	wantErr(t, s.LapseSiteDomain(ctx, www.ID, at(60), at(60)), store.ErrNotFound)
	// A lapsed domain leaves the map and frees the domain for another claim.
	got, _ = s.GetSiteDomain(ctx, blog.ID, "www.example.com")
	if got.VerifiedAt != nil || !got.LapsedAt.Equal(at(60)) {
		t.Fatalf("lapsed %+v", got)
	}
	check(rival, 62)
	must(t, s.MarkSiteDomainVerified(ctx, rival.ID, at(62)))
	entries, _ = s.ListVerifiedDomainMap(ctx)
	if len(entries) != 3 || entries[1] != (store.DomainMapEntry{Domain: "example.com", Site: "blog"}) ||
		entries[2] != (store.DomainMapEntry{Domain: "www.example.com", Site: "other"}) {
		t.Fatalf("map after lapse %+v", entries)
	}

	// Stale pending claims go; verified and lapsed ones stay.
	pending := claim(blog, "old.example.org", 4)
	must(t, s.DeleteStalePendingDomains(ctx, at(5)))
	_, err = s.GetSiteDomain(ctx, blog.ID, pending.Domain)
	wantErr(t, err, store.ErrNotFound)
	list, err := s.ListSiteDomains(ctx, blog.ID)
	must(t, err)
	if len(list) != 2 || list[0].Domain != "www.example.com" || list[1].Domain != "example.com" {
		t.Fatalf("list %+v", list)
	}

	must(t, s.DeleteSiteDomain(ctx, blog.ID, "example.com"))
	wantErr(t, s.DeleteSiteDomain(ctx, blog.ID, "example.com"), store.ErrNotFound)
	// Deleting a site deletes its domains.
	must(t, s.DeleteSite(ctx, other.ID))
	_, err = s.GetSiteDomain(ctx, other.ID, "www.example.com")
	wantErr(t, err, store.ErrNotFound)
	if entries, _ := s.ListVerifiedDomainMap(ctx); len(entries) != 1 || entries[0].Site != "aardvark" {
		t.Fatalf("map after the site's delete %+v", entries)
	}
}
