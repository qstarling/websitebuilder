//go:build !unix

package sqlitestore

import "sync"

// lockFiles are the locks of lockFile, by path, within this process only:
// elsewhere, `pb-api assets gc` does not wait for the server's pushes.
var lockFiles sync.Map

func lockFile(path string, exclusive bool) (func(), error) {
	v, _ := lockFiles.LoadOrStore(path, &sync.RWMutex{})
	mu := v.(*sync.RWMutex)
	if exclusive {
		mu.Lock()
		return mu.Unlock, nil
	}
	mu.RLock()
	return mu.RUnlock, nil
}
