package docschema

import (
	"regexp"
	"strings"
)

// IsCSSColor is packages/schema-ts/src/validators.ts isCssColor, ported: a
// hex color, a color function (rgb(), hsl(), oklch() and friends) with 3 or 4
// plain arguments, or a CSS named color. Keep the two in step; the shared
// vectors in website/testdata/documents/colors.json check that they agree.
func IsCSSColor(value string) bool {
	return hexColor.MatchString(asciiLower(value)) || namedColors[jsToLower(value)] || isColorFunction(value)
}

// jsToLower is JavaScript's toLowerCase for what matters here. Go lowercases
// rune by rune with Unicode's simple mappings. JavaScript uses the full ones,
// which differ only in U+0130 (İ), lowercased to i plus a combining dot, so
// "WHİTE" names no color. (U+212A, the Kelvin sign, becomes k in both.)
func jsToLower(s string) string {
	return strings.ToLower(strings.ReplaceAll(s, "\u0130", "i\u0307"))
}

var (
	// hexColor is `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`, matched on ASCII-lowered input.
	hexColor = regexp.MustCompile(`^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$`)
	// colorFunction is a color function with a plain argument list, matched on ASCII-lowered input.
	colorFunction = regexp.MustCompile(`^(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(([^()]*)\)$`)
	// colorArgument is a number with an optional percent or angle unit, or `none`.
	colorArgument = regexp.MustCompile(`^(?:[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:%|deg|grad|rad|turn)?|none)$`)
)

func isColorFunction(value string) bool {
	m := colorFunction.FindStringSubmatch(asciiLower(value))
	if m == nil {
		return false
	}
	// Legacy syntax separates with commas, modern syntax with spaces and an optional `/ alpha`.
	body := jsTrim(m[2])
	split := strings.Split(body, "/")
	if len(split) > 2 {
		return false
	}
	channels := split[0]
	var parts []string
	if strings.Contains(channels, ",") {
		for part := range strings.SplitSeq(channels, ",") {
			parts = append(parts, jsTrim(part))
		}
	} else {
		parts = splitJSSpace(jsTrim(channels))
	}
	if len(split) == 2 {
		if strings.Contains(channels, ",") {
			return false
		}
		parts = append(parts, jsTrim(split[1]))
	}
	if len(parts) < 3 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if !colorArgument.MatchString(part) {
			return false
		}
	}
	return true
}

// splitJSSpace is JavaScript's s.split(/\s+/): unlike strings.Fields, an
// empty string gives one empty part, so `rgb()` has one (invalid) argument.
func splitJSSpace(s string) []string {
	if s == "" {
		return []string{""}
	}
	return strings.FieldsFunc(s, isJSSpace)
}

// namedColors are CSS Color Level 4's named colors, plus transparent and currentcolor.
var namedColors = func() map[string]bool {
	names := "aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue " +
		"blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk " +
		"crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki " +
		"darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen " +
		"darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue " +
		"dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite " +
		"gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki " +
		"lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan " +
		"lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen " +
		"lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen " +
		"magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen " +
		"mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream " +
		"mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid " +
		"palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum " +
		"powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown " +
		"seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen " +
		"steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow " +
		"yellowgreen transparent currentcolor"
	m := map[string]bool{}
	for _, n := range strings.Fields(names) {
		m[n] = true
	}
	return m
}()
