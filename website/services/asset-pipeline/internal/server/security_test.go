package server

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/pipeline"
	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/store"
)

func stored(t *testing.T, s *Server, data []byte) bool {
	t.Helper()
	_, err := s.cfg.Store.Get(pipeline.IDFor(data))
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		t.Fatal(err)
	}
	return err == nil
}

// H1: a page on another site can POST a form to the local server (CORS does not
// stop that, it only hides the answer), so the server refuses it.
func TestUploadFromAnotherOriginIsRefused(t *testing.T) {
	s := newServer(t, nil)
	data := testJPEG(t, 40, 40)
	req := multipartUpload(t, "file", "x.jpg", data)
	req.Header.Set("Origin", "https://evil.example")
	rec := do(s, req)
	if rec.Code != http.StatusForbidden || errorCode(t, rec) != "forbidden-origin" {
		t.Fatalf("other origin: %d %s", rec.Code, rec.Body)
	}
	if stored(t, s, data) {
		t.Fatal("an upload from another origin was processed")
	}
	// Sandboxed frames and file:// pages send "null".
	req = multipartUpload(t, "file", "x.jpg", data)
	req.Header.Set("Origin", "null")
	if rec := do(s, req); rec.Code != http.StatusForbidden {
		t.Fatalf("null origin: %d", rec.Code)
	}

	req = multipartUpload(t, "file", "x.jpg", data)
	req.Header.Set("Origin", "http://localhost:5173")
	if rec := do(s, req); rec.Code != http.StatusCreated {
		t.Fatalf("the editor's origin: %d %s", rec.Code, rec.Body)
	}
}

// H1: a plain HTML form cannot send custom headers, so an upload without
// X-PB-Upload is refused even when the browser sends no Origin at all.
func TestUploadWithoutTheUploadHeaderIsRefused(t *testing.T) {
	for _, origins := range [][]string{{"http://localhost:5173"}, {"*"}} {
		s := newServer(t, func(c *Config) { c.AllowedOrigins = origins })
		data := testJPEG(t, 40, 40)
		form := multipartUpload(t, "file", "x.jpg", data)
		form.Header.Del(UploadHeader)
		rec := do(s, form)
		if rec.Code != http.StatusForbidden || errorCode(t, rec) != "missing-upload-header" {
			t.Fatalf("%v: form post: %d %s", origins, rec.Code, rec.Body)
		}
		// text/plain is the other body a form can send.
		raw := httptest.NewRequest(http.MethodPost, "/v1/assets?name=x.jpg", bytes.NewReader(data))
		raw.Header.Set("Content-Type", "text/plain")
		if rec := do(s, raw); rec.Code != http.StatusForbidden {
			t.Fatalf("%v: text/plain post: %d", origins, rec.Code)
		}
		if stored(t, s, data) {
			t.Fatalf("%v: an upload without the header was processed", origins)
		}
	}
}

// H1: DNS rebinding points another site's name at 127.0.0.1, which makes the
// browser treat this server as that site; the Host header still names it.
func TestHostCheck(t *testing.T) {
	s := newServer(t, func(c *Config) {
		c.PublicURL = "https://assets.example.com"
		c.AllowedHosts = []string{"lan.example:8787"}
	})
	for host, want := range map[string]int{
		"127.0.0.1:8787": 200, "localhost:5173": 200, "[::1]:8787": 200, "LOCALHOST": 200, "127.0.0.2": 200,
		"assets.example.com": 200, "assets.example.com:443": 200, "lan.example:8787": 200,
		"evil.example:8787": 421, "evil.example": 421, "lan.example:9999": 421, "assets.example.com.evil.example": 421, "": 421,
	} {
		req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		req.Host = host
		if rec := do(s, req); rec.Code != want {
			t.Errorf("Host %q: %d, want %d", host, rec.Code, want)
		}
	}
	data := testJPEG(t, 40, 40)
	req := multipartUpload(t, "file", "x.jpg", data)
	req.Host = "rebound.evil.example:8787"
	if rec := do(s, req); rec.Code != http.StatusMisdirectedRequest || errorCode(t, rec) != "bad-host" {
		t.Fatalf("upload to a rebound name: %d %s", rec.Code, rec.Body)
	}
	if stored(t, s, data) {
		t.Fatal("an upload to a rebound name was processed")
	}

	any := newServer(t, func(c *Config) { c.AllowedHosts = []string{"*"} })
	req = httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.Host = "whatever.example"
	if rec := do(any, req); rec.Code != http.StatusOK {
		t.Fatalf("-allow-host '*': %d", rec.Code)
	}
}

// signalReader reports when its body is first read.
type signalReader struct {
	r    io.Reader
	read chan struct{}
}

func (s *signalReader) Read(p []byte) (int, error) {
	select {
	case <-s.read:
	default:
		close(s.read)
	}
	return s.r.Read(p)
}

// M1: uploads wait for their turn before their bodies are read, so many
// waiting uploads do not each hold up to 25 MB.
func TestUploadWaitsForATurnBeforeReadingTheBody(t *testing.T) {
	s := newServer(t, func(c *Config) { c.MaxConcurrent = 1 })
	s.uploads <- struct{}{} // another upload is being processed

	body := &signalReader{r: bytes.NewReader(testJPEG(t, 40, 40)), read: make(chan struct{})}
	req := httptest.NewRequest(http.MethodPost, "/v1/assets?name=x.jpg", body)
	req.Header.Set(UploadHeader, "1")
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- do(s, req) }()
	select {
	case <-body.read:
		t.Fatal("the body was read while waiting for a turn")
	case <-time.After(100 * time.Millisecond):
	}
	<-s.uploads // the other upload finishes
	if rec := <-done; rec.Code != http.StatusCreated {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}

	// A client that gives up while waiting is let go without its body being read.
	s.uploads <- struct{}{}
	ctx, cancel := context.WithCancel(context.Background())
	body = &signalReader{r: bytes.NewReader(testJPEG(t, 40, 40)), read: make(chan struct{})}
	req = httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/assets", body)
	req.Header.Set(UploadHeader, "1")
	go func() { done <- do(s, req) }()
	cancel()
	<-done
	select {
	case <-body.read:
		t.Fatal("a cancelled upload's body was read")
	default:
	}
}

// M1: processing waits for enough of the memory budget, as estimated from the
// image's header, so a few large images cannot run the machine out of memory.
func TestUploadWaitsForTheMemoryBudget(t *testing.T) {
	s := newServer(t, func(c *Config) { c.MaxConcurrent = 4 })
	held, err := s.memory.acquire(context.Background(), s.memory.size)
	if err != nil {
		t.Fatal(err)
	}
	data := testJPEG(t, 40, 40)
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- do(s, multipartUpload(t, "file", "x.jpg", data)) }()
	select {
	case rec := <-done:
		t.Fatalf("processed while the budget was used up: %d", rec.Code)
	case <-time.After(100 * time.Millisecond):
	}
	s.memory.release(held)
	if rec := <-done; rec.Code != http.StatusCreated {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	if s.memory.used != 0 {
		t.Fatalf("%d bytes of the budget were not given back", s.memory.used)
	}

	// An image that is too large is refused from its header, without waiting.
	small := newServer(t, func(c *Config) { c.Options.Limits.MaxPixels = 100 })
	if _, err := small.memory.acquire(context.Background(), small.memory.size); err != nil {
		t.Fatal(err)
	}
	if rec := do(small, multipartUpload(t, "file", "x.jpg", data)); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("too many pixels: %d", rec.Code)
	}
}

func TestBudget(t *testing.T) {
	b := newBudget(10)
	ctx := context.Background()
	a, _ := b.acquire(ctx, 6)

	// A 6 waits; a 2 that comes after it waits too, so large images are not starved.
	got := make(chan int64, 2)
	go func() { n, _ := b.acquire(ctx, 6); got <- n }()
	waitFor(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.waiters.Len() == 1 })
	go func() { n, _ := b.acquire(ctx, 2); got <- n }()
	waitFor(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.waiters.Len() == 2 })
	b.release(a)
	if first, second := <-got, <-got; first+second != 8 {
		t.Fatalf("granted %d and %d", first, second)
	}
	b.release(8)

	// More than the whole budget is clamped to it and runs alone.
	if n, err := b.acquire(ctx, 1<<40); n != 10 || err != nil {
		t.Fatalf("huge share: %d %v", n, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	errc := make(chan error)
	go func() { _, err := b.acquire(cancelled, 1); errc <- err }()
	waitFor(t, func() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.waiters.Len() == 1 })
	cancel()
	if err := <-errc; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled wait: %v", err)
	}
	b.release(10)
	if b.used != 0 || b.waiters.Len() != 0 {
		t.Fatalf("left over: used %d, %d waiting", b.used, b.waiters.Len())
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(time.Millisecond)
	}
}
