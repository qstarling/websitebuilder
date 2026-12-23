//go:build unix

package sqlitestore

import (
	"fmt"
	"os"
	"syscall"
)

// lockFile waits for, then holds, a lock on the file at path (made if need
// be): shared, or alone with exclusive. Locks of separate opens conflict in
// one process as across processes. Call the returned function to unlock.
func lockFile(path string, exclusive bool) (func(), error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("the asset references lock: %w", err)
	}
	how := syscall.LOCK_SH
	if exclusive {
		how = syscall.LOCK_EX
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		f.Close()
		return nil, fmt.Errorf("the asset references lock: %w", err)
	}
	return func() { f.Close() }, nil
}
