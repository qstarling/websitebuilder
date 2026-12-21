package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/gc"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/server"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

// pngOf is a small PNG, different for each n.
func pngOf(t testing.TB, n int) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	img.SetNRGBA(n%16, n/16%16, color.NRGBA{uint8(n), uint8(n >> 8), 7, 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// smallOptions process an image into one PNG, quickly.
func smallOptions() pipeline.Options {
	opts := pipeline.DefaultOptions()
	opts.Widths, opts.Modern = []int{16}, nil
	return opts
}

func ingest(t *testing.T, st *store.Store, n int) pipeline.Asset {
	t.Helper()
	asset, _, err := server.Ingest(st, pngOf(t, n), fmt.Sprintf("p%d.png", n), smallOptions())
	if err != nil {
		t.Fatal(err)
	}
	return asset
}

func runIn(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), args, &stdout, &stderr, noEnv)
	return code, stdout.String(), stderr.String()
}

// Backups taken while uploads are stored and recorded are each sound, and the last has everything.
func TestBackupWhileUploading(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, err := store.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	ledger, err := server.OpenLedger(filepath.Join(root, "ledger.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	opts := smallOptions()
	const uploads = 40
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := range uploads {
			data := pngOf(t, i)
			done, err := ledger.Reserve("user", pipeline.SourceHash(data), int64(len(data)), 1<<30)
			if err == nil {
				_, _, err = server.Ingest(st, data, fmt.Sprintf("p%d.png", i), opts)
				err = errors.Join(err, done(err == nil))
			}
			if err != nil {
				t.Error(err)
				return
			}
		}
	}()
	for i := range 5 {
		out := filepath.Join(dir, fmt.Sprintf("backup-%d", i))
		if code, _, stderr := runIn(t, "backup", "-store", root, "-out", out); code != 0 {
			t.Fatalf("backup %d: %d %s", i, code, stderr)
		}
		// Every upload a backup's ledger counts may lack its record, never the other way round.
		if code, stdout, _ := runIn(t, "check", "-store", out, "-verify"); code != 0 || strings.Contains(stdout, "warning") {
			t.Errorf("backup %d: %d %s", i, code, stdout)
		}
	}
	wg.Wait()
	out := filepath.Join(dir, "final")
	code, stdout, _ := runIn(t, "backup", "-store", root, "-out", out)
	if code != 0 || !strings.Contains(stdout, fmt.Sprintf("backed up %d assets and %d files", uploads, uploads)) {
		t.Errorf("final backup: %d %s", code, stdout)
	}
	if code, stdout, _ := runIn(t, "check", "-store", out); code != 0 || !strings.Contains(stdout, "checked 40 assets and 40 files: 0 problems") ||
		strings.Contains(stdout, "note") {
		t.Errorf("final check: %d %s", code, stdout)
	}
	if code, _, _ := runIn(t, "backup", "-store", root, "-out", out); code != 1 {
		t.Errorf("over a backup: %d", code)
	}
}

func TestBackupSkipsVanishedAndRefusesCorrupt(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, _ := store.Open(root)
	kept := ingest(t, st, 1)
	gone := ingest(t, st, 2)
	_ = os.Remove(filepath.Join(root, "files", gone.File))
	// A torn ledger line is left out.
	_ = os.WriteFile(filepath.Join(root, "ledger.jsonl"), []byte(`{"sub":"u","sha256":"`+strings.Repeat("a", 64)+`","bytes":1}`+"\n{\"sub\""), 0o600)

	out := filepath.Join(dir, "b")
	code, stdout, stderr := runIn(t, "backup", "-store", root, "-out", out)
	if code != 0 || !strings.Contains(stderr, "skipped asset "+gone.ID) || !strings.Contains(stdout, "backed up 1 assets and 1 files") {
		t.Fatalf("backup: %d %s %s", code, stdout, stderr)
	}
	if _, err := os.Stat(filepath.Join(out, "assets", kept.ID+".json")); err != nil {
		t.Error(err)
	}
	if ledger, _ := os.ReadFile(filepath.Join(out, "ledger.jsonl")); !bytes.HasSuffix(ledger, []byte("}\n")) {
		t.Errorf("ledger %q", ledger)
	}

	_ = os.WriteFile(filepath.Join(root, "assets", "img-0000000000000009.json"), []byte("{"), 0o644)
	if code, _, stderr := runIn(t, "backup", "-store", root, "-out", filepath.Join(dir, "c")); code != 1 || !strings.Contains(stderr, "corrupt") {
		t.Errorf("a corrupt record: %d %s", code, stderr)
	}
	_ = os.WriteFile(filepath.Join(root, "assets", "img-0000000000000009.json"), []byte(`{"id":"img-0000000000000009","variants":[{"file":"../x"}]}`), 0o644)
	if code, _, stderr := runIn(t, "backup", "-store", root, "-out", filepath.Join(dir, "d")); code != 1 || !strings.Contains(stderr, "not a file") {
		t.Errorf("a record naming a path: %d %s", code, stderr)
	}
	if code, _, stderr := runIn(t, "backup", "-store", filepath.Join(dir, "none"), "-out", filepath.Join(dir, "e")); code != 1 || !strings.Contains(stderr, "no asset store") {
		t.Errorf("no store: %d %s", code, stderr)
	}
}

func TestCheckCommand(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, _ := store.Open(root)
	data := pngOf(t, 3)
	asset := ingest(t, st, 3)
	line := func(hash string) string { return `{"sub":"u","sha256":"` + hash + `","bytes":1}` + "\n" }
	ledger := filepath.Join(root, "ledger.jsonl")

	_ = os.WriteFile(ledger, []byte(line(pipeline.SourceHash(data))), 0o600)
	if code, stdout, _ := runIn(t, "check", "-store", root, "-verify"); code != 0 || stdout != "checked 1 assets and 1 files: 0 problems\n" {
		t.Errorf("sound: %d %q", code, stdout)
	}
	torn := line(pipeline.SourceHash(data)) + line(strings.Repeat("b", 64)) + `{"sub`
	_ = os.WriteFile(ledger, []byte(torn), 0o600)
	code, stdout, _ := runIn(t, "check", "-store", root)
	if code != 0 || !strings.Contains(stdout, "warning: ledger.jsonl: the last line is incomplete") ||
		!strings.Contains(stdout, "note: 1 of the ledger's 2 uploads have no asset record") {
		t.Errorf("torn ledger: %d %s", code, stdout)
	}
	// check reports the torn line, and leaves cutting it off to the server.
	if after, _ := os.ReadFile(ledger); string(after) != torn {
		t.Errorf("check changed the ledger to %q", after)
	}
	// A freed line takes its upload out, replayed in order.
	freed := line(pipeline.SourceHash(data)) + line(strings.Repeat("b", 64)) + strings.Replace(line(strings.Repeat("b", 64)), "}", `,"freed":true}`, 1)
	_ = os.WriteFile(ledger, []byte(freed), 0o600)
	if code, stdout, _ := runIn(t, "check", "-store", root); code != 0 || strings.Contains(stdout, "no asset record") {
		t.Errorf("freed: %d %s", code, stdout)
	}
	_ = os.WriteFile(ledger, []byte("nonsense\n"+line(pipeline.SourceHash(data))), 0o600)
	if code, stdout, _ := runIn(t, "check", "-store", root); code != 1 || !strings.Contains(stdout, "problem: ledger.jsonl: line 1") {
		t.Errorf("bad ledger: %d %s", code, stdout)
	}
	_ = os.Remove(ledger)
	_ = os.Remove(filepath.Join(root, "files", asset.File))
	if code, stdout, _ := runIn(t, "check", "-store", root); code != 1 || !strings.Contains(stdout, "problem: asset "+asset.ID) {
		t.Errorf("missing file: %d %s", code, stdout)
	}
	if code, _, _ := runIn(t, "check", "-store", filepath.Join(dir, "none")); code != 1 {
		t.Errorf("no store: %d", code)
	}
}

func TestVersionAndHealth(t *testing.T) {
	if code, stdout, _ := runIn(t, "version"); code != 0 || !strings.HasPrefix(stdout, "pb-assets dev") {
		t.Errorf("version: %d %q", code, stdout)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	addr := srv.Listener.Addr().String()
	if code, _, stderr := runIn(t, "health", "-addr", addr); code != 0 {
		t.Errorf("health: %d %s", code, stderr)
	}
	srv.Close()
	if code, _, stderr := runIn(t, "health", "-addr", addr); code != 1 || stderr == "" {
		t.Errorf("health of nothing: %d %s", code, stderr)
	}
}

func TestGCCommandsAndBackup(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, _ := store.Open(root)
	asset := ingest(t, st, 4)
	if code, stdout, _ := runIn(t, "gc", "status", "-store", root); code != 0 || stdout != "no mark yet\n0 candidates\n" {
		t.Fatalf("status: %d %q", code, stdout)
	}
	// Quarantine it as the collector does.
	day := filepath.Join(root, "gc", "quarantine", "2026-03-01")
	for _, sub := range []string{"assets", "files"} {
		_ = os.MkdirAll(filepath.Join(day, sub), 0o755)
	}
	_ = os.Rename(filepath.Join(root, "assets", asset.ID+".json"), filepath.Join(day, "assets", asset.ID+".json"))
	_ = os.Rename(filepath.Join(root, "files", asset.File), filepath.Join(day, "files", asset.File))
	_ = os.WriteFile(filepath.Join(root, "gc", "state.json"), []byte(`{"instance":"inst_a","lastMarkAt":"2026-03-01T12:00:00Z","candidates":{"img-0000000000000001":"2026-02-01T12:00:00Z"}}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "gc", "events.jsonl"), []byte("{\"event\":\"quarantine\"}\n{\"ev"), 0o644)
	_ = store.RaiseFormat(root, store.FormatCollected)

	out := filepath.Join(dir, "b")
	if code, _, stderr := runIn(t, "backup", "-store", root, "-out", out); code != 0 {
		t.Fatalf("backup: %s", stderr)
	}
	if events, _ := os.ReadFile(filepath.Join(out, "gc", "events.jsonl")); string(events) != "{\"event\":\"quarantine\"}\n" {
		t.Errorf("events %q", events)
	}
	if n, err := store.ReadFormat(out); n != store.FormatCollected || err != nil {
		t.Errorf("the backup's format: %d %v", n, err)
	}
	code, stdout, _ := runIn(t, "gc", "status", "-store", out)
	if code != 0 || !strings.Contains(stdout, "pb-api instance inst_a") || !strings.Contains(stdout, "1 candidates") || !strings.Contains(stdout, "quarantined 2026-03-01: "+asset.ID) {
		t.Fatalf("status of the backup: %d %s", code, stdout)
	}
	if code, stdout, stderr := runIn(t, "gc", "restore", "-store", out, asset.ID); code != 0 || stdout != "restored "+asset.ID+"\n" {
		t.Fatalf("restore: %d %s %s", code, stdout, stderr)
	}
	if code, stdout, _ := runIn(t, "check", "-store", out, "-verify"); code != 0 || !strings.Contains(stdout, "checked 1 assets") {
		t.Errorf("check after restoring: %d %s", code, stdout)
	}
	if code, _, stderr := runIn(t, "gc", "restore", "-store", out, asset.ID); code != 1 || !strings.Contains(stderr, "not in quarantine") {
		t.Errorf("restoring twice: %d %s", code, stderr)
	}
	if code, _, stderr := runIn(t, "gc", "reset-instance", "-store", out); code != 0 {
		t.Errorf("reset-instance: %d %s", code, stderr)
	}
	if code, stdout, _ := runIn(t, "gc", "status", "-store", out); code != 0 || stdout != "no mark yet\n0 candidates\n" {
		t.Errorf("status after reset-instance: %d %q", code, stdout)
	}
	// A store a newer release wrote: every command refuses it.
	_ = os.WriteFile(filepath.Join(out, store.FormatFile), []byte("99\n"), 0o644)
	for _, args := range [][]string{{"gc", "status", "-store", out}, {"gc", "restore", "-store", out, asset.ID},
		{"backup", "-store", out, "-out", filepath.Join(dir, "c")}, {"serve", "-store", out, "-addr", "127.0.0.1:0"}} {
		if code, _, stderr := runIn(t, args...); code != 1 || !strings.Contains(stderr, "format 99") {
			t.Errorf("%v: %d %s", args, code, stderr)
		}
	}
	if code, stdout, _ := runIn(t, "check", "-store", out); code != 1 || !strings.Contains(stdout, "format 99") {
		t.Errorf("check: %d %s", code, stdout)
	}
}

// A quarantined record whose file stayed in the store, because another record
// named it then: the backup has the file, so the asset can be put back, even
// to a destination whose name is not a valid pattern.
func TestBackupHasTheStoreFilesOfQuarantinedRecords(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, _ := store.Open(root)
	asset := ingest(t, st, 3)
	day := filepath.Join(root, "gc", "quarantine", "2026-03-01", "assets")
	if err := errors.Join(os.MkdirAll(day, 0o755), os.Rename(filepath.Join(root, "assets", asset.ID+".json"), filepath.Join(day, asset.ID+".json"))); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "b[")
	if code, stdout, stderr := runIn(t, "backup", "-store", root, "-out", out); code != 0 || !strings.Contains(stdout, "0 assets and 1 files") {
		t.Fatalf("backup: %d %s %s", code, stdout, stderr)
	}
	if code, _, stderr := runIn(t, "gc", "restore", "-store", out, asset.ID); code != 0 {
		t.Fatalf("restore: %s", stderr)
	}
}

// A mark that puts an asset back from the quarantine while a backup runs: the
// backup waits for it, and has the asset in the store or the quarantine.
func TestBackupWaitsForAMark(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, _ := store.Open(root)
	ingest(t, st, 1)
	asset := ingest(t, st, 2)
	day := filepath.Join(root, "gc", "quarantine", "2026-03-01")
	for _, sub := range []string{"assets", "files"} {
		_ = os.MkdirAll(filepath.Join(day, sub), 0o755)
	}
	moves := [][2]string{
		{filepath.Join(root, "assets", asset.ID+".json"), filepath.Join(day, "assets", asset.ID+".json")},
		{filepath.Join(root, "files", asset.File), filepath.Join(day, "files", asset.File)},
	}
	for _, m := range moves {
		if err := os.Rename(m[0], m[1]); err != nil {
			t.Fatal(err)
		}
	}
	unlock, err := gc.LockStore(root)
	if err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "b")
	done := make(chan int)
	go func() {
		code, _, _ := runIn(t, "backup", "-store", root, "-out", out)
		done <- code
	}()
	select {
	case <-done:
		t.Fatal("the backup copied the quarantine during a mark")
	case <-time.After(100 * time.Millisecond):
	}
	// The mark puts it back, after the backup listed the store's records.
	for _, m := range moves {
		if err := os.Rename(m[1], m[0]); err != nil {
			t.Fatal(err)
		}
	}
	unlock()
	if code := <-done; code != 0 {
		t.Fatalf("backup: %d", code)
	}
	if _, err := os.Stat(filepath.Join(out, "assets", asset.ID+".json")); err != nil {
		t.Fatalf("the backup lacks the asset: %v", err)
	}
	if code, stdout, _ := runIn(t, "check", "-store", out, "-verify"); code != 0 || !strings.Contains(stdout, "checked 2 assets") {
		t.Errorf("check: %d %s", code, stdout)
	}
}

// A store with only M3's ledger.json: backup converts it, as the server would, and check reads it; neither changes it.
func TestBackupAndCheckLegacyLedger(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "store")
	st, _ := store.Open(root)
	data := pngOf(t, 4)
	ingest(t, st, 4)
	legacyPath := filepath.Join(root, "ledger.json")
	legacy := `{"users":{"u":{"` + pipeline.SourceHash(data) + `":7}}}`
	_ = os.WriteFile(legacyPath, []byte(legacy), 0o600)

	if code, stdout, _ := runIn(t, "check", "-store", root); code != 0 || !strings.Contains(stdout, "note: ledger.json is the ledger of an older release") {
		t.Errorf("legacy ledger: %d %s", code, stdout)
	}
	out := filepath.Join(dir, "b")
	if code, stdout, stderr := runIn(t, "backup", "-store", root, "-out", out+"/"); code != 0 {
		t.Fatalf("backup: %d %s %s", code, stdout, stderr)
	}
	want := `{"sub":"u","sha256":"` + pipeline.SourceHash(data) + `","bytes":7}` + "\n"
	if got, _ := os.ReadFile(filepath.Join(out, "ledger.jsonl")); string(got) != want {
		t.Errorf("backed up ledger %q, want %q", got, want)
	}
	if code, stdout, _ := runIn(t, "check", "-store", out, "-verify"); code != 0 || stdout != "checked 1 assets and 1 files: 0 problems\n" {
		t.Errorf("the backup: %d %q", code, stdout)
	}
	if after, err := os.ReadFile(legacyPath); err != nil || string(after) != legacy {
		t.Errorf("the source's ledger.json is now %q, %v", after, err)
	}
	if _, err := os.Stat(filepath.Join(root, "ledger.jsonl")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the source has a ledger.jsonl: %v", err)
	}

	_ = os.WriteFile(legacyPath, []byte("{"), 0o600)
	if code, stdout, _ := runIn(t, "check", "-store", root); code != 1 || !strings.Contains(stdout, "problem: ledger.json: ") {
		t.Errorf("malformed legacy ledger: %d %s", code, stdout)
	}
	if code, _, stderr := runIn(t, "backup", "-store", root, "-out", filepath.Join(dir, "c")); code != 1 || !strings.Contains(stderr, "ledger.json is not valid JSON") {
		t.Errorf("backup of a malformed legacy ledger: %d %s", code, stderr)
	}
	// A backup that did not finish leaves its folder empty, which check refuses, and the copy beside it.
	if code, _, _ := runIn(t, "check", "-store", filepath.Join(dir, "c")); code != 1 {
		t.Errorf("check of an unfinished backup: %d", code)
	}
	if _, err := os.Stat(filepath.Join(dir, "c.partial", "assets")); err != nil {
		t.Error(err)
	}
}
