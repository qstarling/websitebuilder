package domains

import (
	"errors"
	"fmt"
	"strings"

	"golang.org/x/net/publicsuffix"
)

// specialUse are names that never resolve on the public internet (RFC 6761,
// RFC 6762, RFC 7686 and the .internal TLD).
var specialUse = []string{"localhost", "local", "internal", "test", "example", "invalid", "onion"}

// Policy is which domains may be claimed on this platform.
type Policy struct {
	// PlatformHosts are the platform's own hosts (the editor's, the sites',
	// pb-host's and pb-assets'): neither they nor names under them can be claimed.
	PlatformHosts []string
	// EditorHost is the editor's host, whose site (eTLD+1) is refused too:
	// the same reasoning as -sites-url's same-site check.
	EditorHost    string
	AllowSameSite bool
}

// maxNameLen is the longest a DNS name can be written, without its final dot.
const maxNameLen = 253

// Check says why an ASCII domain (from Normalize) cannot be claimed, or nil.
func (p Policy) Check(ascii string) error {
	if len(RecordName(ascii)) > maxNameLen {
		return fmt.Errorf("This domain is too long: its TXT record's name, %s, would be over %d characters.", RecordName("<domain>"), maxNameLen)
	}
	if suffix, _ := publicsuffix.PublicSuffix(ascii); suffix == ascii {
		return fmt.Errorf("%s is a public suffix, under which anyone may register names: claim a name under it instead.", ascii)
	}
	for _, tld := range specialUse {
		if under(ascii, tld) {
			return fmt.Errorf("Names under .%s are not on the public internet.", tld)
		}
	}
	for _, host := range p.PlatformHosts {
		if under(ascii, host) {
			return fmt.Errorf("%s is one of this platform's own addresses.", ascii)
		}
	}
	if !p.AllowSameSite && Registrable(ascii) == Registrable(p.EditorHost) {
		return errors.New("A published site on the editor's domain could attack its sessions; use another domain.")
	}
	return nil
}

// under reports whether name is host or a name under it.
func under(name, host string) bool { return name == host || strings.HasSuffix(name, "."+host) }

// Registrable is a host's eTLD+1, or the host itself when it has none (an
// IP address, or a bare public suffix such as localhost).
func Registrable(host string) string {
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	site, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil {
		return host
	}
	return site
}
