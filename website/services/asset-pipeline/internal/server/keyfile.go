package server

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"sync/atomic"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/uploadtoken"
)

// KeyPollInterval is how often Watch checks the deploy key file.
const KeyPollInterval = 30 * time.Second

// KeyFile is pb-api's deploy key file, read again when it changes, so a key
// rotation needs no restart. A file that cannot be read or parsed keeps the
// keys read last. A change is a new modification time or size, which a
// Kubernetes ConfigMap's symlink swap also makes.
type KeyFile struct {
	path     string
	log      *slog.Logger
	keys     atomic.Pointer[uploadtoken.Keys]
	failures atomic.Int64
	// version is the modification time and size the keys were read at; only
	// OpenKeyFile and Watch's goroutine touch it.
	version string
}

// OpenKeyFile reads the key file, which must be valid.
func OpenKeyFile(path string, log *slog.Logger) (*KeyFile, error) {
	k := &KeyFile{path: path, log: log}
	if err := k.reload(); err != nil {
		return nil, err
	}
	return k, nil
}

// Current is the keys read last.
func (k *KeyFile) Current() uploadtoken.Keys { return *k.keys.Load() }

// Failures counts the reloads that failed.
func (k *KeyFile) Failures() int64 { return k.failures.Load() }

// Watch checks the file every interval until ctx ends.
func (k *KeyFile) Watch(ctx context.Context, interval time.Duration) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			k.check()
		}
	}
}

// check reads the file again when it changed. A failed read keeps its
// version unset, so the next check tries again.
func (k *KeyFile) check() {
	info, err := os.Stat(k.path)
	if err == nil && fileVersion(info) == k.version {
		return
	}
	if err == nil {
		err = k.reload()
	}
	if err != nil {
		k.failures.Add(1)
		k.log.Warn("reloading the deploy keys failed; the last keys stay in use", "file", k.path, "error", err.Error())
	}
}

func (k *KeyFile) reload() error {
	info, err := os.Stat(k.path)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(k.path)
	if err != nil {
		return err
	}
	keys, err := uploadtoken.ParseKeys(data)
	if err != nil {
		return fmt.Errorf("%s: %w", k.path, err)
	}
	k.keys.Store(&keys)
	k.version = fileVersion(info)
	return nil
}

func fileVersion(info os.FileInfo) string {
	return fmt.Sprintf("%d:%d", info.ModTime().UnixNano(), info.Size())
}
