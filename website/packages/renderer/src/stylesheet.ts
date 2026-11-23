/**
 * Collects rules by breakpoint and prints them mobile-first: base rules, then each
 * breakpoint in ascending width. Later rules win at equal specificity, so a
 * wider breakpoint overrides a narrower one without any extra bookkeeping.
 */

export class Stylesheet {
  private readonly byWidth = new Map<number, string[]>();

  /** Adds `selector { declarations }` at `minWidth` (0 for always). Does nothing if there are no declarations. */
  add(minWidth: number, selector: string, declarations: readonly string[]): void {
    if (declarations.length === 0) return;
    const rule = `${selector} { ${declarations.join('; ')}; }`;
    const rules = this.byWidth.get(minWidth);
    if (rules) rules.push(rule);
    else this.byWidth.set(minWidth, [rule]);
  }

  toCss(mode: 'media' | 'container'): string {
    const widths = [...this.byWidth.keys()].sort((a, b) => a - b);
    const blocks: string[] = [];
    for (const width of widths) {
      const rules = this.byWidth.get(width) ?? [];
      if (width === 0) blocks.push(...rules);
      else {
        const query = mode === 'container' ? '@container' : '@media';
        blocks.push(`${query} (min-width: ${width}px) {\n${rules.map((rule) => `  ${rule}`).join('\n')}\n}`);
      }
    }
    return blocks.join('\n');
  }
}
