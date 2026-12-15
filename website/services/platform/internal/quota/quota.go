// Package quota checks the per-account limits: projects owned, sites
// created, domains per site, configurations per project, and the storage an
// owner's documents take. Each check reads counts in the caller's
// transaction, so the decision and the write that follows it commit together.
package quota

import (
	"context"
	"errors"
	"fmt"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/config"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Exceeded is a quota a request would go over; its message is for people.
type Exceeded struct{ msg string }

func (e *Exceeded) Error() string { return e.msg }

// IsExceeded reports whether err is a quota refusal.
func IsExceeded(err error) bool {
	var e *Exceeded
	return errors.As(err, &e)
}

func exceeded(format string, args ...any) error { return &Exceeded{msg: fmt.Sprintf(format, args...)} }

// NewProject checks that the user may own one more project.
func NewProject(ctx context.Context, q store.Queries, l config.Limits, userID string) error {
	n, err := countLocked(ctx, q, userID, q.CountOwnedProjects)
	if err != nil {
		return err
	}
	if n >= int64(l.MaxProjects) {
		return exceeded("An account can own at most %d projects; delete one first.", l.MaxProjects)
	}
	return nil
}

// NewSite checks that the user may create one more site.
func NewSite(ctx context.Context, q store.Queries, l config.Limits, userID string) error {
	n, err := countLocked(ctx, q, userID, q.CountSitesCreatedBy)
	if err != nil {
		return err
	}
	if n >= int64(l.MaxSites) {
		return exceeded("An account can create at most %d sites.", l.MaxSites)
	}
	return nil
}

// countLocked counts under the user's lock, taken after any project or site
// lock the caller holds, so two requests at once cannot both take the last
// place.
func countLocked(ctx context.Context, q store.Queries, userID string, count func(context.Context, string) (int64, error)) (int64, error) {
	if err := q.LockKey(ctx, store.LockUser(userID)); err != nil {
		return 0, err
	}
	return count(ctx, userID)
}

// NewDomain checks that the site may have one more domain.
func NewDomain(ctx context.Context, q store.Queries, l config.Limits, siteID string) error {
	n, err := q.CountSiteDomains(ctx, siteID)
	if err != nil {
		return err
	}
	if n >= int64(l.MaxDomainsPerSite) {
		return exceeded("A site can have at most %d domains; remove one first.", l.MaxDomainsPerSite)
	}
	return nil
}

// NewConfiguration checks that the project may have one more configuration.
func NewConfiguration(ctx context.Context, q store.Queries, l config.Limits, projectID string) error {
	n, err := q.CountConfigurations(ctx, projectID)
	if err != nil {
		return err
	}
	if n >= int64(l.MaxConfigs) {
		return exceeded("A project can have at most %d configurations.", l.MaxConfigs)
	}
	return nil
}

// Storage checks that the owner's documents may take add more bytes: the
// owner pays for every project they own, whoever pushed to it, and deleted
// projects count until they are purged.
func Storage(ctx context.Context, q store.Queries, owner store.User, add int64) error {
	used, err := q.SumOwnedBytes(ctx, owner.ID)
	if err != nil {
		return err
	}
	if used+add > owner.QuotaBytes {
		return exceeded("The project owner's storage is full (%d of %d MiB).", used>>20, owner.QuotaBytes>>20)
	}
	return nil
}
