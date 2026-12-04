package docschema

import (
	"errors"
	"unicode/utf8"
)

// Errors from ScanJSON.
var (
	ErrNotUTF8 = errors.New("the body is not valid UTF-8")
	ErrTooDeep = errors.New("the JSON nests too deeply")
)

// MaxDepth is how deeply objects and arrays may nest in a request body.
const MaxDepth = 64

// ScanJSON checks, before anything decodes data, that it is valid UTF-8 and
// that its objects and arrays nest at most maxDepth deep: a decoder (and the
// schema validator, which recurses) would otherwise do work and allocate in
// proportion to a depth a client chose. It counts brackets outside strings;
// whether the JSON is otherwise well-formed is left to the decoder.
func ScanJSON(data []byte, maxDepth int) error {
	if !utf8.Valid(data) {
		return ErrNotUTF8
	}
	depth := 0
	inString, escaped := false, false
	for _, c := range data {
		switch {
		case inString:
			switch {
			case escaped:
				escaped = false
			case c == '\\':
				escaped = true
			case c == '"':
				inString = false
			}
		case c == '"':
			inString = true
		case c == '{' || c == '[':
			depth++
			if depth > maxDepth {
				return ErrTooDeep
			}
		case c == '}' || c == ']':
			depth--
		}
	}
	return nil
}
