package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// hashOf is an upload hash for a name.
func hashOf(name string) string {
	sum := sha256.Sum256([]byte(name))
	return hex.EncodeToString(sum[:])
}

func openTestLedger(t testing.TB, path string) *Ledger {
	t.Helper()
	l, err := OpenLedger(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.file.Close() })
	return l
}

func storeFile(t testing.TB, l *Ledger, sub, name string, size int64) {
	t.Helper()
	record, err := l.Reserve(sub, hashOf(name), size, 1<<40)
	if err != nil {
		t.Fatal(err)
	}
	if err := record(true); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestLedgerAppendsOneLinePerFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ledger.jsonl")
	l := openTestLedger(t, path)
	var before []byte
	for i, name := range []string{"a", "b", "a", "c"} {
		storeFile(t, l, "usr_alice", name, 10)
		data := readFile(t, path)
		if !bytes.HasPrefix(data, before) {
			t.Fatalf("upload %d rewrote earlier lines", i)
		}
		before = data
	}
	if lines := strings.Count(string(before), "\n"); lines != 3 {
		t.Fatalf("%d lines:\n%s", lines, before)
	}
	if want := fmt.Sprintf(`{"sub":"usr_alice","sha256":"%s","bytes":10}`+"\n", hashOf("a")); !strings.HasPrefix(string(before), want) {
		t.Errorf("first line %q", strings.SplitAfter(string(before), "\n")[0])
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", info.Mode())
	}
	again := openTestLedger(t, path)
	if again.Used("usr_alice") != 30 {
		t.Errorf("reopened: %d", again.Used("usr_alice"))
	}
}

func TestLedgerRecovery(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ledger.jsonl")
	line := func(name string, size int) string {
		return fmt.Sprintf(`{"sub":"usr_a","sha256":"%s","bytes":%d}`+"\n", hashOf(name), size)
	}
	good := line("a", 5) + line("b", 7) + line("a", 9) // a listed again: the first counts
	for name, torn := range map[string]string{"no newline": `{"sub":"usr_a","sha2`, "unparseable": "garbage\n"} {
		if err := os.WriteFile(path, []byte(good+torn), 0o600); err != nil {
			t.Fatal(err)
		}
		l := openTestLedger(t, path)
		if l.Used("usr_a") != 12 || string(readFile(t, path)) != good {
			t.Errorf("%s: used %d, file %q", name, l.Used("usr_a"), readFile(t, path))
		}
	}
	for _, bad := range []string{"garbage\n", `{"sub":"","sha256":"` + hashOf("c") + `","bytes":1}` + "\n",
		`{"sub":"usr_a","sha256":"ABC","bytes":1}` + "\n", "\n"} {
		if err := os.WriteFile(path, []byte(line("a", 5)+bad+line("b", 7)), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenLedger(path); err == nil || !strings.Contains(err.Error(), "line 2") {
			t.Errorf("%q in the middle: %v", bad, err)
		}
	}
}

// A failed append leaves no partial line for the next to be appended to.
func TestLedgerCutsOffAFailedAppend(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ledger.jsonl")
	l := openTestLedger(t, path)
	storeFile(t, l, "usr_a", "a", 5)
	// What a short write leaves: part of a line, and the append failed.
	if _, err := l.file.Write([]byte(`{"sub":"usr_a","sha2`)); err != nil {
		t.Fatal(err)
	}
	l.torn = true
	storeFile(t, l, "usr_a", "b", 7)
	storeFile(t, l, "usr_a", "c", 9)
	again := openTestLedger(t, path)
	if got := again.Used("usr_a"); got != 21 {
		t.Fatalf("reopened, usr_a has %d bytes used, want 21", got)
	}
	if n := bytes.Count(readFile(t, path), []byte("\n")); n != 3 {
		t.Fatalf("%d lines", n)
	}
}

func TestLedgerMigratesM3sFile(t *testing.T) {
	dir := t.TempDir()
	legacy := filepath.Join(dir, "ledger.json")
	old := fmt.Sprintf(`{"users":{"usr_b":{"%s":3},"usr_a":{"%s":5,"%s":7}}}`, hashOf("x"), hashOf("y"), hashOf("z"))
	if err := os.WriteFile(legacy, []byte(old), 0o644); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "ledger.jsonl")
	l := openTestLedger(t, path)
	if l.Used("usr_a") != 12 || l.Used("usr_b") != 3 {
		t.Fatalf("used %d %d", l.Used("usr_a"), l.Used("usr_b"))
	}
	if _, err := os.Stat(legacy); err == nil || string(readFile(t, legacy+".migrated")) != old {
		t.Error("ledger.json was not set aside")
	}
	if lines := strings.Count(string(readFile(t, path)), "\n"); lines != 3 {
		t.Errorf("%d lines", lines)
	}
	// Once converted, a ledger.json that turns up again is left alone.
	if err := os.WriteFile(legacy, []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if again := openTestLedger(t, path); again.Used("usr_a") != 12 {
		t.Error("reopened")
	}
}

// TestLedgerDuplicateUploads runs two uploads of one file, A and B, through
// every order of reserving and ending: whichever stores it records it once,
// and the bytes stay reserved until both end.
func TestLedgerDuplicateUploads(t *testing.T) {
	const size, quota = 10, 15
	type end struct {
		who    string
		stored bool
	}
	for _, order := range [][]end{
		{{"A", false}, {"B", true}}, {{"A", true}, {"B", false}}, {{"A", true}, {"B", true}},
		{{"B", true}, {"A", false}}, {{"B", false}, {"A", true}}, {{"A", false}, {"B", false}},
	} {
		t.Run(fmt.Sprint(order), func(t *testing.T) {
			l := openTestLedger(t, filepath.Join(t.TempDir(), "ledger.jsonl"))
			records := map[string]func(bool) error{}
			for _, who := range []string{"A", "B"} {
				record, err := l.Reserve("u", hashOf("f"), size, quota)
				if err != nil {
					t.Fatal(err)
				}
				records[who] = record
			}
			// While either holds the reservation, another file cannot take its bytes.
			if _, err := l.Reserve("u", hashOf("g"), size, quota); err != ErrQuota {
				t.Fatalf("the reserved bytes were taken: %v", err)
			}
			stored := false
			for _, e := range order {
				if err := records[e.who](e.stored); err != nil {
					t.Fatal(err)
				}
				// Calling again changes nothing.
				if err := records[e.who](!e.stored); err != nil {
					t.Fatal(err)
				}
				stored = stored || e.stored
			}
			want := int64(0)
			if stored {
				want = size
			}
			if l.Used("u") != want || len(l.pending) != 0 || l.pendingBytes["u"] != 0 {
				t.Fatalf("used %d, pending %v %v", l.Used("u"), l.pending, l.pendingBytes)
			}
			if lines := strings.Count(string(readFile(t, l.path)), "\n"); int64(lines*size) != want {
				t.Fatalf("%d lines", lines)
			}
		})
	}
}

// BenchmarkReserve stores one new file per iteration into ledgers of 1,000
// and 100,000 entries: the cost per upload does not grow with the ledger.
func BenchmarkReserve(b *testing.B) {
	for _, entries := range []int{1_000, 100_000} {
		b.Run(fmt.Sprintf("entries=%d", entries), func(b *testing.B) {
			path := filepath.Join(b.TempDir(), "ledger.jsonl")
			var lines bytes.Buffer
			for i := range entries {
				fmt.Fprintf(&lines, `{"sub":"usr_a","sha256":"%s","bytes":1}`+"\n", hashOf(fmt.Sprint(i)))
			}
			if err := os.WriteFile(path, lines.Bytes(), 0o600); err != nil {
				b.Fatal(err)
			}
			l := openTestLedger(b, path)
			b.ResetTimer()
			for i := range b.N {
				storeFile(b, l, "usr_a", fmt.Sprint("new", i), 1)
			}
		})
	}
}

// ParseLedger reads a ledger without cutting off a torn last line, for pb-assets check.
func TestParseLedger(t *testing.T) {
	a := fmt.Sprintf(`{"sub":"u1","sha256":"%s","bytes":10}`+"\n", hashOf("a"))
	b := fmt.Sprintf(`{"sub":"u2","sha256":"%s","bytes":20}`+"\n", hashOf("b"))
	for _, tc := range []struct {
		data          string
		entries, torn int
		err           string
	}{
		{data: ""},
		{data: a + b, entries: 2},
		{data: a + b[:10], entries: 1, torn: 10},
		{data: a + b[:len(b)-1], entries: 1, torn: len(b) - 1},
		{data: a + "{}\n", entries: 1, torn: 3},
		{data: a + "{}\n" + b, err: "line 2 is not a ledger entry"},
		{data: `{"sub":"u","sha256":"x","bytes":1}` + "\n" + a, err: "line 1"},
	} {
		entries, whole, err := ParseLedger([]byte(tc.data))
		if tc.err != "" {
			if err == nil || !strings.Contains(err.Error(), tc.err) {
				t.Errorf("%q: %v, want %s", tc.data, err, tc.err)
			}
			continue
		}
		if err != nil || len(entries) != tc.entries || whole != len(tc.data)-tc.torn {
			t.Errorf("%q: %d entries, whole %d, %v", tc.data, len(entries), whole, err)
		}
	}
	entries, _, _ := ParseLedger([]byte(a))
	if entries[0] != (LedgerEntry{Sub: "u1", SHA256: hashOf("a"), Bytes: 10}) {
		t.Errorf("entry %+v", entries[0])
	}
}

func TestLedgerFreedLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ledger.jsonl")
	l := openTestLedger(t, path)
	storeFile(t, l, "usr_alice", "a", 10)
	storeFile(t, l, "usr_bob", "a", 10)
	storeFile(t, l, "usr_alice", "b", 5)
	record, err := l.Reserve("usr_bob", hashOf("c"), 1, 1<<40)
	if err != nil {
		t.Fatal(err)
	}
	owned, pending := l.Owners()
	if len(owned) != 2 || !owned[hashOf("a")] || !pending[hashOf("c")] {
		t.Fatalf("owners %v, pending %v", owned, pending)
	}
	if holders := l.Holders(hashOf("a")); !slices.Equal(slices.Sorted(slices.Values(holders)), []string{"usr_alice", "usr_bob"}) || l.Holders(hashOf("c")) != nil {
		t.Fatalf("holders %v", holders)
	}
	record(false)
	if freed, err := l.Free(hashOf("a"), func() bool { return false }); err != nil || !freed {
		t.Fatal(freed, err)
	}
	if holders := l.Holders(hashOf("a")); holders != nil {
		t.Fatalf("holders after freeing %v", holders)
	}
	if l.Used("usr_alice") != 5 || l.Used("usr_bob") != 0 {
		t.Fatalf("after freeing: %d %d", l.Used("usr_alice"), l.Used("usr_bob"))
	}
	// Uploaded again, it costs again; replayed in order, the counts are the same.
	storeFile(t, l, "usr_bob", "a", 10)
	l.file.Close()
	l = openTestLedger(t, path)
	if l.Used("usr_alice") != 5 || l.Used("usr_bob") != 10 {
		t.Fatalf("replayed: %d %d", l.Used("usr_alice"), l.Used("usr_bob"))
	}
	if lines := strings.Count(string(readFile(t, path)), `"freed":true`); lines != 2 {
		t.Fatalf("%d freed lines", lines)
	}
	// A freed line for a file not held, or one repeated, changes nothing.
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	fmt.Fprintf(f, "{\"sub\":\"usr_alice\",\"sha256\":%q,\"bytes\":10,\"freed\":true}\n", hashOf("z"))
	f.Close()
	l.file.Close()
	if l = openTestLedger(t, path); l.Used("usr_alice") != 5 {
		t.Fatalf("an unheld freed line counted: %d", l.Used("usr_alice"))
	}
}

func TestLedgerFreeLeavesUploadsAndStoredAssets(t *testing.T) {
	l := openTestLedger(t, filepath.Join(t.TempDir(), "ledger.jsonl"))
	storeFile(t, l, "usr_alice", "a", 10)
	gone := func() bool { return false }
	// Alice uploads it again: her charge is held, so it is not freed under the upload.
	record, err := l.Reserve("usr_alice", hashOf("a"), 10, 10)
	if err != nil {
		t.Fatal(err)
	}
	if _, pending := l.Owners(); !pending[hashOf("a")] {
		t.Fatal("the upload is not pending")
	}
	if freed, err := l.Free(hashOf("a"), gone); freed || err != nil {
		t.Fatalf("freed during an upload: %v", err)
	}
	if err := record(true); err != nil || l.Used("usr_alice") != 10 {
		t.Fatalf("stored: %d %v", l.Used("usr_alice"), err)
	}
	// Bob uploads it: the same.
	record, err = l.Reserve("usr_bob", hashOf("a"), 10, 1<<40)
	if err != nil {
		t.Fatal(err)
	}
	if freed, _ := l.Free(hashOf("a"), gone); freed {
		t.Fatal("freed during another user's upload")
	}
	record(false)
	// The asset is in the store: its charge stays.
	if freed, _ := l.Free(hashOf("a"), func() bool { return true }); freed || l.Used("usr_alice") != 10 {
		t.Fatal("freed a stored asset's charge")
	}
	if freed, _ := l.Free(hashOf("a"), gone); !freed || l.Used("usr_alice") != 0 {
		t.Fatal("not freed")
	}
	// Uploaded once more, it costs again.
	storeFile(t, l, "usr_alice", "a", 10)
	if l.Used("usr_alice") != 10 {
		t.Fatalf("used %d", l.Used("usr_alice"))
	}
}
