package httpapi

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"
)

// FuzzDecodeCursor checks that no cursor or limit makes page panic or answer
// anything but nothing (the 200 path) or 400, and that a cursor that decodes
// encodes back to itself.
func FuzzDecodeCursor(f *testing.F) {
	f.Add(encodeCursor(time.UnixMicro(1_700_000_000_123_456), "prj_0123456789abcdef"), "50")
	f.Add("eyJ0IjoxLCJpZCI6IiJ9", "0")
	f.Add("not a cursor", "201")
	f.Add("", "1")
	f.Fuzz(func(t *testing.T, cursor, limit string) {
		if c, err := decodeCursor(cursor); err == nil {
			again, err := decodeCursor(encodeCursor(c.CreatedAt, c.ID))
			if err != nil || !again.CreatedAt.Equal(c.CreatedAt) || again.ID != c.ID {
				t.Fatalf("%q decodes to %+v, which encodes to %+v (%v)", cursor, c, again, err)
			}
		}
		q := url.Values{"cursor": {cursor}, "limit": {limit}}
		w := httptest.NewRecorder()
		_, ok := page(w, httptest.NewRequest(http.MethodGet, "/v1/projects?"+q.Encode(), nil))
		if want := map[bool]int{true: http.StatusOK, false: http.StatusBadRequest}[ok]; w.Code != want {
			t.Fatalf("cursor %q, limit %q: ok=%v, status %d", cursor, limit, ok, w.Code)
		}
	})
}
