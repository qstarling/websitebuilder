package ops

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// UserReview is a user as a restored backup has them, for an operator to
// check against what changed since the backup was taken.
type UserReview struct {
	store.User
	// CodesInvalidated is how many unused recovery codes AfterRestore deleted.
	CodesInvalidated int
	Passkeys         []store.Credential
}

// Review lists every user after a restore, those who cannot sign in first.
type Review []UserReview

// AfterRestore ends what a restored backup brought back that may have been
// used or revoked since it was taken: every session, WebAuthn ceremony, CLI
// login, recovery code and unused invite, and every API token when
// revokeAPITokens is set. It forgets the asset garbage collection's instance
// id too, so pb-assets refuses this database's marks (foreign-instance) until
// an operator has checked it holds every project: a backup lacks the projects
// made since, whose assets would otherwise be collected. It records the restore in the audit log, and
// returns the users to review: disabling a user or removing a passkey since
// the backup cannot be told apart from never having done it.
func AfterRestore(ctx context.Context, st store.Store, revokeAPITokens bool) (Review, error) {
	var review Review
	err := st.Tx(ctx, func(q store.Queries) error {
		var err error
		if review, err = reviewUsers(ctx, q); err != nil {
			return err
		}
		deletes := []func(context.Context) error{
			q.DeleteAllSessions, q.DeleteAllCeremonies, q.DeleteAllCLILogins, q.DeleteAllRecoveryCodes, q.DeleteUnusedInvites,
			func(ctx context.Context) error { return q.DeleteSetting(ctx, assetgc.InstanceKey) },
		}
		target := "sessions, ceremonies, cli-logins, recovery-codes, invites, " + assetgc.InstanceKey
		if revokeAPITokens {
			deletes = append(deletes, q.DeleteAllAPITokens)
			target += ", api-tokens"
		}
		for _, del := range deletes {
			if err := del(ctx); err != nil {
				return err
			}
		}
		return q.CreateAuditEvent(ctx, store.AuditEvent{
			ID: store.NewID(store.PrefixAudit), Kind: "restore", Target: target, CreatedAt: store.Now(),
		})
	})
	return review, err
}

// reviewUsers lists every user with their passkeys and unused recovery codes.
func reviewUsers(ctx context.Context, q store.Queries) (Review, error) {
	users, err := q.ListUsers(ctx)
	if err != nil {
		return nil, err
	}
	review := make(Review, len(users))
	for i, u := range users {
		codes, err := q.ListUnusedRecoveryCodes(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		passkeys, err := q.ListCredentials(ctx, u.ID)
		if err != nil {
			return nil, err
		}
		review[i] = UserReview{User: u, CodesInvalidated: len(codes), Passkeys: passkeys}
	}
	// Users without a passkey first. Stable, so users keep ListUsers'
	// username order within each group.
	slices.SortStableFunc(review, func(a, b UserReview) int {
		return min(len(a.Passkeys), 1) - min(len(b.Passkeys), 1)
	})
	return review, nil
}

// reviewHeader says what to do with the review.
const reviewHeader = `review: the backup brought back every user and passkey as they were when it was taken.
  Disable again anyone disabled since (pb-api user disable <username>), and ask users to remove
  passkeys they removed since and to make new recovery codes (Account, New recovery codes):
  every recovery code and unused invite was deleted.
`

// Write prints the review: a line per user, and with verbose a line per passkey.
func (r Review) Write(w io.Writer, verbose bool) {
	fmt.Fprint(w, reviewHeader)
	for _, u := range r {
		fmt.Fprintln(w, "  "+u.line())
		if verbose {
			for _, c := range u.Passkeys {
				fmt.Fprintf(w, "      passkey %q created %s, last used %s\n", c.Name, day(&c.CreatedAt), day(c.LastUsedAt))
			}
		}
	}
}

// line is a user's one-line summary.
func (u UserReview) line() string {
	parts := []string{u.Username}
	if u.IsAdmin {
		parts = append(parts, "admin")
	}
	if u.DisabledAt != nil {
		parts = append(parts, "disabled "+day(u.DisabledAt))
	} else {
		parts = append(parts, "active")
	}
	parts = append(parts, fmt.Sprintf("%d recovery codes invalidated", u.CodesInvalidated))
	if len(u.Passkeys) == 0 {
		return fmt.Sprintf("NO PASSKEY: cannot sign in: %s; give them recovery codes: pb-api user recovery-codes %s",
			strings.Join(parts, ", "), u.Username)
	}
	parts = append(parts, fmt.Sprintf("%d passkeys, last used %s", len(u.Passkeys), day(lastUse(u.Passkeys))))
	return strings.Join(parts, ", ")
}

// lastUse is the latest use of any of the passkeys, or nil.
func lastUse(passkeys []store.Credential) *time.Time {
	var last *time.Time
	for _, c := range passkeys {
		if c.LastUsedAt != nil && (last == nil || c.LastUsedAt.After(*last)) {
			last = c.LastUsedAt
		}
	}
	return last
}

func day(t *time.Time) string {
	if t == nil {
		return "never"
	}
	return t.Format(time.DateOnly)
}

// ErrUserDisabled refuses recovery codes for a disabled account, which
// could not sign in with them.
var ErrUserDisabled = errors.New("the account is disabled")

// IssueRecoveryCodes replaces a user's recovery codes with a new set,
// returned once, and records it: the way back in for a user with no
// passkey, such as one a restore left without codes.
func IssueRecoveryCodes(ctx context.Context, st store.Store, username string) ([]string, error) {
	var codes []string
	err := st.Tx(ctx, func(q store.Queries) error {
		u, err := q.GetUserByUsername(ctx, username)
		if err != nil {
			return err
		}
		if u.DisabledAt != nil {
			return ErrUserDisabled
		}
		if codes, err = auth.ReplaceRecoveryCodes(ctx, q, u.ID); err != nil {
			return err
		}
		return q.CreateAuditEvent(ctx, store.AuditEvent{
			ID: store.NewID(store.PrefixAudit), UserID: u.ID, Kind: "recovery-codes-issued", Target: u.ID, CreatedAt: store.Now(),
		})
	})
	return codes, err
}
