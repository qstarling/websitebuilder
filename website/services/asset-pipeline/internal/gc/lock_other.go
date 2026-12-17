//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly)

package gc

// lockStore does not lock across processes on this system: stop the server
// before `pb-assets gc restore` or `gc reset-instance`.
func lockStore(string) (func(), error) { return func() {}, nil }
