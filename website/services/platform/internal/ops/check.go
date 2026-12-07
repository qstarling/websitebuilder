package ops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// blobPage is how many blobs Check reads at a time.
const blobPage = 500

// Report is what Check found: the rows of each table, and every problem.
type Report struct {
	Counts   map[string]int64
	Problems []string
}

// OK reports whether Check found no problem.
func (r *Report) OK() bool { return len(r.Problems) == 0 }

func (r *Report) problem(format string, args ...any) {
	r.Problems = append(r.Problems, fmt.Sprintf(format, args...))
}

// Write prints the report: a line per table, then a line per problem.
func (r *Report) Write(w io.Writer) {
	for _, t := range Tables {
		if n, ok := r.Counts[t.Name]; ok {
			fmt.Fprintf(w, "%-20s %d rows\n", t.Name, n)
		}
	}
	for _, p := range r.Problems {
		fmt.Fprintf(w, "problem: %s\n", p)
	}
	if r.OK() {
		fmt.Fprintln(w, "no problems found")
	}
}

// Check reads the whole database, of either dialect, and reports what is
// inconsistent: a schema newer than this binary's, a document whose bytes do
// not have its hash (a pruned one has no bytes to check), a revision without
// its document, a configuration head outside its project, and a project
// whose recorded storage is not the sum of its unpruned documents. It
// changes nothing.
func Check(ctx context.Context, m store.Migrator) (*Report, error) {
	r := &Report{Counts: map[string]int64{}}
	if err := CheckSchema(ctx, m); errors.Is(err, ErrNewerSchema) {
		r.problem("%v", err)
		return r, nil
	} else if err != nil {
		return nil, err
	}
	for _, step := range []func(context.Context, store.Migrator, *Report) error{
		countRows, checkBlobs, checkRevisionBlobs, checkHeads, checkBytesUsed,
	} {
		if err := step(ctx, m, r); err != nil {
			return nil, err
		}
	}
	return r, nil
}

func countRows(ctx context.Context, m store.Migrator, r *Report) error {
	for _, t := range Tables {
		var n int64
		if err := m.DB().QueryRowContext(ctx, "SELECT COUNT(*) FROM "+t.Name).Scan(&n); err != nil {
			return fmt.Errorf("count %s: %w", t.Name, err)
		}
		r.Counts[t.Name] = n
	}
	return nil
}

func checkBlobs(ctx context.Context, m store.Migrator, r *Report) error {
	project, sha := "", []byte(nil)
	for {
		page, err := m.ListBlobsPage(ctx, project, sha, blobPage)
		if err != nil {
			return fmt.Errorf("list documents: %w", err)
		}
		for _, b := range page {
			if b.PrunedAt != nil {
				continue // retention emptied it: nothing to hash
			}
			if sum := sha256.Sum256(b.Bytes); !bytes.Equal(sum[:], b.SHA256) || int64(len(b.Bytes)) != b.Size {
				r.problem("project %s: the document %x does not match its hash or size", b.ProjectID, b.SHA256)
			}
		}
		if len(page) < blobPage {
			return nil
		}
		last := page[len(page)-1]
		project, sha = last.ProjectID, last.SHA256
	}
}

// checkRevisionBlobs finds revisions whose document is missing, which the
// foreign key prevents unless it was off when the rows were written.
func checkRevisionBlobs(ctx context.Context, m store.Migrator, r *Report) error {
	var n int64
	err := m.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM revisions r
		LEFT JOIN document_blobs b ON b.project_id = r.project_id AND b.sha256 = r.blob_sha256
		WHERE b.project_id IS NULL`).Scan(&n)
	if err != nil {
		return fmt.Errorf("check revisions: %w", err)
	}
	if n > 0 {
		r.problem("%d revisions have no document", n)
	}
	return nil
}

func checkHeads(ctx context.Context, m store.Migrator, r *Report) error {
	heads, err := m.ListConfigurationHeads(ctx)
	if err != nil {
		return fmt.Errorf("list configurations: %w", err)
	}
	for _, h := range heads {
		if h.RevisionProjectID != h.ProjectID {
			r.problem("project %s: the configuration %q has the head %s, which is not one of its revisions",
				h.ProjectID, h.Name, h.RevisionID)
		}
	}
	return nil
}

func checkBytesUsed(ctx context.Context, m store.Migrator, r *Report) error {
	sums, err := m.SumBlobSizesByProject(ctx)
	if err != nil {
		return fmt.Errorf("sum documents: %w", err)
	}
	for _, s := range sums {
		if s.BytesUsed != s.BlobBytes {
			r.problem("project %s: records %d bytes used, but its documents take %d", s.ProjectID, s.BytesUsed, s.BlobBytes)
		}
	}
	return nil
}
