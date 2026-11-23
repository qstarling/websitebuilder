import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';
import type { RenderWarning } from './types';

function md(source: string, basePath = '') {
  const warnings: RenderWarning[] = [];
  const html = renderMarkdown(source, { basePath, warn: (warning) => warnings.push(warning) });
  return { html, warnings };
}

describe('renderMarkdown blocks', () => {
  it('renders headings, paragraphs and rules', () => {
    expect(md('# One\n\n### Three ###\n\nText\nmore\n\n---').html).toBe(
      '<h1>One</h1>\n<h3>Three</h3>\n<p>Text\nmore</p>\n<hr>',
    );
  });

  it('keeps hard breaks from two trailing spaces or a backslash', () => {
    expect(md('a  \nb\\\nc').html).toBe('<p>a<br>\nb<br>\nc</p>');
  });

  it('renders tight and loose lists, nesting, and numbered lists that start elsewhere', () => {
    expect(md('- a\n- b\n  - c').html).toBe('<ul>\n<li>a</li>\n<li>b\n<ul>\n<li>c</li>\n</ul></li>\n</ul>');
    expect(md('- a\n\n- b').html).toBe('<ul>\n<li><p>a</p></li>\n<li><p>b</p></li>\n</ul>');
    expect(md('3. x\n4. y').html).toBe('<ol start="3">\n<li>x</li>\n<li>y</li>\n</ol>');
  });

  it('renders quotes with lazy continuation', () => {
    expect(md('> quoted\nstill quoted\n\nafter').html).toBe('<blockquote>\n<p>quoted\nstill quoted</p>\n</blockquote>\n<p>after</p>');
  });

  it('renders fenced code as escaped text, with a cleaned-up language class', () => {
    expect(md('```js"onload=x\n<b>&</b>\n```').html).toBe('<pre><code class="language-jsonloadx">&lt;b&gt;&amp;&lt;/b&gt;\n</code></pre>');
    expect(md('~~~\nunclosed').html).toBe('<pre><code>unclosed\n</code></pre>');
  });

  it('returns nothing for an empty body', () => {
    expect(md('  \n\n').html).toBe('');
  });

  it('survives deep nesting', () => {
    expect(() => md('>'.repeat(5000) + ' deep')).not.toThrow();
    expect(() => md(Array.from({ length: 300 }, (_, i) => `${'  '.repeat(i)}- x`).join('\n'))).not.toThrow();
  });
});

describe('renderMarkdown inline', () => {
  it('renders emphasis, strong, strike and code', () => {
    expect(md('*a* **b** ***c*** _d_ ~~e~~ `f`').html).toBe(
      '<p><em>a</em> <strong>b</strong> <em><strong>c</strong></em> <em>d</em> <del>e</del> <code>f</code></p>',
    );
  });

  it('leaves underscores inside words and unmatched markers alone', () => {
    expect(md('snake_case_name and 2 * 3 and *open').html).toBe('<p>snake_case_name and 2 * 3 and *open</p>');
  });

  it('honours backslash escapes', () => {
    expect(md('\\*not em\\* \\[x\\](y)').html).toBe('<p>*not em* [x](y)</p>');
  });

  it('renders links, with the base path on root-relative ones', () => {
    expect(md('[About *me*](/about "Who") [ext](https://x.test/a_(b)) <https://auto.test>', '/site').html).toBe(
      '<p><a href="/site/about" title="Who">About <em>me</em></a> <a href="https://x.test/a_(b)">ext</a> <a href="https://auto.test">https://auto.test</a></p>',
    );
  });

  it('renders absolute images and drops others with a warning', () => {
    const { html, warnings } = md('![A *cat*](https://img.test/cat.png) ![local](/cat.png)');
    expect(html).toBe('<p><img src="https://img.test/cat.png" alt="A cat" loading="lazy" decoding="async"> </p>');
    expect(warnings).toEqual([expect.objectContaining({ code: 'invalid-url' })]);
  });
});

describe('renderMarkdown safety', () => {
  it.each([
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '[x](javascript:alert(1))',
    '[x](JaVa\tScRiPt:alert(1))',
    '[x]( javascript:alert(1) )',
    '![x](javascript:alert(1))',
    '![x"onerror="alert(1)](https://ok.test/a.png)',
    '[x](https://ok.test/"onmouseover="alert(1))',
    '`</code><script>`',
    '<javascript:alert(1)>',
  ])('never emits markup from %s', (source) => {
    const { html } = md(source);
    // Every tag is one the renderer writes, with quoted attributes it chose, and no URL runs script.
    const tags = html.match(/<[^>]*>/g) ?? [];
    for (const element of tags) {
      expect(element).toMatch(/^<\/?(p|a|img|em|strong|del|code|pre|br)((?: (?:href|src|alt|title|loading|decoding|class)="[^"<>]*")*)>$/);
      expect(element).not.toMatch(/(?:href|src)="\s*javascript:/i);
    }
    expect(html.replace(/<[^>]*>/g, '')).not.toMatch(/[<>"]/);
  });

  it('keeps the text of a link it drops and says why', () => {
    const { html, warnings } = md('[click](javascript:alert(1))');
    expect(html).toBe('<p>click</p>');
    expect(warnings[0]?.code).toBe('invalid-url');
  });
});
