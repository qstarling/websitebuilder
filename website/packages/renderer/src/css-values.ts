/**
 * Value grammars for the CSS properties the editor offers and keyframes animate, so `opacity: red` or
 * `color: 12px` is skipped with a warning instead of being written as a declaration the browser drops.
 *
 * `isSafeCssValue` (css.ts) decides whether a value can be placed in a stylesheet at all; this module
 * only decides whether it means something for its property. A property without a grammar here keeps
 * the safety check alone: documents may use any CSS property, and refusing the ones this list does not
 * know would break them. A value holding `var()` or `env()` is not checked either, since what it means
 * is only known once the variable is (CSS itself accepts such declarations at parse time).
 */

/** A value split the way the grammars read it: words, quoted strings, function calls and separators. */
export type Part =
  | { kind: 'word'; text: string }
  | { kind: 'string' }
  | { kind: 'call'; name: string; args: Part[][] }
  | { kind: 'comma' }
  | { kind: 'slash' };

/**
 * Splits `value` into parts. Function arguments are split at their top-level commas. The value has
 * already passed `isSafeCssValue`, so its strings close and its parentheses balance.
 */
export function parseParts(value: string): Part[] {
  return parseRange(value, 0, value.length);
}

function parseRange(value: string, start: number, end: number): Part[] {
  const parts: Part[] = [];
  let word = '';
  const flush = () => {
    if (word !== '') parts.push({ kind: 'word', text: word.toLowerCase() });
    word = '';
  };
  for (let i = start; i < end; i += 1) {
    const char = value[i]!;
    if (/\s/.test(char)) flush();
    else if (char === ',') { flush(); parts.push({ kind: 'comma' }); }
    else if (char === '/') { flush(); parts.push({ kind: 'slash' }); }
    // `*` needs no spaces around it in CSS (`calc(2*10px)`); `+` and `-` do, so they stay part of a word.
    else if (char === '*') { flush(); parts.push({ kind: 'word', text: '*' }); }
    else if (char === '"' || char === "'") {
      flush();
      i = value.indexOf(char, i + 1);
      parts.push({ kind: 'string' });
    } else if (char === '(') {
      const close = closingParen(value, i);
      parts.push({ kind: 'call', name: word.toLowerCase(), args: splitArgs(parseRange(value, i + 1, close)) });
      word = '';
      i = close;
    } else word += char;
  }
  flush();
  return parts;
}

function closingParen(value: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < value.length; i += 1) {
    const char = value[i]!;
    if (quote !== null) { if (char === quote) quote = null; }
    else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')' && --depth === 0) return i;
  }
  return value.length;
}

/** Comma-separated lists of parts; `a, b` -> `[[a], [b]]`. */
function splitArgs(parts: Part[]): Part[][] {
  const lists: Part[][] = [[]];
  for (const part of parts) {
    if (part.kind === 'comma') lists.push([]);
    else lists[lists.length - 1]!.push(part);
  }
  return lists;
}

const NUMERIC = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/;
const LENGTH_UNITS = new Set([
  'px', 'em', 'rem', 'ex', 'rex', 'ch', 'rch', 'cap', 'rcap', 'ic', 'ric', 'lh', 'rlh',
  'vw', 'vh', 'vi', 'vb', 'vmin', 'vmax', 'svw', 'svh', 'svi', 'svb', 'svmin', 'svmax',
  'lvw', 'lvh', 'lvi', 'lvb', 'lvmin', 'lvmax', 'dvw', 'dvh', 'dvi', 'dvb', 'dvmin', 'dvmax',
  'cqw', 'cqh', 'cqi', 'cqb', 'cqmin', 'cqmax', 'cm', 'mm', 'q', 'in', 'pt', 'pc',
]);
const ANGLE_UNITS = new Set(['deg', 'grad', 'rad', 'turn']);
const MATH_FUNCTIONS = new Set([
  'calc', 'min', 'max', 'clamp', 'round', 'mod', 'rem', 'abs', 'sign',
  'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'pow', 'sqrt', 'hypot', 'log', 'exp',
]);
/** Operators, constants, and round()'s rounding strategies. */
const MATH_WORDS = new Set(['+', '-', '*', 'pi', 'e', 'infinity', '-infinity', 'nan', 'nearest', 'up', 'down', 'to-zero']);
const DEFERRED_FUNCTIONS = new Set(['var', 'env']);
const GLOBAL_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

function numeric(part: Part | undefined): { value: number; unit: string } | null {
  if (part?.kind !== 'word') return null;
  const match = NUMERIC.exec(part.text);
  return match ? { value: Number(match[1]), unit: match[2]! } : null;
}

/** `calc()`, `min()`, `max()` or `clamp()` over numbers, dimensions and the operators between them. */
function isMath(part: Part | undefined): boolean {
  return part?.kind === 'call' && MATH_FUNCTIONS.has(part.name) && mathArgs(part.args);
}

function mathArgs(args: Part[][]): boolean {
  return args.every((arg) => arg.length > 0 && arg.every(isMathTerm));
}

/** A term inside a math function; `(…)` groups (a call without a name) are only allowed here. */
function isMathTerm(part: Part): boolean {
  if (part.kind === 'slash') return true;
  if (part.kind === 'word') return MATH_WORDS.has(part.text) || numeric(part) !== null;
  return part.kind === 'call' && (part.name === '' ? mathArgs(part.args) : isMath(part));
}

/** A slot in a grammar: whether one part fits it. */
type Slot = (part: Part | undefined) => boolean;

const within = (value: number, min: number, max: number) => value >= min && value <= max;

const number = (min = -Infinity, max = Infinity): Slot => (part) => {
  const n = numeric(part);
  return n ? n.unit === '' && within(n.value, min, max) : isMath(part);
};
const integer = (min = -Infinity): Slot => (part) => {
  const n = numeric(part);
  return n ? n.unit === '' && Number.isInteger(n.value) && n.value >= min : isMath(part);
};
const percentage = (min = -Infinity, max = Infinity): Slot => (part) => {
  const n = numeric(part);
  return n ? n.unit === '%' && within(n.value, min, max) : isMath(part);
};
/** A length, or 0 without a unit. */
const length = (min = -Infinity): Slot => (part) => {
  const n = numeric(part);
  return n ? (LENGTH_UNITS.has(n.unit) || (n.unit === '' && n.value === 0)) && n.value >= min : isMath(part);
};
const lengthPercentage = (min = -Infinity): Slot => either(length(min), percentage(min));
/** An angle, or 0 without a unit. */
const angle: Slot = (part) => {
  const n = numeric(part);
  return n ? ANGLE_UNITS.has(n.unit) || (n.unit === '' && n.value === 0) : isMath(part);
};
const keyword = (...words: string[]): Slot => {
  const set = new Set(words);
  return (part) => part?.kind === 'word' && set.has(part.text);
};
function either(...slots: Slot[]): Slot {
  return (part) => slots.some((slot) => slot(part));
}

const NAMED_COLORS = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue
blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan
darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey
dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey
honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral
lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue
lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine
mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred
midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple
red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray
slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen
transparent currentcolor canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field
fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext`.split(/\s+/));
const COLOR_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark']);
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/;

/**
 * A colour: a hex code, a named or system colour, or a colour function. A function's arguments are
 * only checked to be numbers, colours, `/`, and the keywords relative and mixed colours use (`from`,
 * `in srgb`, channel names): the point is to catch a length or a typo where a colour belongs.
 */
const color: Slot = (part) => {
  if (part?.kind === 'word') return HEX_COLOR.test(part.text) || NAMED_COLORS.has(part.text);
  if (part?.kind !== 'call' || !COLOR_FUNCTIONS.has(part.name)) return false;
  return part.args.every((arg) => arg.length > 0 && arg.every(colorArgument));
};

/** A word, colour or math in a colour function; math may use the channel names of a relative colour (`h + 180`). */
function colorArgument(part: Part): boolean {
  if (part.kind === 'slash') return true;
  if (part.kind === 'word') return /^[a-z0-9#.%+*-]+$/.test(part.text);
  return color(part) || (part.kind === 'call' && (MATH_FUNCTIONS.has(part.name) || part.name === '') && part.args.every((arg) => arg.length > 0 && arg.every(colorArgument)));
}

/** 1 to `max` parts, each fitting `slot`. */
const some = (slot: Slot, max: number, min = 1) => (parts: Part[]) =>
  within(parts.length, min, max) && parts.every(slot);
/** Exactly one part, fitting `slot`. */
const one = (slot: Slot) => some(slot, 1);
/** A call to one of `fns` (name -> how its arguments must look), or `none`, as one space-separated list. */
const functionList = (fns: Record<string, (args: Part[][]) => boolean>) => (parts: Part[]) =>
  (parts.length === 1 && keyword('none')(parts[0])) ||
  (parts.length > 0 && parts.every((part) => part.kind === 'call' && Object.hasOwn(fns, part.name) && fns[part.name]!(part.args)));
/** Comma-separated arguments: between `min` and `max` of them, each a single part fitting `slot`. */
const args = (slot: Slot, min: number, max = min) => (list: Part[][]) =>
  (list.length === 1 && list[0]!.length === 0 ? 0 : list.length) >= min &&
  list.length <= max &&
  list.every((arg) => arg.length === 0 ? min === 0 : arg.length === 1 && slot(arg[0]));

/** One shadow: optional `inset`, two to four lengths (the blur not negative; the spread may be), an optional colour. */
function isShadow(parts: Part[], allowInset: boolean): boolean {
  let insets = 0;
  let colors = 0;
  const lengths: Part[] = [];
  let lengthsDone = false;
  for (const part of parts) {
    if (allowInset && keyword('inset')(part)) insets += 1;
    else if (color(part)) colors += 1;
    else if (length()(part) && !lengthsDone) lengths.push(part);
    else return false;
    // The lengths must be next to each other: `2px red 3px` is not a shadow.
    if (lengths.length > 0 && !length()(part)) lengthsDone = true;
  }
  return insets <= 1 && colors <= 1 && within(lengths.length, 2, allowInset ? 4 : 3) && (lengths.length < 3 || length(0)(lengths[2]));
}

/** Comma-separated groups of parts, each fitting `group`, or `none` alone. */
const commaList = (group: (parts: Part[]) => boolean) => (parts: Part[]) =>
  (parts.length === 1 && keyword('none')(parts[0])) || splitArgs(parts).every((item) => item.length > 0 && group(item));

const transformFunctions: Record<string, (list: Part[][]) => boolean> = {
  matrix: args(number(), 6),
  matrix3d: args(number(), 16),
  translate: args(lengthPercentage(), 1, 2),
  translatex: args(lengthPercentage(), 1),
  translatey: args(lengthPercentage(), 1),
  translatez: args(length(), 1),
  translate3d: (list) => list.length === 3 && args(lengthPercentage(), 2)(list.slice(0, 2)) && args(length(), 1)(list.slice(2)),
  scale: args(either(number(), percentage()), 1, 2),
  scalex: args(either(number(), percentage()), 1),
  scaley: args(either(number(), percentage()), 1),
  scalez: args(either(number(), percentage()), 1),
  scale3d: args(either(number(), percentage()), 3),
  rotate: args(angle, 1),
  rotatex: args(angle, 1),
  rotatey: args(angle, 1),
  rotatez: args(angle, 1),
  rotate3d: (list) => list.length === 4 && args(number(), 3)(list.slice(0, 3)) && args(angle, 1)(list.slice(3)),
  skew: args(angle, 1, 2),
  skewx: args(angle, 1),
  skewy: args(angle, 1),
  perspective: args(either(length(0), keyword('none')), 1),
};

const amount = either(number(0), percentage(0));
const filterFunctions: Record<string, (list: Part[][]) => boolean> = {
  blur: args(length(0), 0, 1),
  brightness: args(amount, 0, 1),
  contrast: args(amount, 0, 1),
  grayscale: args(amount, 0, 1),
  invert: args(amount, 0, 1),
  opacity: args(amount, 0, 1),
  saturate: args(amount, 0, 1),
  sepia: args(amount, 0, 1),
  'hue-rotate': args(angle, 0, 1),
  'drop-shadow': (list) => list.length === 1 && isShadow(list[0]!, false),
};

/** `rotate`: an angle, an axis keyword and an angle, or an axis vector and an angle. */
function isRotate(parts: Part[]): boolean {
  if (parts.length === 1) return keyword('none')(parts[0]) || angle(parts[0]);
  if (parts.length === 2) return parts.some(keyword('x', 'y', 'z')) && parts.some(angle);
  return parts.length === 4 && parts.slice(0, 3).every(number()) && angle(parts[3]);
}

/** `<width> <style> <color>` in any order, each at most once: the border and outline shorthands. */
const strokeShorthand = (styles: Slot) => (parts: Part[]) => {
  const slots = [either(length(0), keyword('thin', 'medium', 'thick')), styles, color];
  const used = slots.map(() => false);
  return within(parts.length, 1, 3) && parts.every((part) => {
    const index = slots.findIndex((slot, i) => !used[i] && slot(part));
    if (index < 0) return false;
    used[index] = true;
    return true;
  });
};

const BORDER_STYLE = keyword('none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset');
const BORDER_WIDTH = either(length(0), keyword('thin', 'medium', 'thick'));
const SIZE_KEYWORDS = ['min-content', 'max-content', 'fit-content', 'stretch', '-webkit-fill-available', '-moz-available'];
const fitContent: Slot = (part) => part?.kind === 'call' && part.name === 'fit-content' && args(lengthPercentage(0), 1)(part.args);
const size = (...extra: string[]) => either(lengthPercentage(0), keyword(...SIZE_KEYWORDS, ...extra), fitContent);
const margin = either(lengthPercentage(), keyword('auto'));
const padding = lengthPercentage(0);
const radius = (parts: Part[]) => {
  const slash = parts.findIndex((part) => part.kind === 'slash');
  if (slash < 0) return some(lengthPercentage(0), 4)(parts);
  return some(lengthPercentage(0), 4)(parts.slice(0, slash)) && some(lengthPercentage(0), 4)(parts.slice(slash + 1));
};
// Any number: CSS clamps opacity to 0-1 when it computes it, and a keyframe may overshoot on purpose.
const opacity = one(either(number(), percentage()));
const colorOr = (...words: string[]) => one(either(color, keyword(...words)));

interface Grammar {
  /** What the property takes, for the warning: "a number from 0 to 1, or a percentage". */
  expects: string;
  matches: (parts: Part[]) => boolean;
}

const g = (expects: string, matches: (parts: Part[]) => boolean): Grammar => ({ expects, matches });

const COLOR = g('a colour, like #336699, rgb(0 0 0 / 50%) or a colour name', one(color));
const SIZE = g('a length or percentage (not negative), or auto, min-content, max-content or fit-content', one(size('auto')));
const MAX_SIZE = g('a length or percentage (not negative), or none, min-content, max-content or fit-content', one(size('none')));
const OFFSET = g('a length, a percentage or auto', one(margin));
const MARGIN = g('one to four lengths, percentages or auto', some(margin, 4));
const MARGIN_SIDE = g('a length, a percentage or auto', one(margin));
const MARGIN_AXIS = g('one or two lengths, percentages or auto', some(margin, 2));
const PADDING = g('one to four lengths or percentages, none negative', some(padding, 4));
const PADDING_SIDE = g('a length or percentage, not negative', one(padding));
const PADDING_AXIS = g('one or two lengths or percentages, none negative', some(padding, 2));
const GAP = g('a length or percentage (not negative), or normal', one(either(padding, keyword('normal'))));
const CORNER = g('one or two lengths or percentages, none negative', some(lengthPercentage(0), 2));
const BORDER_SIDE_WIDTH = g('a length (not negative), or thin, medium or thick', one(BORDER_WIDTH));
const BORDER = g('a width, a line style and a colour, like 1px solid #ccc', strokeShorthand(BORDER_STYLE));
const TRANSFORM = g('none, or transform functions like translateX(10px) rotate(45deg)', functionList(transformFunctions));
const OVERFLOW = keyword('visible', 'hidden', 'clip', 'scroll', 'auto');

const GRAMMARS: ReadonlyMap<string, Grammar> = new Map<string, Grammar>([
  ['opacity', g('a number (0 to 1) or a percentage', opacity)],
  ['fill-opacity', g('a number (0 to 1) or a percentage', opacity)],
  ['stroke-opacity', g('a number (0 to 1) or a percentage', opacity)],
  ['z-index', g('a whole number, or auto', one(either(integer(), keyword('auto'))))],
  ['order', g('a whole number', one(integer()))],
  ['flex-grow', g('a number of at least 0', one(number(0)))],
  ['flex-shrink', g('a number of at least 0', one(number(0)))],
  ['flex-basis', g('a length or percentage (not negative), or auto, content or a size keyword', one(size('auto', 'content')))],
  ['flex', g('none, auto, or a grow factor, a shrink factor and a basis', (parts) =>
    (parts.length === 1 && either(keyword('none', 'auto'), number(0), size('auto', 'content'))(parts[0])) ||
    (parts.length === 2 && number(0)(parts[0]) && either(number(0), size('auto', 'content'))(parts[1])) ||
    (parts.length === 3 && number(0)(parts[0]) && number(0)(parts[1]) && size('auto', 'content')(parts[2])))],
  ['aspect-ratio', g('auto, or a ratio like 16 / 9', (parts) => {
    const ratio = parts.filter((part) => !keyword('auto')(part));
    if (parts.length - ratio.length > 1) return false;
    return (ratio.length === 0 && parts.length === 1) || (ratio.length === 1 && number(0)(ratio[0])) ||
      (ratio.length === 3 && number(0)(ratio[0]) && ratio[1]!.kind === 'slash' && number(0)(ratio[2]));
  })],

  ['color', COLOR],
  ['background-color', COLOR],
  ['border-color', g('one to four colours', some(color, 4))],
  ['border-top-color', COLOR],
  ['border-right-color', COLOR],
  ['border-bottom-color', COLOR],
  ['border-left-color', COLOR],
  ['outline-color', g('a colour, or auto', colorOr('auto'))],
  ['text-decoration-color', COLOR],
  ['caret-color', g('a colour, or auto', colorOr('auto'))],
  ['accent-color', g('a colour, or auto', colorOr('auto'))],
  ['fill', g('a colour, or none', colorOr('none', 'context-fill', 'context-stroke'))],
  ['stroke', g('a colour, or none', colorOr('none', 'context-fill', 'context-stroke'))],

  ['width', SIZE], ['height', SIZE], ['inline-size', SIZE], ['block-size', SIZE],
  ['min-width', SIZE], ['min-height', SIZE], ['min-inline-size', SIZE], ['min-block-size', SIZE],
  ['max-width', MAX_SIZE], ['max-height', MAX_SIZE], ['max-inline-size', MAX_SIZE], ['max-block-size', MAX_SIZE],
  ['top', OFFSET], ['right', OFFSET], ['bottom', OFFSET], ['left', OFFSET],
  ['inset', g('one to four lengths, percentages or auto', some(margin, 4))],
  ['margin', MARGIN],
  ...['top', 'right', 'bottom', 'left', 'inline-start', 'inline-end', 'block-start', 'block-end']
    .flatMap((side) => [[`margin-${side}`, MARGIN_SIDE], [`padding-${side}`, PADDING_SIDE]] as const),
  ['margin-inline', MARGIN_AXIS], ['margin-block', MARGIN_AXIS],
  ['padding', PADDING], ['padding-inline', PADDING_AXIS], ['padding-block', PADDING_AXIS],
  ['gap', g('one or two lengths or percentages (not negative), or normal', some(either(padding, keyword('normal')), 2))],
  ['row-gap', GAP], ['column-gap', GAP],

  ['font-size', g('a length or percentage (not negative), or a size keyword like large', one(either(
    lengthPercentage(0),
    keyword('xx-small', 'x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large', 'smaller', 'larger', 'math'),
  )))],
  ['font-weight', g('a number from 1 to 1000, or normal, bold, bolder or lighter', one(either(number(1, 1000), keyword('normal', 'bold', 'bolder', 'lighter'))))],
  ['line-height', g('a number, length or percentage (not negative), or normal', one(either(number(0), lengthPercentage(0), keyword('normal'))))],
  ['letter-spacing', g('a length, or normal', one(either(lengthPercentage(), keyword('normal'))))],
  ['word-spacing', g('a length, or normal', one(either(lengthPercentage(), keyword('normal'))))],
  ['text-indent', g('a length or percentage', (parts) => parts.filter(lengthPercentage()).length === 1 && parts.every(either(lengthPercentage(), keyword('hanging', 'each-line'))))],
  ['font-style', g('normal, italic, or oblique with an optional angle', (parts) =>
    (parts.length === 1 && keyword('normal', 'italic', 'oblique')(parts[0])) || (parts.length === 2 && keyword('oblique')(parts[0]) && angle(parts[1])))],
  ['text-align', g('left, right, center, justify, start or end', one(keyword('left', 'right', 'center', 'justify', 'start', 'end', 'match-parent', 'justify-all')))],
  ['text-transform', g('none, uppercase, lowercase or capitalize', one(keyword('none', 'uppercase', 'lowercase', 'capitalize', 'full-width', 'full-size-kana')))],

  ['border-radius', g('one to four lengths or percentages (none negative), optionally / one to four more', radius)],
  ['border-top-left-radius', CORNER], ['border-top-right-radius', CORNER],
  ['border-bottom-left-radius', CORNER], ['border-bottom-right-radius', CORNER],
  ['border-start-start-radius', CORNER], ['border-start-end-radius', CORNER],
  ['border-end-start-radius', CORNER], ['border-end-end-radius', CORNER],
  ['border-width', g('one to four lengths (not negative), or thin, medium or thick', some(BORDER_WIDTH, 4))],
  ['border-top-width', BORDER_SIDE_WIDTH], ['border-right-width', BORDER_SIDE_WIDTH],
  ['border-bottom-width', BORDER_SIDE_WIDTH], ['border-left-width', BORDER_SIDE_WIDTH],
  ['outline-width', BORDER_SIDE_WIDTH],
  ['border-style', g('one to four line styles, like solid or dashed', some(BORDER_STYLE, 4))],
  ['outline-style', g('a line style like solid, or auto', one(either(BORDER_STYLE, keyword('auto'))))],
  ['outline-offset', g('a length', one(length()))],
  ['border', BORDER], ['border-top', BORDER], ['border-right', BORDER], ['border-bottom', BORDER], ['border-left', BORDER],
  ['outline', g('a width, a line style and a colour, like 2px solid #333', strokeShorthand(either(BORDER_STYLE, keyword('auto'))))],

  ['box-shadow', g('none, or shadows like 0 2px 8px rgb(0 0 0 / 20%)', commaList((parts) => isShadow(parts, true)))],
  ['text-shadow', g('none, or shadows like 0 1px 2px #000', commaList((parts) => isShadow(parts, false)))],
  ['transform', TRANSFORM],
  ['translate', g('none, or one to three lengths or percentages (the third a length)', (parts) =>
    (parts.length === 1 && keyword('none')(parts[0])) || (some(lengthPercentage(), 2)(parts.slice(0, 2)) && (parts.length < 3 || (parts.length === 3 && length()(parts[2])))))],
  ['scale', g('none, or one to three numbers or percentages', (parts) =>
    (parts.length === 1 && keyword('none')(parts[0])) || some(either(number(), percentage()), 3)(parts))],
  ['rotate', g('none, an angle like 45deg, or an axis and an angle', isRotate)],
  ['filter', g('none, or filter functions like blur(4px) brightness(1.2)', functionList(filterFunctions))],
  ['backdrop-filter', g('none, or filter functions like blur(4px)', functionList(filterFunctions))],

  ['display', g('a display type, like block, flex, grid or none', (parts) =>
    (parts.length === 1 && keyword('none', 'contents', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid', 'flow-root', 'list-item',
      'table', 'inline-table', 'table-row', 'table-cell', 'table-caption', 'table-column', 'table-column-group', 'table-header-group',
      'table-footer-group', 'table-row-group')(parts[0])) ||
    (parts.length === 2 && keyword('block', 'inline', 'run-in')(parts[0]) && keyword('flow', 'flow-root', 'flex', 'grid', 'table')(parts[1])))],
  ['position', g('static, relative, absolute, fixed or sticky', one(keyword('static', 'relative', 'absolute', 'fixed', 'sticky')))],
  ['visibility', g('visible, hidden or collapse', one(keyword('visible', 'hidden', 'collapse')))],
  ['overflow', g('one or two of visible, hidden, clip, scroll or auto', some(OVERFLOW, 2))],
  ['overflow-x', g('visible, hidden, clip, scroll or auto', one(OVERFLOW))],
  ['overflow-y', g('visible, hidden, clip, scroll or auto', one(OVERFLOW))],
  ['object-fit', g('fill, contain, cover, none or scale-down', one(keyword('fill', 'contain', 'cover', 'none', 'scale-down')))],
]);

/** True if some part, at any depth, is a `var()` or `env()` call. */
function defers(parts: readonly Part[]): boolean {
  return parts.some((part) => part.kind === 'call' && (DEFERRED_FUNCTIONS.has(part.name) || part.args.some(defers)));
}

/**
 * Why `value` means nothing for `property` (kebab-case), or null when it fits the property's grammar,
 * the property has none, or the value defers to a variable. `value` must already be a safe CSS value.
 */
export function cssValueProblem(property: string, value: string): string | null {
  const grammar = GRAMMARS.get(property);
  if (!grammar) return null;
  const parts = parseParts(value);
  if (defers(parts)) return null;
  if (parts.length === 1 && parts[0]!.kind === 'word' && GLOBAL_KEYWORDS.has(parts[0].text)) return null;
  if (grammar.matches(parts)) return null;
  return `"${value}" is not a valid ${property}: use ${grammar.expects}`;
}

/** The properties that have a value grammar, for tests and documentation. */
export const PROPERTIES_WITH_GRAMMAR: readonly string[] = [...GRAMMARS.keys()];
