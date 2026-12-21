package ops

import (
	"bytes"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/assetgc"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/auth"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
	"github.com/qstarling/websitebuilder/website/services/platform/internal/store/storetest"
)

// TestAfterRestoreReview checks what a restore ends and lists: every
// recovery code and unused invite go, a used invite stays, and a user left
// without a passkey is flagged first, with the command that lets them back in.
func TestAfterRestoreReview(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		alice, zed := storetest.User(t, st, "alice"), storetest.User(t, st, "zed")
		used := time.Date(2026, 10, 1, 9, 0, 0, 0, time.UTC)
		must(t, st.CreateCredential(ctx, store.Credential{ID: []byte("alice-key"), UserID: alice.ID, PublicKey: []byte("k"),
			AAGUID: make([]byte, 16), Name: "laptop", CreatedAt: used, LastUsedAt: &used}))
		for _, u := range []store.User{alice, zed} {
			_, err := auth.ReplaceRecoveryCodes(ctx, st, u.ID)
			must(t, err)
		}
		must(t, st.DisableUser(ctx, alice.ID, used))
		must(t, st.CreateInvite(ctx, store.Invite{CodeHash: []byte("used"), ExpiresAt: store.Now().Add(time.Hour)}))
		must(t, st.UseInvite(ctx, []byte("used"), zed.ID, store.Now()))
		must(t, st.CreateInvite(ctx, store.Invite{CodeHash: []byte("unused"), ExpiresAt: store.Now().Add(time.Hour)}))

		instance, err := st.Setting(ctx, assetgc.InstanceKey, "inst_before")
		must(t, err)
		review, err := AfterRestore(ctx, st, false)
		must(t, err)
		// The asset garbage collection's id is new, so pb-assets refuses its marks until the projects are checked.
		if after, err := st.Setting(ctx, assetgc.InstanceKey, "inst_after"); err != nil || after == instance {
			t.Errorf("instance %q, then %q: %v", instance, after, err)
		}
		if len(review) != 2 || review[0].Username != "zed" || review[1].CodesInvalidated != auth.RecoveryCodeCount {
			t.Fatalf("review %+v", review)
		}
		if _, err := st.GetInvite(ctx, []byte("used")); err != nil {
			t.Errorf("the used invite went: %v", err)
		}
		if _, err := st.GetInvite(ctx, []byte("unused")); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("the unused invite is left: %v", err)
		}
		var out bytes.Buffer
		review.Write(&out, false)
		lines := strings.Split(strings.TrimSpace(out.String()), "\n")
		zedLine, aliceLine := lines[len(lines)-2], lines[len(lines)-1]
		if !strings.Contains(zedLine, "NO PASSKEY: cannot sign in") || !strings.Contains(zedLine, "pb-api user recovery-codes zed") {
			t.Errorf("zed: %q", zedLine)
		}
		if !strings.Contains(aliceLine, "alice, disabled 2026-10-01, 10 recovery codes invalidated, 1 passkeys, last used 2026-10-01") {
			t.Errorf("alice: %q", aliceLine)
		}
		out.Reset()
		review.Write(&out, true)
		if !strings.Contains(out.String(), `passkey "laptop" created 2026-10-01`) {
			t.Errorf("verbose: %s", out.String())
		}
	})
}

func TestIssueRecoveryCodes(t *testing.T) {
	storetest.Each(t, func(t *testing.T, open func(testing.TB) storetest.TestStore) {
		st := open(t)
		zed := storetest.User(t, st, "zed")
		codes, err := IssueRecoveryCodes(ctx, st, "zed")
		must(t, err)
		if len(codes) != auth.RecoveryCodeCount {
			t.Fatalf("codes %v", codes)
		}
		must(t, auth.UseRecoveryCode(ctx, st, zed.ID, codes[0], store.Now()))
		if _, err := IssueRecoveryCodes(ctx, st, "nobody"); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("nobody: %v", err)
		}
		gone := storetest.User(t, st, "gone")
		must(t, st.DisableUser(ctx, gone.ID, store.Now()))
		if _, err := IssueRecoveryCodes(ctx, st, "gone"); !errors.Is(err, ErrUserDisabled) {
			t.Errorf("disabled: %v", err)
		}
		var n int64
		must(t, st.DB().QueryRowContext(ctx, "SELECT COUNT(*) FROM audit_events WHERE kind = 'recovery-codes-issued'").Scan(&n))
		if n != 1 {
			t.Errorf("%d audit events", n)
		}
	})
}
