//go:build windows

package sqlitestore

import (
	"fmt"
	"os"

	"golang.org/x/sys/windows"
)

// lockFile waits for, then holds, a lock on the file at path (made if need
// be): shared, or alone with exclusive. Locks of separate opens conflict in
// one process as across processes. Call the returned function to unlock.
func lockFile(path string, exclusive bool) (func(), error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("the asset references lock: %w", err)
	}
	var how uint32
	if exclusive {
		how = windows.LOCKFILE_EXCLUSIVE_LOCK
	}
	h, all := windows.Handle(f.Fd()), &windows.Overlapped{}
	if err := windows.LockFileEx(h, how, 0, 1, 0, all); err != nil {
		f.Close()
		return nil, fmt.Errorf("the asset references lock: %w", err)
	}
	return func() {
		_ = windows.UnlockFileEx(h, 0, 1, 0, all)
		f.Close()
	}, nil
}
