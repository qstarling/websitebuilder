package pagination

import (
	"testing"
	"time"
)

// FuzzDecodeCursor checks that no cursor or limit makes Parse panic, that it
// refuses only with its two errors, and that a cursor that decodes encodes
// back to itself.
func FuzzDecodeCursor(f *testing.F) {
	f.Add(Encode(Cursor{time.UnixMicro(1_700_000_000_123_456), "prj_0123456789abcdef"}), "50")
	f.Add("eyJ0IjoxLCJpZCI6IiJ9", "0")
	f.Add("not a cursor", "201")
	f.Add("", "1")
	f.Fuzz(func(t *testing.T, cursor, limit string) {
		if c, err := Decode(cursor); err == nil {
			again, err := Decode(Encode(c))
			if err != nil || !again.CreatedAt.Equal(c.CreatedAt) || again.ID != c.ID {
				t.Fatalf("%q decodes to %+v, which encodes to %+v (%v)", cursor, c, again, err)
			}
		}
		p, err := Parse(limit, cursor)
		switch {
		case err == nil && (p.Limit < 1 || p.Limit > MaxLimit):
			t.Fatalf("limit %q parsed to %d", limit, p.Limit)
		case err != nil && err != ErrLimit && err != ErrCursor:
			t.Fatalf("cursor %q, limit %q: %v", cursor, limit, err)
		}
	})
}

func TestNext(t *testing.T) {
	last := func() Cursor { return Cursor{time.UnixMicro(5).UTC(), "x"} }
	if got := Next(Page{Limit: 2}, 1, last); got != "" {
		t.Errorf("a short page has a next cursor %q", got)
	}
	c, err := Decode(Next(Page{Limit: 2}, 2, last))
	if err != nil || c != last() {
		t.Errorf("next cursor %+v, %v", c, err)
	}
}
