package store

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// FormatFile, in the store's folder, is the store's format: a number, which
// a release that cannot read the store safely refuses. A store without one is
// format 0.
const FormatFile = "store-format"

// Formats.
const (
	// FormatCollected is a store the garbage collector has changed: records
	// in its quarantine, and quota releases in the ledger, which a release
	// before it reads as charges.
	FormatCollected = 1
	// Format is the newest this release reads.
	Format = FormatCollected
)

// ReadFormat is the format of the store at root.
func ReadFormat(root string) (int, error) {
	data, err := os.ReadFile(filepath.Join(root, FormatFile))
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%s: %q is not a store format", FormatFile, strings.TrimSpace(string(data)))
	}
	return n, nil
}

// CheckFormat refuses a store of a newer format than this release reads.
func CheckFormat(root string) error {
	n, err := ReadFormat(root)
	if err != nil {
		return err
	}
	if n > Format {
		return fmt.Errorf("the asset store at %s is of format %d, which a newer pb-assets wrote; this one reads up to %d. "+
			"Run that release again, or restore a backup taken before it (pb-assets OPERATIONS.md, Upgrade)", root, n, Format)
	}
	return nil
}

// RaiseFormat records that the store at root is now of format n, unless it
// is of n or newer already. The write is durable before it returns: a marker
// already there is synced again, as an earlier write's folder sync may have
// failed.
func RaiseFormat(root string, n int) error {
	have, err := ReadFormat(root)
	if err != nil {
		return err
	}
	if have >= n {
		return syncDir(root)
	}
	return WriteAtomic(filepath.Join(root, FormatFile), []byte(strconv.Itoa(n)+"\n"))
}
