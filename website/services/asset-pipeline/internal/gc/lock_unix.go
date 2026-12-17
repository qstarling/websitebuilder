//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package gc

import (
	"os"
	"path/filepath"
	"syscall"
)

// lockStore waits for, then holds, the store's garbage collector lock: the
// server takes it for each mark, and `pb-assets gc restore` and `gc
// reset-instance` for their change, so neither runs halfway through the
// other, even from another process. Call the returned function to unlock.
func lockStore(root string) (func(), error) {
	f, err := os.OpenFile(filepath.Join(root, lockFile), os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return func() { f.Close() }, nil
}
