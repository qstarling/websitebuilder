package server

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qstarling/websitebuilder/website/services/asset-pipeline/internal/uploadtoken"
)

var testKey = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{3}, ed25519.SeedSize))

var testKid = uploadtoken.KeyID(testKey.Public().(ed25519.PublicKey))

func testKeys() func() uploadtoken.Keys {
	keys := uploadtoken.Keys{testKid: testKey.Public().(ed25519.PublicKey)}
	return func() uploadtoken.Keys { return keys }
}

// uploadToken signs claims as pb-api would, over defaults for an upload token.
func uploadToken(t *testing.T, edit func(map[string]any)) string {
	t.Helper()
	return uploadTokenWith(t, testKey, edit)
}

// uploadTokenWith signs an upload token with key, under its kid.
func uploadTokenWith(t *testing.T, key ed25519.PrivateKey, edit func(map[string]any)) string {
	t.Helper()
	now := time.Now().Unix()
	claims := map[string]any{"kid": uploadtoken.KeyID(key.Public().(ed25519.PublicKey)), "iss": "pb-api", "aud": "pb-assets", "sub": "usr_alice", "act": []string{"upload"},
		"iat": now, "nbf": now, "exp": now + 900, "jti": "jti-1", "qb": 1 << 30}
	if edit != nil {
		edit(claims)
	}
	// The payload pb-api's signer writes: the fields of Claims, in order.
	data, _ := json.Marshal(claims)
	var c uploadtoken.Claims
	if err := json.Unmarshal(data, &c); err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(c)
	signed := uploadtoken.Prefix + base64.RawURLEncoding.EncodeToString(payload)
	return signed + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, []byte(signed)))
}

func withToken(req *http.Request, token string) *http.Request {
	req.Header.Set("Authorization", "Bearer "+token)
	return req
}

// uploadWith uploads a file named name with token.
func uploadWith(t *testing.T, s http.Handler, name string, data []byte, token string) *httptest.ResponseRecorder {
	return do(s, withToken(multipartUpload(t, "file", name, data), token))
}

func TestUploadTokens(t *testing.T) {
	var logs syncBuffer
	s := newServer(t, func(c *Config) {
		c.DeployKeys = testKeys()
		c.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})
	data := testJPEG(t, 40, 40)
	token := uploadToken(t, nil)
	rec := uploadWith(t, s, "x.jpg", data, token)
	if rec.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	if !strings.Contains(logs.String(), "sub=usr_alice") || !strings.Contains(logs.String(), "jti=jti-1") {
		t.Errorf("the upload is not logged with its user: %s", logs.String())
	}
	if strings.Contains(logs.String(), "pbdt1.") {
		t.Error("a token is in the log")
	}

	for _, tc := range []struct {
		token  string
		status int
		code   string
	}{
		{uploadToken(t, func(c map[string]any) { c["exp"] = time.Now().Unix() - 120 }), 401, "token-expired"},
		{uploadToken(t, func(c map[string]any) { c["aud"] = "pb-host"; c["site"] = "blog" }), 401, "token-invalid"},
		// A key no longer listed is answered as an expired token, so the client asks for a new one.
		{uploadToken(t, func(c map[string]any) { c["kid"] = "other" }), 401, "token-expired"},
		{uploadToken(t, func(c map[string]any) { c["act"] = []string{"deploy"} }), 403, "not-allowed"},
		{uploadToken(t, func(c map[string]any) { c["site"] = "blog" }), 403, "not-allowed"},
		{token[:len(token)-3] + "AAA", 401, "token-invalid"},
		{"", 401, "unauthorized"},
		{"some-static-token", 401, "unauthorized"},
	} {
		rec := uploadWith(t, s, "y.jpg", testJPEG(t, 30, 30), tc.token)
		if rec.Code != tc.status || errorCode(t, rec) != tc.code {
			t.Errorf("%.20s…: %d %s, want %d %s", tc.token, rec.Code, rec.Body, tc.status, tc.code)
		}
	}
	// Reading never needs a token: files are public and named by their hash.
	ref := decodeRef(t, uploadWith(t, s, "x.jpg", data, token))
	if rec := do(s, httpGet(strings.TrimPrefix(ref.Variants[0].URL, "https://assets.example.com"))); rec.Code != http.StatusOK {
		t.Errorf("reading a file: %d", rec.Code)
	}
	// /metrics needs the metrics token once deploy keys are set.
	if rec := do(s, httpGet("/metrics")); rec.Code != http.StatusUnauthorized {
		t.Errorf("metrics without a token: %d", rec.Code)
	}
}

func httpGet(path string) *http.Request {
	req, _ := http.NewRequest(http.MethodGet, "http://example.com"+path, nil)
	req.Host = "example.com"
	return req
}

func TestUploadTokensBesideTheLegacyToken(t *testing.T) {
	s := newServer(t, func(c *Config) {
		c.DeployKeys = testKeys()
		c.Token = "legacy-token"
		c.MetricsToken = "metrics-token"
	})
	if rec := uploadWith(t, s, "x.jpg", testJPEG(t, 20, 20), "legacy-token"); rec.Code != http.StatusCreated {
		t.Fatalf("legacy: %d %s", rec.Code, rec.Body)
	}
	if rec := uploadWith(t, s, "x.jpg", testJPEG(t, 21, 21), uploadToken(t, nil)); rec.Code != http.StatusCreated {
		t.Fatalf("token: %d %s", rec.Code, rec.Body)
	}
	for token, want := range map[string]int{"metrics-token": 200, "legacy-token": 200, "nope": 401} {
		if rec := do(s, withToken(httpGet("/metrics"), token)); rec.Code != want {
			t.Errorf("metrics with %s: %d", token, rec.Code)
		}
	}
}

func TestUploadQuotaCountsEachFileOnce(t *testing.T) {
	dir := t.TempDir()
	ledger, err := OpenLedger(filepath.Join(dir, "ledger.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	a, b := testJPEG(t, 40, 40), testJPEG(t, 50, 50)
	quota := int64(len(a) + len(b) - 1)
	s := newServer(t, func(c *Config) { c.DeployKeys = testKeys(); c.Ledger = ledger })
	token := uploadToken(t, func(c map[string]any) { c["qb"] = quota })
	for range 3 {
		// The same file again and again counts once.
		if rec := uploadWith(t, s, "a.jpg", a, token); rec.Code/100 != 2 {
			t.Fatalf("a: %d %s", rec.Code, rec.Body)
		}
	}
	rec := uploadWith(t, s, "b.jpg", b, token)
	if rec.Code != http.StatusForbidden || errorCode(t, rec) != "quota-exceeded" {
		t.Fatalf("over quota: %d %s", rec.Code, rec.Body)
	}
	if stored(t, s, b) {
		t.Fatal("an upload over quota was processed")
	}
	// Another user has a quota of their own.
	bob := uploadToken(t, func(c map[string]any) { c["sub"] = "usr_bob"; c["qb"] = quota })
	if rec := uploadWith(t, s, "b.jpg", b, bob); rec.Code != http.StatusCreated {
		t.Fatalf("bob: %d %s", rec.Code, rec.Body)
	}
	// A refused file is not counted.
	if rec := uploadWith(t, s, "c.jpg", []byte("not an image"), bob); rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("not an image: %d", rec.Code)
	}
	if ledger.Used("usr_bob") != int64(len(b)) || ledger.Used("usr_alice") != int64(len(a)) {
		t.Fatalf("used %d %d", ledger.Used("usr_alice"), ledger.Used("usr_bob"))
	}
	// The ledger survives a restart.
	again, err := OpenLedger(filepath.Join(dir, "ledger.jsonl"))
	if err != nil || again.Used("usr_alice") != int64(len(a)) || again.Used("usr_bob") != int64(len(b)) {
		t.Fatalf("reopened: %v", err)
	}
}

// Two uploads racing for the last bytes of a quota: exactly one gets them.
func TestUploadQuotaRace(t *testing.T) {
	a, b := testJPEG(t, 40, 40), testJPEG(t, 41, 41)
	quota := int64(max(len(a), len(b)) + 10)
	s := newServer(t, func(c *Config) { c.DeployKeys = testKeys(); c.MaxConcurrent = 4 })
	token := uploadToken(t, func(c map[string]any) { c["qb"] = quota })
	codes := make([]int, 2)
	var wg sync.WaitGroup
	for i, data := range [][]byte{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = uploadWith(t, s, "x.jpg", data, token).Code
		}()
	}
	wg.Wait()
	created, refused := 0, 0
	for _, code := range codes {
		switch code {
		case http.StatusCreated:
			created++
		case http.StatusForbidden:
			refused++
		}
	}
	if created != 1 || refused != 1 {
		t.Fatalf("codes %v", codes)
	}
}

func TestUploadTokenRateLimit(t *testing.T) {
	s := newServer(t, func(c *Config) { c.DeployKeys = testKeys(); c.UploadsPerHour = 2 })
	token := uploadToken(t, nil)
	for i := range 3 {
		rec := uploadWith(t, s, "x.jpg", testJPEG(t, 20+i, 20), token)
		if i < 2 && rec.Code != http.StatusCreated {
			t.Fatalf("upload %d: %d", i, rec.Code)
		}
		if i == 2 && (rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "") {
			t.Fatalf("over the limit: %d", rec.Code)
		}
	}
	// Another user is not limited by the first.
	if rec := uploadWith(t, s, "x.jpg", testJPEG(t, 30, 20), uploadToken(t, func(c map[string]any) { c["sub"] = "usr_bob" })); rec.Code != http.StatusCreated {
		t.Fatalf("bob: %d", rec.Code)
	}
}

func TestLedgerAndRateLimitEdges(t *testing.T) {
	dir := t.TempDir()
	// M3's ledger, broken, is not converted.
	if err := os.WriteFile(filepath.Join(dir, "ledger.json"), []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenLedger(filepath.Join(dir, "ledger.jsonl")); err == nil {
		t.Error("a broken ledger was read")
	}
	if _, err := OpenLedger(dir); err == nil {
		t.Error("a folder was read as the ledger")
	}
	if _, err := OpenLedger(filepath.Join(dir, "missing", "ledger.jsonl")); err == nil {
		t.Error("a ledger was opened in a missing folder")
	}
	l, err := OpenLedger(filepath.Join(t.TempDir(), "ledger.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	record, err := l.Reserve("u", hashOf("h"), 10, 100)
	if err != nil {
		t.Fatal(err)
	}
	// The same upload in flight costs nothing more, and joins the reservation.
	if again, err := l.Reserve("u", hashOf("h"), 10, 15); err != nil || again(true) != nil {
		t.Fatalf("in flight: %v", err)
	}
	if err := record(true); err != nil || l.Used("u") != 10 {
		t.Errorf("used %d: %v", l.Used("u"), err)
	}
	// Writing fails once the file is closed: the error is returned, and nothing is recorded.
	l.file.Close()
	record, _ = l.Reserve("u", hashOf("i"), 10, 100)
	if err := record(true); err == nil || l.Used("u") != 10 {
		t.Errorf("a failed write was recorded: %v", err)
	}

	r := newRateLimit(1, time.Hour)
	now := time.Now()
	for i := range 10002 {
		r.allow(string(rune('a'+i%26))+strings.Repeat("x", i), now)
	}
	if ok, _ := r.allow("later", now.Add(2*time.Hour)); !ok || len(r.keys) > 10 {
		t.Errorf("old windows are not forgotten: %d", len(r.keys))
	}
}

// syncBuffer collects log lines written from several goroutines.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}
