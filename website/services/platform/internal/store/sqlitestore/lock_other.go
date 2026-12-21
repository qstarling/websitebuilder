//go:build !unix && !windows

package sqlitestore

import "errors"

// lockFile has no lock across processes on this system, so it refuses:
// `pb-api assets gc` could not wait for the server's pushes.
func lockFile(string, bool) (func(), error) {
	return nil, errors.New("the asset references lock: not supported on this system")
}
