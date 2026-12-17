package server

import (
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
)

// legacyLedger is M3's ledger, <store>/ledger.json, rewritten whole at every upload.
type legacyLedger struct {
	Users map[string]map[string]int64 `json:"users"`
}

// migrateLedger converts M3's ledger.json, beside path, into path when path
// does not exist yet: the lines are written to a temporary file, synced and
// renamed into place, and only then is ledger.json renamed
// ledger.json.migrated. Stopped between the two renames, the next start
// finds path and leaves ledger.json alone.
func migrateLedger(path string) error {
	if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	legacy := filepath.Join(filepath.Dir(path), "ledger.json")
	data, err := os.ReadFile(legacy)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	lines, err := LegacyLedgerLines(data)
	if err != nil {
		return errors.New("the upload ledger " + legacy + " is not valid JSON")
	}
	if err := writeSynced(path, lines); err != nil {
		return err
	}
	return os.Rename(legacy, legacy+".migrated")
}

// LegacyLedgerLines converts M3's ledger.json into ledger.jsonl's lines, as
// the server does when it starts on such a store; backup and check use it
// without changing the store.
func LegacyLedgerLines(data []byte) ([]byte, error) {
	var old legacyLedger
	if err := json.Unmarshal(data, &old); err != nil {
		return nil, err
	}
	return legacyLines(old), nil
}

// legacyLines are a legacy ledger's entries as ledger.jsonl lines, in order.
func legacyLines(old legacyLedger) []byte {
	var out []byte
	for _, sub := range slices.Sorted(maps.Keys(old.Users)) {
		for _, hash := range slices.Sorted(maps.Keys(old.Users[sub])) {
			line, _ := json.Marshal(LedgerEntry{Sub: sub, SHA256: hash, Bytes: old.Users[sub][hash]})
			out = append(append(out, line...), '\n')
		}
	}
	return out
}

// writeSynced writes data to path through a synced temporary file.
func writeSynced(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".ledger-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // fails harmlessly once renamed
	_, err = tmp.Write(data)
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
