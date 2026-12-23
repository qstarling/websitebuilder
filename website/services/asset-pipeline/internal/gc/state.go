// Package gc deletes the assets no site uses any more. pb-api sends a mark:
// the live set of every asset id, upload hash and file name its documents and
// pb-host's deploys use. Assets some user's quota holds (owned, by the upload
// ledger) that are not in it become candidates; one still a candidate after
// the grace period is quarantined, and one quarantined for the quarantine
// period is deleted and its quota given back. Assets with no owner (made with
// `pb-assets add`, or uploaded with the legacy token) are never collected.
//
// Layout under <store>/gc:
//
//	state.json                          the pinned pb-api instance, the last mark, each candidate's first sighting,
//	                                    and the deleted assets whose quota is still to give back
//	events.jsonl                        one line per quarantine, delete, restore and reset
//	quarantine/<date>/assets/<id>.json  a quarantined record, no longer served
//	quarantine/<date>/files/<file>      its files that no other record names
package gc

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// Options are the collector's settings: pb-assets serve's -gc-* flags.
type Options struct {
	// Grace is how long an owned asset stays unused before it is quarantined.
	Grace time.Duration
	// MaxGap is the longest time between marks that keeps candidates' first
	// sightings: after a longer gap every one starts again, so missed runs
	// never shorten the grace period.
	MaxGap time.Duration
	// Quarantine is how long a quarantined asset is kept before it is deleted.
	Quarantine time.Duration
	// MaxFraction is the largest share of owned assets one mark may
	// quarantine, unless the mark is forced.
	MaxFraction float64
}

// Day is 24 hours.
const Day = 24 * time.Hour

// DefaultOptions: 30 days of grace, 72 hours between marks, 7 days of
// quarantine, at most a tenth of the assets at once.
func DefaultOptions() Options {
	return Options{Grace: 30 * Day, MaxGap: 72 * time.Hour, Quarantine: 7 * Day, MaxFraction: 0.1}
}

// state is gc/state.json.
type state struct {
	// Instance is the pb-api the store took its first mark from; marks from
	// any other are refused.
	Instance   string    `json:"instance,omitempty"`
	LastMarkAt time.Time `json:"lastMarkAt"`
	// Candidates are the owned assets not live at the last mark, by id, with
	// when that was first seen.
	Candidates map[string]time.Time `json:"candidates"`
	// Unfreed are deleted assets whose quota is still held, because an upload
	// of them was under way: by id, their upload hash (hex).
	Unfreed map[string]string `json:"unfreed,omitempty"`
}

func dir(root string) string { return filepath.Join(root, "gc") }

// lockFile, in the store's folder, is what LockStore locks.
const lockFile = ".gc-lock"

func readState(root string) (state, error) {
	st := state{Candidates: map[string]time.Time{}}
	data, err := os.ReadFile(filepath.Join(dir(root), "state.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return st, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &st)
	}
	if err != nil {
		return st, fmt.Errorf("the garbage collector's state: %w", err)
	}
	if st.Candidates == nil {
		st.Candidates = map[string]time.Time{}
	}
	return st, nil
}

func (st state) write(root string) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir(root), 0o755); err != nil {
		return err
	}
	return store.WriteAtomic(filepath.Join(dir(root), "state.json"), append(data, '\n'))
}

// Event is one line of gc/events.jsonl.
type Event struct {
	At    time.Time `json:"at"`
	Event string    `json:"event"` // quarantine, delete, restore or reset-instance
	ID    string    `json:"id,omitempty"`
	Files []string  `json:"files,omitempty"`
}

// logEvent appends e to gc/events.jsonl, in one write.
func logEvent(root string, e Event) error {
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir(root), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir(root), "events.jsonl"), os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	_, err = f.Write(append(line, '\n'))
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}

// Status is what `pb-assets gc status` prints.
type Status struct {
	Instance   string
	LastMarkAt time.Time
	Candidates int
	// Quarantined are the quarantined asset ids by the day they were quarantined.
	Quarantined map[string][]string
}

// ReadStatus reads the collector's state and quarantine, changing nothing.
func ReadStatus(root string) (Status, error) {
	st, err := readState(root)
	if err != nil {
		return Status{}, err
	}
	days, err := quarantineDays(root)
	s := Status{Instance: st.Instance, LastMarkAt: st.LastMarkAt, Candidates: len(st.Candidates), Quarantined: map[string][]string{}}
	for _, day := range days {
		ids, err := quarantinedIDs(root, day)
		if err != nil {
			return s, err
		}
		if len(ids) > 0 {
			s.Quarantined[day] = ids
		}
	}
	return s, err
}
