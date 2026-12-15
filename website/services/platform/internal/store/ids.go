package store

import (
	"crypto/rand"
	"encoding/base32"
	"strings"
)

// ID prefixes, so an ID says what it names.
const (
	PrefixUser          = "usr_"
	PrefixProject       = "prj_"
	PrefixRevision      = "rev_"
	PrefixConfiguration = "cfg_"
	PrefixSite          = "site_"
	PrefixDomain        = "dom_"
	PrefixSession       = "ses_"
	PrefixRecoveryCode  = "rcv_"
	PrefixCeremony      = "cer_"
	PrefixAudit         = "aud_"
)

// lowerBase32 is RFC 4648 base32 in lowercase, without padding.
var lowerBase32 = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// NewID is prefix followed by 128 random bits in lowercase base32.
func NewID(prefix string) string {
	var b [16]byte
	_, _ = rand.Read(b[:]) // crypto/rand.Read never fails.
	return prefix + lowerBase32.EncodeToString(b[:])
}

// IDLength is the length of a NewID after its prefix.
const IDLength = 26

// IsID reports whether s looks like a NewID with the prefix, so a malformed
// ID can be answered without a query.
func IsID(prefix, s string) bool {
	rest, ok := strings.CutPrefix(s, prefix)
	if !ok || len(rest) != IDLength {
		return false
	}
	for _, c := range rest {
		if !(c >= 'a' && c <= 'z' || c >= '2' && c <= '7') {
			return false
		}
	}
	return true
}

// Base32 encodes b the way IDs are, for other identifiers made of random bytes.
func Base32(b []byte) string { return lowerBase32.EncodeToString(b) }
