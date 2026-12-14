package domains

import "testing"

func TestPolicy(t *testing.T) {
	p := Policy{
		PlatformHosts: []string{"builder.example.com", "example-sites.net", "host.example-sites.net", "assets.example.org"},
		EditorHost:    "builder.example.com",
	}
	for domain, allowed := range map[string]bool{
		"www.my-blog.org":        true,
		"my-blog.org":            true,
		"blog.github.io":         true,
		"co.uk":                  false, // public suffixes, ICANN's and private ones
		"github.io":              false,
		"com":                    false,
		"example-sites.net":      false, // the platform's hosts, and names under them
		"blog.example-sites.net": false,
		"assets.example.org":     false,
		"cdn.assets.example.org": false,
		"example.org":            true,
		"builder.example.com":    false,
		"example.com":            false, // the editor's site
		"evil.example.com":       false,
		"printer.local":          false, // special-use names
		"db.internal":            false,
		"app.localhost":          false,
		"site.test":              false,
		"www.example":            false,
		"x.invalid":              false,
		"abcdefghij.onion":       false,
		"notlocal.com":           true,
		"example.com.evil.net":   true,
	} {
		if err := p.Check(domain); (err == nil) != allowed {
			t.Errorf("%s: %v, want allowed %v", domain, err, allowed)
		}
	}
}

func TestPolicyAllowSameSite(t *testing.T) {
	p := Policy{PlatformHosts: []string{"builder.example.com"}, EditorHost: "builder.example.com", AllowSameSite: true}
	if err := p.Check("blog.example.com"); err != nil {
		t.Errorf("same site allowed: %v", err)
	}
	if err := p.Check("builder.example.com"); err == nil {
		t.Error("the editor's own host must stay refused")
	}
}
