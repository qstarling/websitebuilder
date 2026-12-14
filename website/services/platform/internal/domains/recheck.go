package domains

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

const (
	// RecheckBatch is how many verified domains a Step rechecks.
	RecheckBatch = 50
	// RecheckInterval is how often a verified domain is rechecked.
	RecheckInterval = 24 * time.Hour
	// Grace is how long a verified domain's record may be missing before it lapses.
	Grace = 72 * time.Hour
	// PendingFor is how long a claim may wait for its record before it is deleted.
	PendingFor = 7 * 24 * time.Hour
	// rechecks is how many rechecks a Step runs at once.
	rechecks = 4
)

// RecheckResult is what a Step did.
type RecheckResult struct {
	// Checks counts the rechecks by Outcome.Label.
	Checks map[string]int
	// Lapsed are the domains no longer verified.
	Lapsed []store.SiteDomain
}

// Rechecker rechecks verified domains, so that one whose record is gone (the
// domain expired, or changed hands) stops being served, and deletes claims
// never verified. Several nodes may run it at once: each recheck first takes
// the domain's turn in the store.
type Rechecker struct {
	Store    store.Store
	Verifier *Verifier
}

// Step deletes stale claims, then rechecks up to RecheckBatch verified
// domains, those checked longest ago first.
func (r *Rechecker) Step(ctx context.Context, now time.Time) (RecheckResult, error) {
	res := RecheckResult{Checks: map[string]int{}}
	if err := r.Store.DeleteStalePendingDomains(ctx, now.Add(-PendingFor)); err != nil {
		return res, err
	}
	due, err := r.Store.ListDomainsToRecheck(ctx, now.Add(-RecheckInterval), RecheckBatch)
	if err != nil {
		return res, err
	}
	var (
		mu   sync.Mutex
		wg   sync.WaitGroup
		errs []error
	)
	turns := make(chan struct{}, rechecks)
	for _, d := range due {
		turns <- struct{}{}
		wg.Go(func() {
			defer func() { <-turns }()
			outcome, lapsed, err := r.recheck(ctx, d, now)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case errors.Is(err, store.ErrNotFound): // checked by another node since, or deleted
			case err != nil:
				errs = append(errs, err)
			default:
				res.Checks[outcome.Label()]++
				if lapsed {
					res.Lapsed = append(res.Lapsed, d)
				}
			}
		})
	}
	wg.Wait()
	return res, errors.Join(errs...)
}

// recheck checks one domain and records the outcome, lapsing the domain once
// its record has been missing for Grace. ErrNotFound when another node has
// checked it since it was listed.
func (r *Rechecker) recheck(ctx context.Context, d store.SiteDomain, now time.Time) (Outcome, bool, error) {
	if err := r.Store.SetSiteDomainChecked(ctx, d.ID, now, now.Add(-RecheckInterval)); err != nil {
		return Outcome{}, false, err
	}
	outcome := r.Verifier.Check(ctx, d.Domain, d.Token)
	switch {
	case outcome.OK:
		return outcome, false, r.Store.MarkSiteDomainVerified(ctx, d.ID, now)
	case !outcome.Definite:
		return outcome, false, nil
	}
	if err := r.Store.MarkSiteDomainFailing(ctx, d.ID, now, outcome.Problem); err != nil {
		return outcome, false, err
	}
	if d.FailingSince == nil || now.Sub(*d.FailingSince) < Grace {
		return outcome, false, nil
	}
	return outcome, true, r.lapse(ctx, d, now)
}

// lapse unverifies a domain and records it in the audit log.
func (r *Rechecker) lapse(ctx context.Context, d store.SiteDomain, now time.Time) error {
	return r.Store.Tx(ctx, func(q store.Queries) error {
		if err := q.LapseSiteDomain(ctx, d.ID, now); err != nil {
			return err
		}
		return q.CreateAuditEvent(ctx, store.AuditEvent{
			ID: store.NewID(store.PrefixAudit), Kind: "domain-lapse", Target: d.Domain, CreatedAt: now,
		})
	})
}
