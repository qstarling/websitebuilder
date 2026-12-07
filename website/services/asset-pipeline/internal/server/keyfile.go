package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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
// keys read last. The file is small, so each check reads it and compares
// its bytes: an edit that keeps the size and modification time (cp -p, a
// Kubernetes ConfigMap's symlink swap) is seen too.
type KeyFile struct {
	path     string
	log      *slog.Logger
	keys     atomic.Pointer[uploadtoken.Keys]
	failures atomic.Int64
	// version is the SHA-256 of the content the keys were read from, and
	// failed what the last failed check saw (content or error), so a file
	// left broken is counted and logged once. Only OpenKeyFile and Watch's
	// goroutine touch them.
	version, failed string
}

// OpenKeyFile reads the key file, which must be valid.
func OpenKeyFile(path string, log *slog.Logger) (*KeyFile, error) {
	k := &KeyFile{path: path, log: log}
	data, err := os.ReadFile(path)
	if err == nil {
		err = k.use(data)
	}
	if err != nil {
		return nil, err
	}
	return k, nil
}

// Current is the keys read last.
func (k *KeyFile) Current() uploadtoken.Keys { return *k.keys.Load() }

// Failures counts the reloads that failed, once per distinct broken content or error.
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

// check reads the file, and uses it when its content changed.
func (k *KeyFile) check() {
	data, err := os.ReadFile(k.path)
	seen := contentVersion(data, err)
	if seen == k.version || seen == k.failed {
		return
	}
	if err == nil {
		err = k.use(data)
	}
	if err != nil {
		k.failed = seen
		k.failures.Add(1)
		k.log.Warn("reloading the deploy keys failed; the last keys stay in use", "file", k.path, "error", err.Error())
		return
	}
	k.failed = ""
}

// use parses the file's content and makes its keys the current ones.
func (k *KeyFile) use(data []byte) error {
	keys, err := uploadtoken.ParseKeys(data)
	if err != nil {
		return fmt.Errorf("%s: %w", k.path, err)
	}
	k.keys.Store(&keys)
	k.version = contentVersion(data, nil)
	return nil
}

// contentVersion names what a read of the file gave: its content's SHA-256, or the error.
func contentVersion(data []byte, err error) string {
	if err != nil {
		return "error: " + err.Error()
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
