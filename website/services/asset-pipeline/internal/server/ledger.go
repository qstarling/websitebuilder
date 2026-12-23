package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"sync"
	"time"
)

// ErrQuota is returned when an upload would take a user past their quota.
var ErrQuota = errors.New("over the storage quota")

// Ledger counts, per user (an upload token's sub), the bytes of the distinct
// files they uploaded, keyed by the SHA-256 of the upload, so the same file
// counts once however often it is sent.
//
// It is kept in <store>/ledger.jsonl, one JSON line per file, appended and
// synced as each upload is stored: an upload costs one short write however
// many came before it. When the garbage collector deletes an asset, a line
// with "freed": true gives its bytes back; lines are read in order, so a file
// uploaded, freed and uploaded again counts once. A binary older than freed
// lines reads one as a repeat and ignores it, charging the user still: safe
// after a downgrade. Lines are never removed. Only one process may use a
// store folder.
//
// One mutex covers checking, reserving and recording, so parallel uploads
// cannot together pass a quota each would pass alone: a reservation counts
// until it is recorded or its last holder ends.
type Ledger struct {
	path string
	log  *slog.Logger

	mu   sync.Mutex
	file *os.File
	// size is where the last whole line ends. torn is set when an append
	// failed and what it may have written is not yet cut off at size.
	size int64
	torn bool
	used map[string]map[string]int64 // sub -> upload hash -> bytes
	// usedBytes and pendingBytes are the sums, per sub, of used and of the
	// reservations not recorded yet.
	usedBytes    map[string]int64
	pending      map[string]map[string]*reservation
	pendingBytes map[string]int64
}

// reservation is an upload being processed, joined by uploads of the same
// file that arrive meanwhile.
type reservation struct {
	size    int64
	holders int
	// recorded is set once one holder has stored the file and recorded it.
	recorded bool
}

// LedgerEntry is one line of ledger.jsonl: sub uploaded a file of Bytes whose
// SHA-256 is SHA256, or, when Freed, no longer holds it.
type LedgerEntry struct {
	Sub    string `json:"sub"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
	Freed  bool   `json:"freed,omitempty"`
}

// OpenLedger opens the ledger at path (<store>/ledger.jsonl), creating it,
// or converting M3's ledger.json beside it, when it does not exist.
func OpenLedger(path string) (*Ledger, error) { return openLedger(path, slog.Default()) }

func openLedger(path string, log *slog.Logger) (*Ledger, error) {
	if err := migrateLedger(path); err != nil {
		return nil, err
	}
	l := &Ledger{
		path: path, log: log, used: map[string]map[string]int64{}, usedBytes: map[string]int64{},
		pending: map[string]map[string]*reservation{}, pendingBytes: map[string]int64{},
	}
	if err := l.replay(); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	l.file, l.size = file, info.Size()
	return l, nil
}

// replay reads the ledger's lines. A torn last line, from a write the
// process did not finish, is cut off; a bad line anywhere else is refused.
func (l *Ledger) replay() error {
	data, err := os.ReadFile(l.path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	entries, whole, err := ParseLedger(data)
	if err != nil {
		return fmt.Errorf("the upload ledger %s: %w", l.path, err)
	}
	for _, e := range entries {
		// A file listed again, or freed when it is not held, is ignored.
		if _, have := l.used[e.Sub][e.SHA256]; have == e.Freed {
			l.record(e)
		}
	}
	if whole < len(data) {
		l.log.Warn("the upload ledger's last line is incomplete; cutting it off", "file", l.path, "line", len(entries)+1)
		return os.Truncate(l.path, int64(whole))
	}
	return nil
}

// ParseLedger reads ledger.jsonl's lines, changing nothing, and returns them
// with where the last whole line ends: before a torn last line, from a write
// that did not finish, or len(data). A bad line anywhere else is an error.
func ParseLedger(data []byte) (entries []LedgerEntry, whole int, err error) {
	for start, n := 0, 1; start < len(data); n++ {
		end := bytes.IndexByte(data[start:], '\n')
		var e LedgerEntry
		if end < 0 || !parseEntry(data[start:start+end], &e) {
			if end >= 0 && start+end+1 < len(data) {
				return nil, 0, fmt.Errorf("line %d is not a ledger entry", n)
			}
			return entries, start, nil
		}
		entries = append(entries, e)
		start += end + 1
	}
	return entries, len(data), nil
}

// parseEntry reads one ledger line into e, reporting whether it is one.
func parseEntry(line []byte, e *LedgerEntry) bool {
	return json.Unmarshal(line, e) == nil && e.Sub != "" && e.Bytes >= 0 && isSHA256(e.SHA256)
}

func isSHA256(s string) bool {
	b, err := hex.DecodeString(s)
	return err == nil && len(b) == sha256.Size && hex.EncodeToString(b) == s
}

// record adds an entry to the counts, or takes a freed one out. The caller
// holds mu, or is replaying.
func (l *Ledger) record(e LedgerEntry) {
	if e.Freed {
		l.usedBytes[e.Sub] -= l.used[e.Sub][e.SHA256]
		delete(l.used[e.Sub], e.SHA256)
		return
	}
	if l.used[e.Sub] == nil {
		l.used[e.Sub] = map[string]int64{}
	}
	l.used[e.Sub][e.SHA256] = e.Bytes
	l.usedBytes[e.Sub] += e.Bytes
}

// Owners reports the upload hashes some user's quota holds, and those being
// uploaded now: the assets the garbage collector may consider, and the ones it
// must leave alone meanwhile.
func (l *Ledger) Owners() (owned, pending map[string]bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	owned, pending = map[string]bool{}, map[string]bool{}
	for _, hashes := range l.used {
		for hash := range hashes {
			owned[hash] = true
		}
	}
	for _, hashes := range l.pending {
		for hash := range hashes {
			pending[hash] = true
		}
	}
	return owned, pending
}

// Holders are the users whose quota holds the upload hash.
func (l *Ledger) Holders(hash string) []string {
	l.mu.Lock()
	defer l.mu.Unlock()
	var subs []string
	for sub, hashes := range l.used {
		if _, have := hashes[hash]; have {
			subs = append(subs, sub)
		}
	}
	return subs
}

// Free gives every user who holds the upload hash its bytes back, with a freed
// line each: the garbage collector deleted its asset. It leaves them, and
// reports false, while any upload of the hash is under way or stored reports
// that its asset is in the store again. stored runs while no upload of the
// hash can begin, so an upload either finds the charge gone and pays again,
// or keeps it.
func (l *Ledger) Free(hash string, stored func() bool) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, hashes := range l.pending {
		if hashes[hash] != nil {
			return false, nil
		}
	}
	if stored() {
		return false, nil
	}
	for sub, hashes := range l.used {
		if bytes, have := hashes[hash]; have {
			e := LedgerEntry{Sub: sub, SHA256: hash, Bytes: bytes, Freed: true}
			if err := l.append(e); err != nil {
				return false, err
			}
			l.record(e)
		}
	}
	return true, nil
}

// Reserve holds size bytes of sub's quota for the upload with hash. An upload
// sub already has costs nothing, but is a holder all the same, so the garbage
// collector does not free that charge under it; one sub is already uploading
// joins that reservation, whose bytes are held already. It returns ErrQuota
// when the reservation would pass quota, and otherwise a function to call,
// once, with whether this upload was stored: the first holder to store the
// file records it, and the reservation ends with its last holder.
func (l *Ledger) Reserve(sub, hash string, size, quota int64) (func(stored bool) error, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.pending[sub][hash]
	if r == nil {
		r = &reservation{size: size}
		if _, have := l.used[sub][hash]; have {
			// Already charged: nothing to hold or record.
			r = &reservation{recorded: true}
		} else if l.usedBytes[sub]+l.pendingBytes[sub]+size > quota {
			return nil, ErrQuota
		}
		if l.pending[sub] == nil {
			l.pending[sub] = map[string]*reservation{}
		}
		l.pending[sub][hash] = r
		l.pendingBytes[sub] += r.size
	}
	r.holders++
	done := false
	return func(stored bool) error {
		l.mu.Lock()
		defer l.mu.Unlock()
		if done {
			return nil
		}
		done = true
		return l.release(sub, hash, r, stored)
	}, nil
}

// release ends one holder's part in a reservation. The caller holds mu.
func (l *Ledger) release(sub, hash string, r *reservation, stored bool) error {
	var err error
	if stored && !r.recorded {
		e := LedgerEntry{Sub: sub, SHA256: hash, Bytes: r.size}
		if err = l.append(e); err == nil {
			r.recorded = true
			l.pendingBytes[sub] -= r.size
			l.record(e)
		}
	}
	if r.holders--; r.holders > 0 {
		return err
	}
	delete(l.pending[sub], hash)
	if !r.recorded {
		l.pendingBytes[sub] -= r.size
	}
	if len(l.pending[sub]) == 0 {
		delete(l.pending, sub)
		delete(l.pendingBytes, sub)
	}
	return err
}

// append writes one line in one write, and syncs it. The caller holds mu.
func (l *Ledger) append(e LedgerEntry) error {
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err := l.cutTorn(); err != nil {
		return err
	}
	line = append(line, '\n')
	_, err = l.file.Write(line)
	if err == nil {
		err = l.file.Sync()
	}
	if err != nil {
		// Part of the line may be in the file (a short write, a full disk):
		// cut it off, or the next line would be appended to it.
		l.torn = true
		return errors.Join(err, l.cutTorn())
	}
	l.size += int64(len(line))
	return nil
}

// cutTorn truncates the file back to its last whole line after a failed append.
func (l *Ledger) cutTorn() error {
	if !l.torn {
		return nil
	}
	if err := l.file.Truncate(l.size); err != nil {
		return fmt.Errorf("the upload ledger %s: cut off a failed write: %w", l.path, err)
	}
	l.torn = false
	return nil
}

// Used is the bytes recorded for sub.
func (l *Ledger) Used(sub string) int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.usedBytes[sub]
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
