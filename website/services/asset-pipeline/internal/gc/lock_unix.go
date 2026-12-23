//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package gc

import (
	"os"
	"path/filepath"
	"syscall"
)

// LockStore waits for, then holds, the store's garbage collector lock: the
// server takes it for each mark, `pb-assets gc restore` and `gc
// reset-instance` for their change, and `pb-assets backup` while it copies
// the quarantine, so none runs halfway through another, even from another
// process. Call the returned function to unlock.
func LockStore(root string) (func(), error) {
	path := filepath.Join(root, lockFile)
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		// A backup may read a store it cannot write; the lock works all the same.
		if f, err = os.Open(path); err != nil {
			return nil, err
		}
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return func() { f.Close() }, nil
}
