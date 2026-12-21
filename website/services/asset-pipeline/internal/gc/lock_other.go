//go:build !(linux || darwin || freebsd || netbsd || openbsd || dragonfly)

package gc

// LockStore does not lock across processes on this system: stop the server
// before `pb-assets gc restore`, `gc reset-instance` or `backup`.
func LockStore(string) (func(), error) { return func() {}, nil }
