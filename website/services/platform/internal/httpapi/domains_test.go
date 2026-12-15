package httpapi

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

const testHostToken = "host-token-for-tests"

// fakeDNS is the harness's resolver: TXT records the tests set, and failures.
type fakeDNS struct {
	mu      sync.Mutex
	records map[string][]string
	broken  bool
	// during, when set, runs in each lookup, as what happens while it waits.
	during func()
}

func (f *fakeDNS) LookupTXT(_ context.Context, name string) ([]string, error) {
	name = strings.TrimSuffix(name, ".")
	if f.during != nil {
		f.during()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.broken {
		return nil, &net.DNSError{Err: "server misbehaving", IsTemporary: true}
	}
	if records, ok := f.records[name]; ok {
		return records, nil
	}
	return nil, &net.DNSError{Err: "no such host", IsNotFound: true}
}

// publish puts a claim's TXT record in DNS, as its owner would.
func (f *fakeDNS) publish(v domainView) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.records[v.TXT.Name] = append(f.records[v.TXT.Name], v.TXT.Value)
}

func (f *fakeDNS) unpublish(v domainView) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.records, v.TXT.Name)
}

func (c *client) addDomain(site, domain string) domainView {
	c.h.t.Helper()
	r := c.do("POST", api+"/sites/"+site+"/domains", map[string]any{"domain": domain})
	expect(c.h.t, r, http.StatusCreated, "")
	var v domainView
	r.decode(c.h.t, &v)
	return v
}

func (c *client) verifyDomain(site, domain string) response {
	return c.do("POST", api+"/sites/"+site+"/domains/"+domain+"/verify", map[string]any{})
}

func (c *client) domains(site string) []domainView {
	c.h.t.Helper()
	r := c.do("GET", api+"/sites/"+site+"/domains", nil)
	expect(c.h.t, r, http.StatusOK, "")
	var out list[domainView]
	r.decode(c.h.t, &out)
	return out.Items
}

// domainMap reads the map pb-host polls.
func (h *harness) domainMap(extra ...string) response {
	return h.anonymous().do("GET", api+"/host/domains", nil, append([]string{"Authorization", "Bearer " + testHostToken}, extra...)...)
}

func TestDomainLifecycle(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice := h.signUp("alice")
		alice.site("blog")
		if got := alice.domains("blog"); len(got) != 0 {
			t.Fatalf("domains %+v", got)
		}
		v := alice.addDomain("blog", " Bücher.Example.org. ")
		if v.Domain != "xn--bcher-kva.example.org" || v.DisplayDomain != "bücher.example.org" || v.Status != "pending" || v.Primary ||
			v.TXT.Name != "_pb-verify.xn--bcher-kva.example.org" || !strings.HasPrefix(v.TXT.Value, "pb-verify=") ||
			v.Target.CNAME != "sites.example-host.net" || v.Problem != nil {
			t.Fatalf("added %+v", v)
		}

		// No record yet: still pending, and why.
		r := alice.verifyDomain("blog", v.Domain)
		expect(t, r, http.StatusOK, "")
		var got domainView
		r.decode(t, &got)
		if got.Status != "pending" || got.Problem == nil || *got.Problem != domains.ProblemTXTMissing {
			t.Fatalf("checked %s", r.body)
		}
		r = alice.verifyDomain("blog", v.Domain)
		expect(t, r, http.StatusTooManyRequests, "checked-recently")
		if r.header.Get("Retry-After") != "10" {
			t.Errorf("Retry-After %q", r.header.Get("Retry-After"))
		}
		h.clock.advance(10 * time.Second)
		h.dns.broken = true
		r = alice.verifyDomain("blog", v.Domain)
		r.decode(t, &got)
		if got.Status != "pending" || *got.Problem != domains.ProblemDNSUnavailable {
			t.Fatalf("DNS down: %s", r.body)
		}
		h.dns.broken = false

		h.clock.advance(10 * time.Second)
		h.dns.publish(v)
		r = alice.verifyDomain("blog", v.Domain)
		expect(t, r, http.StatusOK, "")
		r.decode(t, &got)
		if got.Status != "verified" || !got.Primary || got.Problem != nil || got.VerifiedAt == nil {
			t.Fatalf("verified %s", r.body)
		}
		www := alice.addDomain("blog", "www.example.org")
		if list := alice.domains("blog"); len(list) != 2 || !list[0].Primary || list[1].Primary || list[1].Domain != www.Domain {
			t.Fatalf("list %+v", list)
		}
		r = h.domainMap()
		expect(t, r, http.StatusOK, "")
		if want := `{"items":[{"domain":"xn--bcher-kva.example.org","site":"blog"}]}`; strings.TrimSpace(string(r.body)) != want {
			t.Errorf("map %s", r.body)
		}

		expect(t, alice.do("DELETE", api+"/sites/blog/domains/"+v.Domain, nil), http.StatusNoContent, "")
		expect(t, alice.do("DELETE", api+"/sites/blog/domains/"+v.Domain, nil), http.StatusNotFound, "not-found")
		if list := alice.domains("blog"); len(list) != 1 {
			t.Fatalf("after removing %+v", list)
		}
		if r := h.domainMap(); !strings.Contains(string(r.body), `{"items":[]}`) {
			t.Errorf("map after removing %s", r.body)
		}
		for _, kind := range []string{"domain-add", "domain-verify", "domain-remove"} {
			if !strings.Contains(h.logs.String(), `"kind":"`+kind+`"`) {
				t.Errorf("no %s audit event", kind)
			}
		}
	})
}

func TestDomainRefusals(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.Limits.DomainChecksPerUser = config.Rate{N: 7, Per: time.Hour} })
	alice := h.signUp("alice")
	alice.site("blog")
	add := func(domain string) response {
		return alice.do("POST", api+"/sites/blog/domains", map[string]any{"domain": domain})
	}
	expect(t, add("https://www.example.org/"), http.StatusBadRequest, "bad-request")
	expect(t, add("co.uk"), http.StatusUnprocessableEntity, "domain-not-allowed")
	expect(t, add("blog.example-sites.net"), http.StatusUnprocessableEntity, "domain-not-allowed")
	expect(t, add("evil.example.com"), http.StatusUnprocessableEntity, "domain-not-allowed")
	for i := range 5 {
		alice.addDomain("blog", "d"+string(rune('a'+i))+".example.org")
	}
	expect(t, add("da.example.org"), http.StatusForbidden, "quota-exceeded")
	expect(t, alice.do("DELETE", api+"/sites/blog/domains/da.example.org", nil), http.StatusNoContent, "")
	expect(t, add("db.example.org"), http.StatusConflict, "domain-taken")
	// Claims and checks share a bucket of 7 an hour: this is the eighth.
	expect(t, add("dz.example.org"), http.StatusTooManyRequests, "rate-limited")

	// The path names a domain by its A-label only.
	expect(t, alice.verifyDomain("blog", "DB.example.org"), http.StatusNotFound, "not-found")
	expect(t, alice.verifyDomain("blog", "nowhere.example.org"), http.StatusNotFound, "not-found")

	off := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.DomainPolicy = nil })
	bob := off.signUp("bob")
	bob.site("bob-blog")
	expect(t, bob.do("GET", api+"/sites/bob-blog/domains", nil), http.StatusServiceUnavailable, "not-configured")
	expect(t, bob.do("POST", api+"/sites/bob-blog/domains", map[string]any{"domain": "www.example.org"}),
		http.StatusServiceUnavailable, "not-configured")
}

func TestDomainEditorsReadOnly(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice, bob := h.signUp("alice"), h.signUp("bob")
	alice.site("blog")
	expect(t, alice.do("PUT", api+"/sites/blog/members/bob", map[string]any{"role": "editor"}), http.StatusOK, "")
	v := alice.addDomain("blog", "www.example.org")
	if list := bob.domains("blog"); len(list) != 1 || list[0].TXT != v.TXT {
		t.Fatalf("the editor sees %+v", list)
	}
	expect(t, bob.do("POST", api+"/sites/blog/domains", map[string]any{"domain": "x.example.org"}), http.StatusForbidden, "forbidden")
	expect(t, bob.verifyDomain("blog", v.Domain), http.StatusForbidden, "forbidden")
	expect(t, bob.do("DELETE", api+"/sites/blog/domains/"+v.Domain, nil), http.StatusForbidden, "forbidden")
}

// Two accounts claim one domain and both put up their records: exactly one
// verifies; the other, and any later claim, is told the domain is in use.
func TestDomainOneVerifiedClaim(t *testing.T) {
	each(t, func(t *testing.T, h *harness) {
		alice, carol := h.signUp("alice"), h.signUp("carol")
		alice.site("blog")
		carol.site("other")
		h.dns.publish(alice.addDomain("blog", "www.example.org"))
		h.dns.publish(carol.addDomain("other", "www.example.org"))
		results := make(chan response, 2)
		var wg sync.WaitGroup
		for _, c := range []struct {
			c    *client
			site string
		}{{alice, "blog"}, {carol, "other"}} {
			wg.Go(func() { results <- c.c.verifyDomain(c.site, "www.example.org") })
		}
		wg.Wait()
		close(results)
		statuses := map[int]int{}
		for r := range results {
			statuses[r.status]++
			if r.status == http.StatusConflict && r.code() != "domain-in-use" {
				t.Errorf("conflict %s", r.body)
			}
		}
		if statuses[http.StatusOK] != 1 || statuses[http.StatusConflict] != 1 {
			t.Fatalf("statuses %v", statuses)
		}
		dave := h.signUp("dave")
		dave.site("third")
		expect(t, dave.do("POST", api+"/sites/third/domains", map[string]any{"domain": "www.example.org"}), http.StatusConflict, "domain-in-use")
	})
}

// A verified domain whose record is gone is rechecked daily and lapses after
// the grace period: the owner sees why, and pb-host stops serving it.
func TestDomainLapses(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice := h.signUp("alice")
	alice.site("blog")
	v := alice.addDomain("blog", "www.example.org")
	h.dns.publish(v)
	expect(t, alice.verifyDomain("blog", v.Domain), http.StatusOK, "")
	h.dns.unpublish(v)
	var lapsed []string
	for range 5 {
		h.clock.advance(domains.RecheckInterval + time.Minute)
		res, err := h.srv.RecheckDomains(ctxT, h.srv.now())
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range res.Lapsed {
			lapsed = append(lapsed, d.Domain)
		}
	}
	if len(lapsed) != 1 || lapsed[0] != v.Domain {
		t.Fatalf("lapsed %v", lapsed)
	}
	list := alice.domains("blog")
	if len(list) != 1 || list[0].Status != "lapsed" || list[0].LapsedAt == nil || list[0].FailingSince == nil ||
		*list[0].Problem != domains.ProblemTXTMissing || list[0].Primary {
		t.Fatalf("list %+v", list)
	}
	if r := h.domainMap(); !strings.Contains(string(r.body), `{"items":[]}`) {
		t.Errorf("map %s", r.body)
	}
	r := h.anonymous().do("GET", "/metrics", nil, "Authorization", "Bearer metrics-token-for-tests")
	for _, line := range []string{`pb_api_domain_checks_total{result="ok"} 1`, `pb_api_domain_checks_total{result="failing"} 4`, "pb_api_domains_lapsed_total 1"} {
		if !strings.Contains(string(r.body), line) {
			t.Errorf("metrics lack %s", line)
		}
	}
	// Once the record is back, "Check now" verifies it again.
	h.dns.publish(v)
	r = alice.verifyDomain("blog", v.Domain)
	var got domainView
	r.decode(t, &got)
	if got.Status != "verified" || got.LapsedAt != nil || !got.Primary {
		t.Errorf("verified again %s", r.body)
	}
}

// "Check now" lapses a domain past its grace period as the recheck does, so
// checking it again and again cannot keep it verified.
func TestDomainManualCheckLapses(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice := h.signUp("alice")
	alice.site("blog")
	v := alice.addDomain("blog", "www.example.org")
	h.dns.publish(v)
	expect(t, alice.verifyDomain("blog", v.Domain), http.StatusOK, "")
	h.dns.unpublish(v)
	var got domainView
	for i, wait := range []time.Duration{checkInterval, domains.Grace - checkInterval, checkInterval} {
		h.clock.advance(wait)
		r := alice.verifyDomain("blog", v.Domain)
		expect(t, r, http.StatusOK, "")
		r.decode(t, &got)
		want := "verified"
		if i == 2 {
			want = "lapsed"
		}
		if got.Status != want || *got.Problem != domains.ProblemTXTMissing {
			t.Fatalf("check %d: %s", i, r.body)
		}
	}
	r := h.anonymous().do("GET", "/metrics", nil, "Authorization", "Bearer metrics-token-for-tests")
	if !strings.Contains(string(r.body), "pb_api_domains_lapsed_total 1") {
		t.Errorf("metrics %s", r.body)
	}
	if !strings.Contains(h.logs.String(), "custom domain lapsed") {
		t.Error("the lapse was not logged")
	}
	var audits int
	if err := h.store.DB().QueryRowContext(ctxT, "SELECT COUNT(*) FROM audit_events WHERE kind = 'domain-lapse'").Scan(&audits); err != nil || audits != 1 {
		t.Errorf("%d domain-lapse events, %v", audits, err)
	}
}

// A check superseded while it looked (a later check found the record) writes
// nothing, and answers with what the later check found.
func TestDomainSupersededCheck(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice := h.signUp("alice")
	alice.site("blog")
	v := alice.addDomain("blog", "www.example.org")
	site, err := h.store.GetSiteByName(ctxT, "blog")
	if err != nil {
		t.Fatal(err)
	}
	h.dns.during = func() {
		h.dns.during = nil
		d, err := h.store.GetSiteDomain(ctxT, site.ID, v.Domain)
		later := h.srv.now().Add(checkInterval)
		if err == nil {
			err = h.store.SetSiteDomainChecked(ctxT, d.ID, later, later)
		}
		if err == nil {
			err = h.store.MarkSiteDomainVerified(ctxT, d.ID, later)
		}
		if err != nil {
			t.Error(err)
		}
	}
	r := alice.verifyDomain("blog", v.Domain)
	expect(t, r, http.StatusOK, "")
	var got domainView
	r.decode(t, &got)
	if got.Status != "verified" || got.Problem != nil || got.FailingSince != nil {
		t.Fatalf("superseded check %s", r.body)
	}
	if strings.Contains(h.logs.String(), `"kind":"domain-verify"`) {
		t.Error("the superseded check recorded a verification")
	}
}

func TestHostDomainMap(t *testing.T) {
	h := newHarness(t, storetest.OpenSQLite(t), nil)
	alice := h.signUp("alice")
	alice.site("blog")
	alice.site("art")
	for _, d := range []struct{ site, domain string }{{"blog", "www.example.org"}, {"blog", "example.org"}, {"art", "art.example.net"}} {
		v := alice.addDomain(d.site, d.domain)
		h.dns.publish(v)
		h.clock.advance(time.Second)
		expect(t, alice.verifyDomain(d.site, v.Domain), http.StatusOK, "")
	}
	r := h.domainMap()
	expect(t, r, http.StatusOK, "")
	want := `{"items":[{"domain":"art.example.net","site":"art"},{"domain":"www.example.org","site":"blog"},{"domain":"example.org","site":"blog"}]}`
	if strings.TrimSpace(string(r.body)) != want {
		t.Errorf("map %s", r.body)
	}
	tag := r.header.Get("ETag")
	if len(tag) != 66 {
		t.Fatalf("ETag %q", tag)
	}
	r = h.domainMap("If-None-Match", tag)
	expect(t, r, http.StatusNotModified, "")
	if len(r.body) != 0 {
		t.Errorf("304 body %s", r.body)
	}
	expect(t, h.domainMap("If-None-Match", `"other"`), http.StatusOK, "")
	// Every field line counts, and a comma inside a quoted tag splits nothing.
	expect(t, h.domainMap("If-None-Match", `"other"`, "If-None-Match", "W/"+tag), http.StatusNotModified, "")
	expect(t, h.domainMap("If-None-Match", `"a,b", `+tag), http.StatusNotModified, "")
	expect(t, h.domainMap("If-None-Match", `"x,`+tag), http.StatusOK, "")
	expect(t, h.domainMap("If-None-Match", `*`), http.StatusNotModified, "")
	expect(t, h.domainMap("If-None-Match", `*x`), http.StatusOK, "")

	anon := h.anonymous()
	expect(t, anon.do("GET", api+"/host/domains", nil), http.StatusUnauthorized, "unauthenticated")
	expect(t, anon.do("GET", api+"/host/domains", nil, "Authorization", "Bearer metrics-token-for-tests"), http.StatusUnauthorized, "unauthenticated")
	off := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.HostToken = "" })
	expect(t, off.domainMap(), http.StatusNotFound, "not-found")

	// A host token shaped like an API token is still the host token.
	const apiShaped = "pbt_host-token-for-tests"
	shaped := newHarness(t, storetest.OpenSQLite(t), func(c *Config) { c.HostToken = apiShaped })
	expect(t, shaped.anonymous().do("GET", api+"/host/domains", nil, "Authorization", "Bearer "+apiShaped), http.StatusOK, "")
}
