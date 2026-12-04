package docschema

// The schemas' formats and patterns, evaluated the way the editor's validator
// (Ajv 8 with ajv-formats' "full" formats, packages/schema-ts) evaluates them.
// The server may not be stricter than the editor, or a document the editor
// saves would be refused; nor laxer, or the editor could load a document it
// thinks is broken. So these are ports, not Go's own notions of a URI or a
// date, and every difference has a document in website/testdata/documents.

import (
	"errors"
	"regexp"
	"strconv"
	"strings"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// jsWhitespace is what JavaScript's \s matches and String.prototype.trim
// removes: WhiteSpace and LineTerminator, Unicode's Zs included. Go's \s and
// strings.TrimSpace differ (no U+FEFF in TrimSpace; RE2's \s is ASCII only).
const jsWhitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

// jsWhitespaceClass is jsWhitespace as the body of an RE2 character class.
const jsWhitespaceClass = `\t\n\x0b\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`

func isJSSpace(r rune) bool { return strings.ContainsRune(jsWhitespace, r) }

func jsTrim(s string) string { return strings.TrimFunc(s, isJSSpace) }

// jsRegexp compiles a schema `pattern` as Ajv does (a JavaScript RegExp with
// the u flag) for the RE2-compatible subset the schemas use. Only what
// differs is rewritten: \s and \S get JavaScript's whitespace set, and `.`
// also stops at \r, U+2028 and U+2029. This shim exists for parity with Ajv.
func jsRegexp(pattern string) (jsonschema.Regexp, error) {
	return regexp.Compile(translateJSPattern(pattern))
}

func translateJSPattern(p string) string {
	var b strings.Builder
	inClass := false
	for i := 0; i < len(p); i++ {
		c := p[i]
		switch {
		case c == '\\' && i+1 < len(p):
			next := p[i+1]
			i++
			switch {
			case next == 's' && inClass:
				b.WriteString(jsWhitespaceClass)
			case next == 's':
				b.WriteString("[" + jsWhitespaceClass + "]")
			case next == 'S' && !inClass:
				b.WriteString("[^" + jsWhitespaceClass + "]")
			default:
				// \S inside a class has no RE2 spelling as a class body; the schemas
				// do not use it, and an unknown escape is left for RE2 to reject.
				b.WriteByte('\\')
				b.WriteByte(next)
			}
		case c == '[' && !inClass:
			inClass = true
			b.WriteByte(c)
		case c == ']' && inClass:
			inClass = false
			b.WriteByte(c)
		case c == '.' && !inClass:
			b.WriteString(`[^\n\r\x{2028}\x{2029}]`)
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}

// asciiLower folds only A-Z. JavaScript's i flag without u folds ASCII
// letters only, while Go's (?i) would also let U+212A (Kelvin) match k, so
// the ajv-formats expressions run case-sensitively on folded input instead.
func asciiLower(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, s)
}

var (
	uriRegexp          = regexp.MustCompile(ajvURI)
	uriReferenceRegexp = regexp.MustCompile(ajvURIReference)
	timeRegexp         = regexp.MustCompile(`^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(z|([+-])(\d\d)(?::?(\d\d))?)?$`)
	dateRegexp         = regexp.MustCompile(`^(\d\d\d\d)-(\d\d)-(\d\d)$`)
)

// formatFunc adapts a check of strings to jsonschema: like Ajv, a format
// says nothing about values that are not strings.
func formatFunc(name string, valid func(string) bool) *jsonschema.Format {
	return &jsonschema.Format{Name: name, Validate: func(v any) error {
		s, ok := v.(string)
		if !ok || valid(s) {
			return nil
		}
		return errors.New("is not a valid " + name)
	}}
}

// Formats are the formats the schemas use.
var Formats = []*jsonschema.Format{
	formatFunc("color", IsCSSColor),
	formatFunc("uri", isURI),
	formatFunc("uri-reference", isURIReference),
	formatFunc("date-time", isDateTime),
}

// isURI is ajv-formats' uri: an absolute URI, which must contain / or :.
func isURI(s string) bool {
	return strings.ContainsAny(s, "/:") && uriRegexp.MatchString(asciiLower(s))
}

func isURIReference(s string) bool { return uriReferenceRegexp.MatchString(asciiLower(s)) }

// isDateTime is ajv-formats' date-time with a required time zone. The date
// and time are split on any t or JavaScript whitespace, so a space works too.
func isDateTime(s string) bool {
	// JavaScript's split gives two parts exactly when there is one separator.
	var date, time string
	separators := 0
	for i, r := range s {
		if r == 't' || r == 'T' || isJSSpace(r) {
			separators++
			date, time = s[:i], s[i+len(string(r)):]
		}
	}
	return separators == 1 && isDate(date) && isTime(time)
}

var daysInMonth = [13]int{0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}

func isDate(s string) bool {
	m := dateRegexp.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	year, _ := strconv.Atoi(m[1])
	month, _ := strconv.Atoi(m[2])
	day, _ := strconv.Atoi(m[3])
	if month < 1 || month > 12 || day < 1 {
		return false
	}
	if month == 2 && year%4 == 0 && (year%100 != 0 || year%400 == 0) {
		return day <= 29
	}
	return day <= daysInMonth[month]
}

// isTime is ajv-formats' time with strictTimeZone, leap seconds included.
func isTime(s string) bool {
	m := timeRegexp.FindStringSubmatch(asciiLower(s))
	if m == nil || m[4] == "" {
		return false
	}
	hr, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	sec, _ := strconv.ParseFloat(m[3], 64)
	sign := 1
	if m[5] == "-" {
		sign = -1
	}
	tzH, _ := strconv.Atoi(m[6])
	tzM, _ := strconv.Atoi(m[7])
	if tzH > 23 || tzM > 59 {
		return false
	}
	if hr <= 23 && min <= 59 && sec < 60 {
		return true
	}
	utcMin := min - tzM*sign
	utcHr := hr - tzH*sign
	if utcMin < 0 {
		utcHr--
	}
	return (utcHr == 23 || utcHr == -1) && (utcMin == 59 || utcMin == -1) && sec < 61
}
