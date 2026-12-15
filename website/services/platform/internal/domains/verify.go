package domains

import (
	"context"
	"errors"
	"net"
	"slices"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Why a check did not pass, as the API names it.
const (
	ProblemTXTMissing     = "txt-missing"
	ProblemTXTMismatch    = "txt-mismatch"
	ProblemDNSUnavailable = "dns-unavailable"
)

const (
	// LookupTimeout bounds one TXT lookup.
	LookupTimeout = 5 * time.Second
	// MaxLookups is how many lookups a server runs at once.
	MaxLookups = 8
)

// Resolver looks up TXT records; *net.Resolver is one.
type Resolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

// RecordName is the TXT record that proves a claim of domain.
func RecordName(domain string) string { return "_pb-verify." + domain }

// RecordValue is the TXT record's value for a claim's token.
func RecordValue(token string) string { return "pb-verify=" + token }

// NewToken is a new claim's token: random, and public once in DNS.
func NewToken() string { return store.NewID("") }

// Outcome is what a check found. Only a definite failure (no record, or no
// matching one) counts against a verified domain; a DNS failure says nothing
// about who holds the domain.
type Outcome struct {
	OK       bool
	Definite bool
	Problem  string
}

// Label is the outcome as the checks metric counts it.
func (o Outcome) Label() string {
	switch {
	case o.OK:
		return "ok"
	case o.Definite:
		return "failing"
	}
	return "unavailable"
}

// Verifier checks claims' TXT records. It is safe for concurrent use.
type Verifier struct {
	resolver Resolver
	sem      chan struct{}
}

// NewVerifier checks with resolver, at most MaxLookups at a time.
func NewVerifier(resolver Resolver) *Verifier {
	return &Verifier{resolver: resolver, sem: make(chan struct{}, MaxLookups)}
}

// Check looks for the TXT record proving a claim of domain with token.
func (v *Verifier) Check(ctx context.Context, domain, token string) Outcome {
	select {
	case v.sem <- struct{}{}:
		defer func() { <-v.sem }()
	case <-ctx.Done():
		return Outcome{Problem: ProblemDNSUnavailable}
	}
	ctx, cancel := context.WithTimeout(ctx, LookupTimeout)
	defer cancel()
	// Absolute, so that a resolver does not also try it under its search domains.
	records, err := v.resolver.LookupTXT(ctx, RecordName(domain)+".")
	var dnsErr *net.DNSError
	switch {
	case err == nil && slices.Contains(records, RecordValue(token)):
		return Outcome{OK: true, Definite: true}
	case err == nil && len(records) > 0:
		return Outcome{Definite: true, Problem: ProblemTXTMismatch}
	case err == nil, errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		return Outcome{Definite: true, Problem: ProblemTXTMissing}
	}
	return Outcome{Problem: ProblemDNSUnavailable}
}

// NewResolver is a resolver that asks only the DNS server at addr (host:port).
func NewResolver(addr string) *net.Resolver {
	return &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}}
}
