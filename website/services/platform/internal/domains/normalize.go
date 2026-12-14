// Package domains is the custom domains sites are published at: which names
// may be claimed, proving a claim with a DNS TXT record, and rechecking the
// verified ones so a domain that changes hands is released.
package domains

import (
	"errors"
	"net"
	"strings"
	"unicode"

	"golang.org/x/net/idna"
)

// registration is IDNA 2008 (UTS #46, non-transitional) as for registering
// a name: input that would need mapping is refused rather than rewritten.
var registration = idna.New(idna.ValidateForRegistration())

// Normalize turns what a person typed into the domain's ASCII (A-label) form,
// as stored and served, and its Unicode form, as shown. The error says, for people,
// why a name cannot be one.
func Normalize(input string) (ascii, display string, err error) {
	name := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(input)), ".")
	if err := checkShape(name); err != nil {
		return "", "", err
	}
	ascii, err = registration.ToASCII(name)
	if err != nil {
		return "", "", errors.New("This is not a valid domain name.")
	}
	labels := strings.Split(ascii, ".")
	if len(labels) < 2 {
		return "", "", errors.New("A domain has at least two parts, such as example.com.")
	}
	if strings.Trim(labels[len(labels)-1], "0123456789") == "" {
		return "", "", errors.New("A domain's last part cannot be a number.")
	}
	display, err = idna.ToUnicode(ascii)
	if err != nil {
		return "", "", errors.New("This is not a valid domain name.")
	}
	return ascii, display, nil
}

// checkShape refuses what is not a bare host name, with a message for each
// mistake people make: a pasted address, a port, a wildcard, an IP address.
func checkShape(name string) error {
	switch {
	case name == "":
		return errors.New("Enter a domain name, such as www.example.com.")
	case strings.HasSuffix(name, "."):
		return errors.New("This is not a valid domain name.")
	case strings.Contains(name, "/"):
		return errors.New("Enter the domain alone, without https:// or a path.")
	case net.ParseIP(strings.Trim(name, "[]")) != nil:
		return errors.New("An IP address cannot be a site's domain.")
	case strings.Contains(name, ":"):
		return errors.New("Enter the domain alone, without a port.")
	case strings.Contains(name, "*"):
		return errors.New("A wildcard cannot be claimed; add each name.")
	case strings.Contains(name, "_"):
		return errors.New("A domain name cannot contain _.")
	case strings.ContainsFunc(name, unicode.IsSpace):
		return errors.New("A domain name cannot contain spaces.")
	}
	return nil
}
