package store

// sqlc is a code generator, not a dependency, so it runs at a pinned version
// instead of being required by go.mod. CI runs go generate and fails if the
// committed code differs from what it writes.
//go:generate go run github.com/sqlc-dev/sqlc/cmd/sqlc@v1.31.1 generate
//go:generate go run ./adaptergen
