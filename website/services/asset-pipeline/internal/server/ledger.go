package server

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// ErrQuota is returned when an upload would take a user past their quota.
var ErrQuota = errors.New("over the storage quota")

// Ledger counts, per user (an upload token's sub), the bytes of the distinct
// files they uploaded, keyed by the SHA-256 of the upload, so the same file
// counts once however often it is sent. It is kept in <store>/ledger.json,
// written to a temporary file and renamed. One mutex covers checking,
// reserving and recording, so parallel uploads cannot together pass a quota
// each would pass alone: a reservation counts until it is recorded or released.
type Ledger struct {
	path string

	mu   sync.Mutex
	used map[string]map[string]int64 // sub -> upload hash -> bytes
	// pending are reservations of uploads still being processed.
	pending map[string]map[string]int64
}

type ledgerFile struct {
	Users map[string]map[string]int64 `json:"users"`
}

// OpenLedger reads the ledger at path, or starts an empty one.
func OpenLedger(path string) (*Ledger, error) {
	l := &Ledger{path: path, used: map[string]map[string]int64{}, pending: map[string]map[string]int64{}}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return l, nil
	}
	if err != nil {
		return nil, err
	}
	var f ledgerFile
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, errors.New("the upload ledger " + path + " is not valid JSON")
	}
	for sub, files := range f.Users {
		l.used[sub] = files
	}
	return l, nil
}

func total(files map[string]int64) int64 {
	var n int64
	for _, size := range files {
		n += size
	}
	return n
}

// Reserve holds size bytes of sub's quota for the upload with hash. An upload
// sub already has, or is already uploading, costs nothing. It returns
// ErrQuota when the reservation would pass quota, and otherwise a function
// to call with whether the upload was stored: true records it, false
// releases the reservation.
func (l *Ledger) Reserve(sub, hash string, size, quota int64) (func(stored bool) error, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.used[sub][hash]; ok {
		return func(bool) error { return nil }, nil
	}
	if _, ok := l.pending[sub][hash]; ok {
		return func(bool) error { return nil }, nil
	}
	if total(l.used[sub])+total(l.pending[sub])+size > quota {
		return nil, ErrQuota
	}
	if l.pending[sub] == nil {
		l.pending[sub] = map[string]int64{}
	}
	l.pending[sub][hash] = size
	return func(stored bool) error {
		l.mu.Lock()
		defer l.mu.Unlock()
		delete(l.pending[sub], hash)
		if len(l.pending[sub]) == 0 {
			delete(l.pending, sub)
		}
		if !stored {
			return nil
		}
		if l.used[sub] == nil {
			l.used[sub] = map[string]int64{}
		}
		l.used[sub][hash] = size
		return l.save()
	}, nil
}

// Used is the bytes recorded for sub.
func (l *Ledger) Used(sub string) int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return total(l.used[sub])
}

// save writes the ledger atomically. The caller holds mu.
func (l *Ledger) save() error {
	data, err := json.Marshal(ledgerFile{Users: l.used})
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(l.path), ".ledger-*")
	if err != nil {
		return err
	}
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	if err := os.Rename(tmp.Name(), l.path); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	return nil
}

// rateLimit allows each key n events per window: a fixed window per key,
// forgotten once it has passed.
type rateLimit struct {
	n      int
	window time.Duration

	mu   sync.Mutex
	keys map[string]*rateWindow
}

type rateWindow struct {
	start time.Time
	count int
}

func newRateLimit(n int, window time.Duration) *rateLimit {
	return &rateLimit{n: n, window: window, keys: map[string]*rateWindow{}}
}

// allow spends one event of key's window, or returns how long until the next window.
func (r *rateLimit) allow(key string, now time.Time) (bool, time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.keys) > 10000 {
		for k, w := range r.keys {
			if now.Sub(w.start) >= r.window {
				delete(r.keys, k)
			}
		}
	}
	w := r.keys[key]
	if w == nil || now.Sub(w.start) >= r.window {
		w = &rateWindow{start: now}
		r.keys[key] = w
	}
	if w.count >= r.n {
		return false, w.start.Add(r.window).Sub(now)
	}
	w.count++
	return true, 0
}
