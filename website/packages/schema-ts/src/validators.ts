/**
 * Runtime validation built from the generated, embedded schemas. No filesystem
 * access, so this works in Node and in the browser.
 */

import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { allSchemas } from './generated/schemas.js';
import { SCHEMA_REGISTRY, type SchemaName } from './registry.js';

// ajv and ajv-formats are CommonJS with a `default` export; depending on the
// bundler/runtime the default import is either the function or the module.
const AjvClass = ((Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv) as typeof Ajv;
const applyFormats = ((addFormats as unknown as { default?: typeof addFormats }).default ??
  addFormats) as typeof addFormats;

/** The CSS named colors (CSS Color Level 4), plus `transparent` and `currentcolor`. */
const NAMED_COLORS: ReadonlySet<string> = new Set(
  (
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue ' +
    'blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk ' +
    'crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki ' +
    'darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen ' +
    'darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue ' +
    'dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite ' +
    'gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
    'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan ' +
    'lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen ' +
    'lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen ' +
    'magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen ' +
    'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream ' +
    'mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid ' +
    'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum ' +
    'powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
    'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen ' +
    'steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow ' +
    'yellowgreen transparent currentcolor'
  ).split(' '),
);

/** `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`. */
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** A color function with a plain argument list: no nested functions such as `var()`. */
const COLOR_FUNCTION = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(([^()]*)\)$/i;

/** One argument: a number with an optional percent or angle unit, or `none`. */
const COLOR_ARGUMENT = /^(?:[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:%|deg|grad|rad|turn)?|none)$/i;

function isColorFunction(value: string): boolean {
  const match = COLOR_FUNCTION.exec(value);
  if (!match) return false;
  // Legacy syntax separates with commas, modern syntax with spaces and an optional `/ alpha`.
  const body = match[2].trim();
  const [channels, alpha, ...extra] = body.split('/');
  if (extra.length > 0) return false;
  const parts = channels.includes(',')
    ? channels.split(',').map((part) => part.trim())
    : channels.trim().split(/\s+/);
  if (alpha !== undefined) {
    if (channels.includes(',')) return false;
    parts.push(alpha.trim());
  }
  if (parts.length < 3 || parts.length > 4) return false;
  return parts.every((part) => COLOR_ARGUMENT.test(part));
}

/**
 * CSS color: a hex color, a color function (`rgb()`, `hsl()`, `oklch()` and
 * friends) with 3 or 4 plain arguments, or a CSS named color such as `red` or
 * `transparent`. Anything else, including `var()` and made-up names, is rejected.
 */
export function isCssColor(value: string): boolean {
  if (typeof value !== 'string') return false;
  return HEX_COLOR.test(value) || NAMED_COLORS.has(value.toLowerCase()) || isColorFunction(value);
}

export type ValidationError = ErrorObject;

/** Validates JSON documents against the registered schemas. */
export class SchemaValidator {
  private readonly ajv: Ajv;
  private readonly ids = new Map<SchemaName, string>();

  constructor() {
    this.ajv = new AjvClass({ allErrors: true, strict: false });
    applyFormats(this.ajv);
    this.ajv.addFormat('color', { type: 'string', validate: isCssColor });

    // Schemas reference each other by `$id`, so register all of them up front.
    for (const schema of allSchemas) {
      this.ajv.addSchema(schema);
    }
    for (const entry of SCHEMA_REGISTRY) {
      this.ids.set(entry.name, entry.file);
    }
  }

  private compiled(schemaName: SchemaName, def?: string): ValidateFunction {
    const id = this.ids.get(schemaName);
    if (!id) {
      throw new Error(`Schema "${schemaName}" not found. Available schemas: ${this.getSchemas().join(', ')}`);
    }
    const ref = def ? `${id}#/$defs/${def}` : id;
    const validate = this.ajv.getSchema(ref);
    if (!validate) {
      throw new Error(def ? `Definition "${def}" not found in schema "${schemaName}".` : `Schema "${schemaName}" failed to compile.`);
    }
    return validate;
  }

  /** Validate a document against a schema. */
  validate(document: unknown, schemaName: SchemaName): boolean {
    return this.compiled(schemaName)(document) as boolean;
  }

  /** Validate a document against one `$defs` entry of a schema, e.g. `Page`. */
  validateDef(document: unknown, schemaName: SchemaName, def: string): boolean {
    return this.compiled(schemaName, def)(document) as boolean;
  }

  /** Validate and return the errors (empty array if valid). */
  validateAndGetErrors(document: unknown, schemaName: SchemaName, def?: string): ValidationError[] {
    const validate = this.compiled(schemaName, def);
    validate(document);
    return validate.errors ? [...validate.errors] : [];
  }

  /** A reusable validation function for a schema. */
  getValidator(schemaName: SchemaName): (document: unknown) => boolean {
    const validate = this.compiled(schemaName);
    return (document: unknown) => validate(document) as boolean;
  }

  hasSchema(schemaName: string): schemaName is SchemaName {
    return this.ids.has(schemaName as SchemaName);
  }

  getSchemas(): SchemaName[] {
    return [...this.ids.keys()];
  }
}

/** Create a validator with all schemas registered. */
export function createValidator(): SchemaValidator {
  return new SchemaValidator();
}
