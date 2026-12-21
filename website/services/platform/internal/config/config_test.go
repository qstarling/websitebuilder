package config

import (
	"encoding/json"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/domains"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/retention"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/tokens"
)

const testSecret = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

func env(vars map[string]string) func(string) string {
	return func(k string) string { return vars[k] }
}

func parse(t *testing.T, args []string, vars map[string]string) (*Config, error) {
	t.Helper()
	if vars == nil {
		vars = map[string]string{EnvSecret: testSecret}
	}
	return Parse(args, env(vars), io.Discard)
}

func TestDefaultsWithDev(t *testing.T) {
	c, err := parse(t, []string{"-dev"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.PublicURL.String() != "http://localhost:8791" || c.RPID != "localhost" || c.CookieSecure() {
		t.Errorf("public %s, rp %s, secure %v", c.PublicURL, c.RPID, c.CookieSecure())
	}
	if c.DatabaseURL != DefaultDatabaseURL || c.Signup != SignupInvite || c.Limits.MaxDocumentBytes != 2<<20 {
		t.Errorf("defaults: %+v", c)
	}
	if len(c.Secret) != SecretSize {
		t.Errorf("secret is %d bytes", len(c.Secret))
	}
}

// With -dev, the services may be on localhost over http.
func TestLocalServiceURLsWithDev(t *testing.T) {
	c, err := parse(t, []string{"-dev", "-host-url", "http://localhost:8787", "-assets-url", "http://127.0.0.1:8790"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.HostURL != "http://localhost:8787" || c.AssetsURL != "http://127.0.0.1:8790" {
		t.Errorf("host %s, assets %s", c.HostURL, c.AssetsURL)
	}
}

func TestProduction(t *testing.T) {
	c, err := parse(t, []string{
		"-public-url", "https://Builder.Example.com/", "-rp-id", "example.com",
		"-allow-origin", "http://localhost:5173", "-sites-url", "https://example-sites.net",
		"-trusted-proxy", "10.0.0.0/8,192.168.1.1/32", "-max-document-mb", "4",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(c.AllowedOrigins, " "); got != "https://builder.example.com http://localhost:5173" {
		t.Errorf("origins %q", got)
	}
	if c.RPID != "example.com" || !c.CookieSecure() || len(c.TrustedProxies) != 2 || c.Limits.MaxDocumentBytes != 4<<20 {
		t.Errorf("config %+v", c)
	}
}

func TestRefusals(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		vars map[string]string
		want string
	}{
		{"no public url", nil, nil, "-public-url is required"},
		{"http in production", []string{"-public-url", "http://builder.example.com"}, nil, "must be https"},
		{"http non-local with dev", []string{"-dev", "-public-url", "http://builder.example.com"}, nil, "must be https"},
		{"path in public url", []string{"-public-url", "https://example.com/app"}, nil, "must be an origin"},
		{"rp id elsewhere", []string{"-public-url", "https://a.example.com", "-rp-id", "other.com"}, nil, "parent domain"},
		{"http origin", []string{"-dev", "-allow-origin", "http://evil.example"}, nil, "only for localhost"},
		{"http host url", []string{"-public-url", "https://builder.example.com", "-host-url", "http://example.com"}, nil, "-host-url must be https"},
		{"http assets url with dev", []string{"-dev", "-assets-url", "http://example.com"}, nil, "-assets-url must be https"},
		{"local http assets url", []string{"-public-url", "https://builder.example.com", "-assets-url", "http://localhost:8787"}, nil, "-assets-url must be https"},
		{"same site", []string{"-public-url", "https://builder.example.com", "-sites-url", "https://sites.example.com"}, nil, "same site"},
		{"same site, co.uk", []string{"-public-url", "https://a.example.co.uk", "-sites-url", "https://b.example.co.uk"}, nil, "same site"},
		{"unicode host", []string{"-public-url", "https://xn--bcher-kva.de", "-sites-url", "https://sites.b\u00fccher.de"}, nil, "punycode"},
		{"unicode public url", []string{"-public-url", "https://b\u00fccher.de"}, nil, "punycode"},
		{"signup", []string{"-dev", "-signup", "maybe"}, nil, "-signup"},
		{"log format", []string{"-dev", "-log-format", "xml"}, nil, "-log-format"},
		{"proxy", []string{"-dev", "-trusted-proxy", "nonsense"}, nil, "CIDR"},
		{"document size", []string{"-dev", "-max-document-mb", "0"}, nil, "-max-document-mb"},
		{"no secret", []string{"-dev"}, map[string]string{}, "is required"},
		{"short secret", []string{"-dev"}, map[string]string{EnvSecret: "abcd"}, "must be 32 bytes"},
		{"both secrets", []string{"-dev"}, map[string]string{EnvSecret: testSecret, EnvSecretFile: "x"}, "not both"},
		{"extra args", []string{"-dev", "oops"}, nil, "unexpected arguments"},
		{"dns resolver", []string{"-dev", "-dns-resolver", "127.0.0.1"}, nil, "-dns-resolver"},
		{"domain address", []string{"-dev", "-domain-address", "1.2.3"}, nil, "-domain-address"},
		{"domain cname", []string{"-dev", "-domain-cname", "https://sites.example.net"}, nil, "-domain-cname"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parse(t, tc.args, tc.vars)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want an error containing %q", err, tc.want)
			}
		})
	}
}

func TestSameSiteAllowedWhenAsked(t *testing.T) {
	_, err := parse(t, []string{"-public-url", "https://builder.example.com", "-sites-url", "https://sites.example.com",
		"-allow-same-site-sites"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Different registrable domains under a shared suffix are different sites.
	if _, err := parse(t, []string{"-public-url", "https://builder.github.io", "-sites-url", "https://sites.github.io"}, nil); err != nil {
		t.Errorf("github.io is a public suffix, so these are different sites: %v", err)
	}
}

func TestDomains(t *testing.T) {
	c, err := parse(t, []string{"-dev", "-dns-resolver", "127.0.0.1:5353", "-domain-cname", "Sites.Example-Host.net.",
		"-domain-address", "192.0.2.10", "-domain-address", "2001:db8::10"}, map[string]string{EnvSecret: testSecret, EnvHostToken: "host-token"})
	if err != nil {
		t.Fatal(err)
	}
	if c.DNSResolver != "127.0.0.1:5353" || c.DomainCNAME != "sites.example-host.net" || c.HostToken != "host-token" ||
		len(c.DomainAddresses) != 2 || c.DomainAddresses[1] != netip.MustParseAddr("2001:db8::10") {
		t.Errorf("config %+v", c)
	}
	if c.DomainPolicy() != nil {
		t.Error("domains need -sites-url")
	}
	c, err = parse(t, []string{"-public-url", "https://builder.example.com", "-sites-url", "https://example-sites.net",
		"-host-url", "https://host.example-sites.net", "-assets-url", "https://assets.example.org"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := domains.Policy{
		PlatformHosts: []string{"builder.example.com", "example-sites.net", "host.example-sites.net", "assets.example.org"},
		EditorHost:    "builder.example.com",
	}
	if got := c.DomainPolicy(); got == nil || !reflect.DeepEqual(*got, want) {
		t.Errorf("policy %+v", got)
	}
	// A trailing dot on a platform host still keeps names under it out.
	c, err = parse(t, []string{"-public-url", "https://builder.example.com", "-sites-url", "https://example-sites.net."}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.DomainPolicy().Check("blog.example-sites.net") == nil {
		t.Error("a site's own address was allowed")
	}
}

func TestSecretMessagesNeverEchoTheValue(t *testing.T) {
	_, err := parse(t, []string{"-dev"}, map[string]string{EnvSecret: "hunter2-not-a-real-secret"})
	if err == nil || strings.Contains(err.Error(), "hunter2") {
		t.Fatalf("error %v", err)
	}
}

func TestPublishKeys(t *testing.T) {
	dir := t.TempDir()
	write := func(name, text string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	active, activePEM, _ := tokens.GenerateKey()
	next, _, _ := tokens.GenerateKey()
	nextKey := tokens.NewSigner(next).PublicKey()
	vars := map[string]string{EnvSecret: testSecret, EnvSigningKeyFile: write("active.pem", string(activePEM))}
	list := func(keys ...tokens.PublicKey) string { data, _ := json.Marshal(keys); return string(data) }

	c, err := parse(t, []string{"-dev", "-publish-keys", write("ok.json", `{"items":`+list(nextKey)+`}`)}, vars)
	if err != nil || len(c.PublishKeys) != 1 || c.PublishKeys[0] != nextKey {
		t.Fatalf("%+v %v", c, err)
	}
	wrongKid := tokens.PublicKey{Kid: "0123456789abcdef", PublicKey: nextKey.PublicKey}
	for name, text := range map[string]string{
		"bad kid": list(wrongKid), "active": list(nextKey, tokens.NewSigner(active).PublicKey()), "not json": "x",
	} {
		if _, err := parse(t, []string{"-dev", "-publish-keys", write(name, text)}, vars); err == nil ||
			!strings.Contains(err.Error(), "-publish-keys") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := parse(t, []string{"-dev", "-publish-keys", filepath.Join(dir, "missing")}, vars); err == nil {
		t.Error("a missing file")
	}
}

func TestSecretFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(path, []byte(testSecret+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	c, err := parse(t, []string{"-dev"}, map[string]string{EnvSecretFile: path})
	if err != nil || c.Secret[31] != 0x1f {
		t.Fatalf("%v %v", c, err)
	}
	if _, err := DecodeSecret("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="); err != nil {
		t.Errorf("base64: %v", err)
	}
}

func TestLimitFlag(t *testing.T) {
	c, err := parse(t, []string{"-dev", "-limit", "project-push=720/h", "-limit", "login=5/s"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c, err := parse(t, []string{"-dev", "-limit", "domain=5/m"}, nil); err != nil || c.Limits.DomainChecksPerUser != (Rate{5, time.Minute}) {
		t.Errorf("domain limit: %v", err)
	}
	if c, err := parse(t, []string{"-dev", "-limit", "site-member=5/m"}, nil); err != nil || c.Limits.SiteMembersPerUser != (Rate{5, time.Minute}) {
		t.Errorf("site-member limit: %v", err)
	}
	if c.Limits.PushesPerProject != (Rate{720, time.Hour}) || c.Limits.LoginPerIP != (Rate{5, time.Second}) ||
		c.Limits.PerUser != DefaultLimits().PerUser {
		t.Errorf("limits %+v", c.Limits)
	}
	for _, bad := range [][]string{
		{"-limit", "nonsense=1/h"}, {"-limit", "login=1/h", "-limit", "login=2/h"}, {"-limit", "login"},
		{"-limit", "login=0/h"}, {"-limit", "login=5/d"}, {"-limit", "login=x/h"}, {"-limit", "login=5"},
	} {
		if _, err := parse(t, append([]string{"-dev"}, bad...), nil); err == nil || !strings.Contains(err.Error(), "-limit") {
			t.Errorf("%v: %v", bad, err)
		}
	}
}

func TestRetentionFlags(t *testing.T) {
	c, err := parse(t, []string{"-dev"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.Retention != retention.DefaultPolicy() {
		t.Errorf("default %+v", c.Retention)
	}
	c, err = parse(t, []string{"-dev", "-retain-all", "7d", "-retain-daily", "0", "-purge-deleted-after", "36h", "-retention", "off"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := retention.Policy{Off: true, KeepAll: 7 * retention.Day, PurgeDeletedAfter: 36 * time.Hour}
	if c.Retention != want {
		t.Errorf("got %+v, want %+v", c.Retention, want)
	}
	for _, bad := range [][]string{
		{"-retention", "maybe"}, {"-retain-all", "-1d"}, {"-retain-all", "xd"}, {"-retain-daily", "soon"},
		{"-retain-all", "30d", "-retain-daily", "14d"},
	} {
		if _, err := parse(t, append([]string{"-dev"}, bad...), nil); err == nil {
			t.Errorf("%v was accepted", bad)
		}
	}
}

func TestAssetsGCFlags(t *testing.T) {
	c, err := parse(t, []string{"-dev"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c.AssetsGC.Mode != "dry-run" || c.AssetsGC.Every != 24*time.Hour || c.AssetsGC.Missing != "no -assets-url" {
		t.Errorf("default %+v", c.AssetsGC)
	}
	key := filepath.Join(t.TempDir(), "signing.pem")
	_, pem, _ := tokens.GenerateKey()
	if err := os.WriteFile(key, pem, 0o600); err != nil {
		t.Fatal(err)
	}
	vars := map[string]string{EnvSecret: testSecret, EnvSigningKeyFile: key}
	args := []string{"-dev", "-assets-url", "http://localhost:8787", "-host-url", "http://localhost:8790", "-assets-gc", "on"}
	if _, err := parse(t, args, vars); err == nil || !strings.Contains(err.Error(), EnvHostToken) {
		t.Errorf("on without the host token: %v", err)
	}
	vars[EnvHostToken] = "secret"
	c, err = parse(t, append(args, "-assets-gc-every", "6h", "-assets-gc-assets-url", "http://pb-assets:8787"), vars)
	if err != nil {
		t.Fatal(err)
	}
	want := AssetsGC{Mode: "on", Every: 6 * time.Hour, AssetsURL: "http://pb-assets:8787", HostURL: "http://localhost:8790"}
	if c.AssetsGC != want {
		t.Errorf("got %+v, want %+v", c.AssetsGC, want)
	}
	for _, bad := range [][]string{
		{"-assets-gc", "yes"}, {"-assets-gc-every", "1s"}, {"-assets-gc-host-url", "pb-host:8790"}, {"-assets-gc", "on"},
		// Plain http carries the tokens in the clear: only on the deployment's own network.
		{"-assets-gc-host-url", "http://host.example.com:8790"}, {"-assets-gc-assets-url", "http://203.0.113.5:8787"},
	} {
		if _, err := parse(t, append([]string{"-dev"}, bad...), nil); err == nil {
			t.Errorf("%v was accepted", bad)
		}
	}
	for _, good := range []string{"http://pb-host:8790", "http://10.0.0.5:8790", "http://127.0.0.1:8790", "http://[::1]:8790", "https://host.example.com"} {
		if err := CheckServiceURL("-assets-gc-host-url", good); err != nil {
			t.Errorf("%s: %v", good, err)
		}
	}
}
