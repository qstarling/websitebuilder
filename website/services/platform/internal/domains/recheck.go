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
			case errors.Is(err, store.ErrNotFound): // a later check took its turn, or deleted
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

// recheck checks one domain and records the outcome. ErrNotFound when
// another check has taken its turn since it was listed.
func (r *Rechecker) recheck(ctx context.Context, d store.SiteDomain, now time.Time) (Outcome, bool, error) {
	if err := r.Store.SetSiteDomainChecked(ctx, d.ID, now, now.Add(-RecheckInterval)); err != nil {
		return Outcome{}, false, err
	}
	outcome := r.Verifier.Check(ctx, d.Domain, d.Token)
	var lapsed bool
	err := r.Store.Tx(ctx, func(q store.Queries) (err error) {
		lapsed, err = Record(ctx, q, d, now, outcome)
		return err
	})
	return outcome, lapsed, err
}

// Record writes the outcome of d's check made at `at`, and lapses d, with
// an audit event, once a definite failure finds its record missing for
// Grace. It reports whether d lapsed. ErrNotFound when a later check has
// been recorded since, which then changes nothing.
func Record(ctx context.Context, q store.Queries, d store.SiteDomain, at time.Time, o Outcome) (bool, error) {
	if o.OK {
		return false, q.MarkSiteDomainVerified(ctx, d.ID, at)
	}
	if err := q.MarkSiteDomainProblem(ctx, d.ID, at, o.Problem, o.Definite); err != nil || !o.Definite {
		return false, err
	}
	if err := q.LapseSiteDomain(ctx, d.ID, at, at.Add(-Grace)); errors.Is(err, store.ErrNotFound) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return true, q.CreateAuditEvent(ctx, store.AuditEvent{
		ID: store.NewID(store.PrefixAudit), Kind: "domain-lapse", Target: d.Domain, CreatedAt: at,
	})
}
