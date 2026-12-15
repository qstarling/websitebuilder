package domains

import (
	"encoding/json"
	"os"
	"testing"
)

// corpus is shared with pb-host's parity test (apps/host), which holds its
// own domain check to the same answers.
const corpus = "../../../../testdata/domains/cases.json"

func TestNormalizeCorpus(t *testing.T) {
	data, err := os.ReadFile(corpus)
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Input  string  `json:"input"`
		ASCII  *string `json:"ascii"`
		Reason string  `json:"reason"`
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		ascii, _, err := Normalize(c.Input)
		switch {
		case c.ASCII == nil && err == nil:
			t.Errorf("%q (%s): accepted as %q", c.Input, c.Reason, ascii)
		case c.ASCII != nil && err != nil:
			t.Errorf("%q (%s): %v", c.Input, c.Reason, err)
		case c.ASCII != nil && ascii != *c.ASCII:
			t.Errorf("%q (%s): got %q, want %q", c.Input, c.Reason, ascii, *c.ASCII)
		}
	}
}

func TestNormalizeDisplaysUnicode(t *testing.T) {
	for input, want := range map[string]string{"xn--bcher-kva.de": "bücher.de", "BÜCHER.de": "bücher.de", "example.com": "example.com"} {
		if _, display, err := Normalize(input); err != nil || display != want {
			t.Errorf("%q: display %q, %v; want %q", input, display, err, want)
		}
	}
}

func TestNormalizeSaysWhy(t *testing.T) {
	for input, want := range map[string]string{
		"https://example.com": "Enter the domain alone, without https:// or a path.",
		"example.com:443":     "Enter the domain alone, without a port.",
		"10.0.0.1":            "An IP address cannot be a site's domain.",
		"*.example.com":       "A wildcard cannot be claimed; add each name.",
		"example":             "A domain has at least two parts, such as example.com.",
		"example.com..":       "This is not a valid domain name.",
	} {
		if _, _, err := Normalize(input); err == nil || err.Error() != want {
			t.Errorf("%q: %v, want %q", input, err, want)
		}
	}
}
