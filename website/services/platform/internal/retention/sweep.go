package retention

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// Batch is how many projects a Step prunes, and how many deleted ones it purges.
const Batch = 50

// ProjectResult is what pruning did to one project.
type ProjectResult struct {
	ProjectID string
	Revisions int   // revisions whose documents were pruned
	Bytes     int64 // the documents' bytes given back
}

// Result is what a Step or All did, or would do in a dry run.
type Result struct {
	Pruned []ProjectResult // projects with something pruned
	Purged []string        // projects purged
}

// Revisions is the revisions pruned in every project.
func (r Result) Revisions() int {
	n := 0
	for _, p := range r.Pruned {
		n += p.Revisions
	}
	return n
}

// Sweeper applies a Policy a batch of projects at a time, walking them by ID
// and wrapping at the end. Each project is pruned or purged in a transaction
// of its own holding the project's lock, so a push cannot reuse a document
// as it is pruned. It is idempotent, and several nodes may sweep at once.
// A Sweeper is for one goroutine.
type Sweeper struct {
	Store  store.Store
	Policy Policy
	// DryRun reports what would be pruned and purged, and changes nothing.
	DryRun bool
	after  string // the last project of the previous Step; "" to start over
}

// Step prunes the next Batch projects and purges up to Batch deleted ones.
func (s *Sweeper) Step(ctx context.Context, now time.Time) (Result, error) {
	if s.Policy.Off {
		return Result{}, nil
	}
	pruned, err := s.pruneNext(ctx, now)
	if err != nil {
		return Result{Pruned: pruned}, err
	}
	purged, err := s.purge(ctx, now)
	return Result{Pruned: pruned, Purged: purged}, err
}

// All sweeps every project once, from the first, and purges every project
// due to be.
func (s *Sweeper) All(ctx context.Context, now time.Time) (Result, error) {
	var res Result
	if s.Policy.Off {
		return res, nil
	}
	s.after = ""
	for {
		pruned, err := s.pruneNext(ctx, now)
		res.Pruned = append(res.Pruned, pruned...)
		if err != nil {
			return res, err
		}
		if s.after == "" {
			break
		}
	}
	for {
		purged, err := s.purge(ctx, now)
		res.Purged = append(res.Purged, purged...)
		if err != nil || s.DryRun || len(purged) < Batch {
			return res, err
		}
	}
}

// pruneNext prunes the Batch projects after the last one it pruned, and
// starts over after the last project.
func (s *Sweeper) pruneNext(ctx context.Context, now time.Time) ([]ProjectResult, error) {
	ids, err := s.Store.ListProjectsPage(ctx, s.after, Batch)
	if err != nil {
		return nil, err
	}
	s.after = ""
	if len(ids) == Batch {
		s.after = ids[len(ids)-1]
	}
	var out []ProjectResult
	for _, id := range ids {
		pr, err := s.prune(ctx, id, now)
		if err != nil {
			return out, fmt.Errorf("prune project %s: %w", id, err)
		}
		if pr.Revisions > 0 {
			out = append(out, pr)
		}
	}
	return out, nil
}

// prune empties the documents Plan lets go in one project.
func (s *Sweeper) prune(ctx context.Context, id string, now time.Time) (ProjectResult, error) {
	res := ProjectResult{ProjectID: id}
	err := s.Store.Tx(ctx, func(q store.Queries) error {
		res = ProjectResult{ProjectID: id}
		if err := q.LockKey(ctx, store.LockProject(id)); err != nil {
			return err
		}
		revs, heads, err := readProject(ctx, q, id)
		if err != nil {
			return err
		}
		blobs := blobsToPrune(revs, Plan(revs, heads, now, s.Policy))
		for _, r := range revs {
			if _, ok := blobs[string(r.BlobSHA256)]; ok {
				res.Revisions++
			}
		}
		for sha, size := range blobs {
			res.Bytes += size
			if err := s.pruneBlob(ctx, q, id, []byte(sha), size, now); err != nil {
				return err
			}
		}
		return nil
	})
	return res, err
}

// readProject reads a project's revisions and its configurations' heads.
func readProject(ctx context.Context, q store.Queries, id string) ([]store.RevisionMeta, map[string]bool, error) {
	revs, err := q.ListRevisionMetaForRetention(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	cfgs, err := q.ListConfigurations(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	heads := map[string]bool{}
	for _, c := range cfgs {
		heads[c.RevisionID] = true
	}
	return revs, heads, nil
}

func (s *Sweeper) pruneBlob(ctx context.Context, q store.Queries, id string, sha []byte, size int64, now time.Time) error {
	if s.DryRun {
		return nil
	}
	pruned, err := q.PruneBlob(ctx, id, sha, now)
	if err != nil || !pruned {
		return err
	}
	return q.AddProjectBytes(ctx, id, -size)
}

// purge hard-deletes up to Batch projects deleted more than PurgeDeletedAfter ago.
func (s *Sweeper) purge(ctx context.Context, now time.Time) ([]string, error) {
	if s.Policy.PurgeDeletedAfter == 0 {
		return nil, nil
	}
	before := now.Add(-s.Policy.PurgeDeletedAfter)
	ids, err := s.Store.ListPurgeableProjects(ctx, before, Batch)
	if err != nil || s.DryRun {
		return ids, err
	}
	var purged []string
	for _, id := range ids {
		err := s.Store.Tx(ctx, func(q store.Queries) error {
			if err := q.LockKey(ctx, store.LockProject(id)); err != nil {
				return err
			}
			if err := q.PurgeProject(ctx, id, before); err != nil {
				return err
			}
			return q.CreateAuditEvent(ctx, store.AuditEvent{
				ID: store.NewID(store.PrefixAudit), Kind: "project-purge", Target: id, CreatedAt: now,
			})
		})
		if errors.Is(err, store.ErrNotFound) {
			continue // another node purged it first
		}
		if err != nil {
			return purged, fmt.Errorf("purge project %s: %w", id, err)
		}
		purged = append(purged, id)
	}
	return purged, nil
}
