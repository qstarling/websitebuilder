package config

import (
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Buckets are the rate limits by their ratelimit bucket names, which are
// also -limit's names and the rate_limited_total metric's labels.
func (l *Limits) Buckets() map[string]*Rate {
	return map[string]*Rate{
		"register":         &l.RegisterPerIP,
		"login":            &l.LoginPerIP,
		"recover-ip":       &l.RecoverPerIP,
		"recover-username": &l.RecoverPerUsername,
		"user":             &l.PerUser,
		"project-push":     &l.PushesPerProject,
		"deploy-token":     &l.DeployTokensPerUser,
		"upload-token":     &l.UploadTokensPerUser,
		"cli-login":        &l.CLILoginPerIP,
		"cli-poll":         &l.CLIPollPerIP,
		"cli-code":         &l.CLICodeLookups,
		"domain":           &l.DomainChecksPerUser,
		"site-member":      &l.SiteMembersPerUser,
	}
}

// rateUnits are -limit's units.
var rateUnits = map[string]time.Duration{"s": time.Second, "m": time.Minute, "h": time.Hour}

// setRates applies each -limit <bucket>=<N>/<s|m|h>: a bucket named twice,
// an unknown one or a malformed rate fails.
func (l *Limits) setRates(values []string) error {
	buckets := l.Buckets()
	seen := map[string]bool{}
	for _, v := range values {
		name, rate, ok := strings.Cut(v, "=")
		dst, known := buckets[name]
		switch {
		case !ok:
			return fmt.Errorf("-limit %q must be <bucket>=<N>/<s|m|h>", v)
		case !known:
			return fmt.Errorf("-limit %q: no bucket %q (the buckets: %s)", v, name, strings.Join(slices.Sorted(maps.Keys(buckets)), ", "))
		case seen[name]:
			return fmt.Errorf("-limit names %q twice", name)
		}
		seen[name] = true
		r, err := parseRate(rate)
		if err != nil {
			return fmt.Errorf("-limit %q: %w", v, err)
		}
		*dst = r
	}
	return nil
}

func parseRate(s string) (Rate, error) {
	count, unit, _ := strings.Cut(s, "/")
	n, err := strconv.Atoi(count)
	per, ok := rateUnits[unit]
	if err != nil || n < 1 || !ok {
		return Rate{}, fmt.Errorf("%q is not a rate such as 360/h: a positive count per s, m or h", s)
	}
	return Rate{N: n, Per: per}, nil
}
