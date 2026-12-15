package domains

import (
	"context"
	"errors"
	"maps"
	"net"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

func TestRecheckerStep(t *testing.T) {
	ctx := context.Background()
	st := storetest.OpenSQLite(t)
	now := store.Time(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	alice := storetest.User(t, st, "alice")
	site := store.Site{ID: store.NewID(store.PrefixSite), Name: "blog", CreatedBy: alice.ID, CreatedAt: now}
	if err := st.CreateSite(ctx, site); err != nil {
		t.Fatal(err)
	}
	ago := func(d time.Duration) *time.Time { t := now.Add(-d); return &t }
	records := map[string][]string{}
	errs := map[string]error{}
	add := func(domain string, d store.SiteDomain) store.SiteDomain {
		d.ID, d.SiteID, d.Domain, d.Token, d.CreatedBy = store.NewID(store.PrefixDomain), site.ID, domain, NewToken(), alice.ID
		if d.CreatedAt.IsZero() {
			d.CreatedAt = now.Add(-30 * 24 * time.Hour)
		}
		if err := st.CreateSiteDomain(ctx, d); err != nil {
			t.Fatal(err)
		}
		// Each outcome is written by a check holding the turn, oldest first.
		check := func(at *time.Time) {
			if err := st.SetSiteDomainChecked(ctx, d.ID, *at, *at); err != nil {
				t.Fatal(err)
			}
		}
		if d.VerifiedAt != nil {
			check(d.VerifiedAt)
			if err := st.MarkSiteDomainVerified(ctx, d.ID, *d.VerifiedAt); err != nil {
				t.Fatal(err)
			}
		}
		if d.FailingSince != nil {
			check(d.FailingSince)
			if err := st.MarkSiteDomainProblem(ctx, d.ID, *d.FailingSince, ProblemTXTMissing, true); err != nil {
				t.Fatal(err)
			}
		}
		if d.CheckedAt != nil {
			check(d.CheckedAt)
		}
		return d
	}
	verified := store.SiteDomain{VerifiedAt: ago(10 * 24 * time.Hour), CheckedAt: ago(25 * time.Hour)}
	kept := add("kept.example.com", verified)
	records[RecordName(kept.Domain)] = []string{RecordValue(kept.Token)}
	add("gone.example.com", verified)
	longGone := verified
	longGone.FailingSince = ago(Grace)
	lapsing := add("lapsing.example.com", longGone)
	recentlyGone := verified
	recentlyGone.FailingSince = ago(Grace - time.Hour)
	add("going.example.com", recentlyGone)
	flaky := add("flaky.example.com", longGone)
	errs[RecordName(flaky.Domain)] = &net.DNSError{Err: "server misbehaving", IsTemporary: true}
	fresh := verified
	fresh.CheckedAt = ago(time.Hour)
	add("fresh.example.com", fresh)
	add("stale-claim.example.com", store.SiteDomain{CreatedAt: now.Add(-PendingFor - time.Minute)})
	add("new-claim.example.com", store.SiteDomain{CreatedAt: now.Add(-time.Hour)})

	r := &Rechecker{Store: st, Verifier: NewVerifier(fakeResolver{records: records, errs: errs})}
	res, err := r.Step(ctx, now)
	if err != nil {
		t.Fatal(err)
	}
	if want := map[string]int{"ok": 1, "failing": 3, "unavailable": 1}; !maps.Equal(res.Checks, want) {
		t.Errorf("checks %v, want %v", res.Checks, want)
	}
	if len(res.Lapsed) != 1 || res.Lapsed[0].ID != lapsing.ID {
		t.Errorf("lapsed %+v", res.Lapsed)
	}
	list, err := st.ListSiteDomains(ctx, site.ID)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]store.SiteDomain{}
	for _, d := range list {
		got[d.Domain] = d
	}
	if _, ok := got["stale-claim.example.com"]; ok || len(got) != 7 {
		t.Errorf("domains after the purge: %v", got)
	}
	if d := got["kept.example.com"]; d.VerifiedAt == nil || !d.CheckedAt.Equal(now) || d.FailingSince != nil {
		t.Errorf("kept %+v", d)
	}
	if d := got["gone.example.com"]; d.VerifiedAt == nil || !d.FailingSince.Equal(now) || d.Problem != ProblemTXTMissing {
		t.Errorf("gone %+v", d)
	}
	if d := got["lapsing.example.com"]; d.VerifiedAt != nil || !d.LapsedAt.Equal(now) || !d.FailingSince.Equal(*longGone.FailingSince) {
		t.Errorf("lapsing %+v", d)
	}
	if d := got["going.example.com"]; d.VerifiedAt == nil {
		t.Errorf("going lapsed before its grace: %+v", d)
	}
	// A DNS failure says nothing about the domain: it is checked, and says why, but its failure period is unchanged.
	if d := got["flaky.example.com"]; d.VerifiedAt == nil || !d.CheckedAt.Equal(now) || d.Problem != ProblemDNSUnavailable ||
		!d.FailingSince.Equal(*longGone.FailingSince) {
		t.Errorf("flaky %+v", d)
	}
	if d := got["fresh.example.com"]; !d.CheckedAt.Equal(*fresh.CheckedAt) {
		t.Errorf("fresh was rechecked: %+v", d)
	}
	var audits int
	if err := st.DB().QueryRowContext(ctx, "SELECT COUNT(*) FROM audit_events WHERE kind = 'domain-lapse' AND target = ?", lapsing.Domain).Scan(&audits); err != nil || audits != 1 {
		t.Errorf("%d domain-lapse events, %v", audits, err)
	}

	// The next Step has nothing due.
	res, err = r.Step(ctx, now.Add(time.Minute))
	if err != nil || len(res.Checks) != 0 {
		t.Errorf("second step %+v %v", res, err)
	}
}

func TestRecheckerReportsStoreErrors(t *testing.T) {
	st := storetest.OpenSQLite(t)
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	r := &Rechecker{Store: st, Verifier: NewVerifier(fakeResolver{})}
	if _, err := r.Step(context.Background(), store.Now()); err == nil || errors.Is(err, store.ErrNotFound) {
		t.Errorf("step on a closed store: %v", err)
	}
}
