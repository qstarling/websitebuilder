// Package pagination is the keyset pagination of pb-api's lists: a page
// size, and an opaque cursor naming the last item a client saw. It is its
// own small package, with nothing but the standard library under it, so its
// fuzz target runs fast.
package pagination

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strconv"
	"time"
)

// Page sizes.
const (
	DefaultLimit = 50
	MaxLimit     = 200
)

// Errors of Parse; their messages are for clients.
var (
	ErrLimit  = errors.New("limit is 1 to 200.")
	ErrCursor = errors.New("The cursor is not one this server gave out.")
)

// Cursor is a position in a list ordered newest first by (CreatedAt, ID).
// The zero Cursor is the start of the list.
type Cursor struct {
	CreatedAt time.Time
	ID        string
}

// Page asks for at most Limit rows after Cursor.
type Page struct {
	After Cursor
	Limit int
}

type cursorJSON struct {
	T  int64  `json:"t"`
	ID string `json:"id"`
}

// Parse reads a page from the ?limit= and ?cursor= values ("" for absent).
func Parse(limit, cursor string) (Page, error) {
	p := Page{Limit: DefaultLimit}
	if limit != "" {
		n, err := strconv.Atoi(limit)
		if err != nil || n < 1 || n > MaxLimit {
			return p, ErrLimit
		}
		p.Limit = n
	}
	if cursor != "" {
		c, err := Decode(cursor)
		if err != nil {
			return p, ErrCursor
		}
		p.After = c
	}
	return p, nil
}

// Encode writes a cursor as clients see it.
func Encode(c Cursor) string {
	data, _ := json.Marshal(cursorJSON{T: c.CreatedAt.UnixMicro(), ID: c.ID})
	return base64.RawURLEncoding.EncodeToString(data)
}

// Decode reads a cursor Encode wrote.
func Decode(s string) (Cursor, error) {
	data, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return Cursor{}, err
	}
	var c cursorJSON
	if err := json.Unmarshal(data, &c); err != nil {
		return Cursor{}, err
	}
	if c.ID == "" || len(c.ID) > 64 {
		return Cursor{}, errors.New("bad cursor")
	}
	return Cursor{CreatedAt: time.UnixMicro(c.T).UTC(), ID: c.ID}, nil
}

// Next is the cursor after a page that returned n rows: "" after the last
// page, else the cursor of last(), the page's last row.
func Next(p Page, n int, last func() Cursor) string {
	if n < p.Limit {
		return ""
	}
	return Encode(last())
}
