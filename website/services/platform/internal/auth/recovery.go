package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"strings"
	"time"

	"github.com/qstarling/websitebuilder/website/services/platform/internal/store"
)

// RecoveryCodeCount is how many recovery codes an account gets at a time.
const RecoveryCodeCount = 10

// ErrInvalidRecovery is the one answer to a failed recovery, whatever failed.
var ErrInvalidRecovery = errors.New("auth: invalid recovery")

// NewRecoveryCode is 80 random bits as 16 base32 characters in groups of
// four: xxxx-xxxx-xxxx-xxxx.
func NewRecoveryCode() string {
	var b [10]byte
	_, _ = rand.Read(b[:])
	s := store.Base32(b[:])
	return s[0:4] + "-" + s[4:8] + "-" + s[8:12] + "-" + s[12:16]
}

// normalizeRecoveryCode accepts a code in any case, with or without the
// hyphens and spaces a person might type.
func normalizeRecoveryCode(code string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(code) {
		if r != '-' && r != ' ' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// HashRecoveryCode is what the database keeps of a code.
func HashRecoveryCode(code string) []byte {
	sum := sha256.Sum256([]byte("pb-api recovery code\x00" + normalizeRecoveryCode(code)))
	return sum[:]
}

// ReplaceRecoveryCodes deletes a user's codes and makes a new set, returned
// once so the person can write them down.
func ReplaceRecoveryCodes(ctx context.Context, q store.Queries, userID string) ([]string, error) {
	if err := q.DeleteRecoveryCodes(ctx, userID); err != nil {
		return nil, err
	}
	codes := make([]string, RecoveryCodeCount)
	for i := range codes {
		codes[i] = NewRecoveryCode()
		err := q.CreateRecoveryCode(ctx, store.RecoveryCode{
			ID: store.NewID(store.PrefixRecoveryCode), UserID: userID, CodeHash: HashRecoveryCode(codes[i]),
		})
		if err != nil {
			return nil, err
		}
	}
	return codes, nil
}

// UseRecoveryCode checks code against the user's unused codes and marks the
// match used. Every code is compared, in constant time, so the time taken
// does not say which (or whether one) matched. It returns ErrInvalidRecovery
// for a wrong or used code.
func UseRecoveryCode(ctx context.Context, q store.Queries, userID, code string, now time.Time) error {
	codes, err := q.ListUnusedRecoveryCodes(ctx, userID)
	if err != nil {
		return err
	}
	return useMatching(ctx, q, codes, HashRecoveryCode(code), now)
}

func useMatching(ctx context.Context, q store.Queries, codes []store.RecoveryCode, got []byte, now time.Time) error {
	match := ""
	for _, c := range codes {
		if subtle.ConstantTimeCompare(c.CodeHash, got) == 1 {
			match = c.ID
		}
	}
	if match == "" {
		return ErrInvalidRecovery
	}
	// A concurrent use of the same code loses here: the store only marks an unused code.
	if err := q.UseRecoveryCode(ctx, match, now); errors.Is(err, store.ErrNotFound) {
		return ErrInvalidRecovery
	} else if err != nil {
		return err
	}
	return nil
}
