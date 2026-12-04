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
    // And the text between those tags is escaped: no `<`, `>` or `"` of its own.
    for (const text of html.split(/<[^>]*>/)) expect(text).not.toMatch(/[<>"]/);
    expect(html).not.toMatch(/<script/i);
  });

  it('keeps the text of a link it drops and says why', () => {
    const { html, warnings } = md('[click](javascript:alert(1))');
    expect(html).toBe('<p>click</p>');
    expect(warnings[0]?.code).toBe('invalid-url');
  });
});

describe('renderMarkdown inline nesting', () => {
  it('matches emphasis like CommonMark, nested and partly used runs included', () => {
    expect(md('*a **b** c* **a *b*** ***a** b*').html).toBe(
      '<p><em>a <strong>b</strong> c</em> <strong>a <em>b</em></strong> <em><strong>a</strong> b</em></p>',
    );
    expect(md('**a**b x ~~y~~ ~z~ ~~~w~~~ é*a*é').html).toBe('<p><strong>a</strong>b x <del>y</del> ~z~ ~~~w~~~ é<em>a</em>é</p>');
  });

  it('keeps emphasis inside a link from matching a marker outside it', () => {
    expect(md('[x *y](/z) w*').html).toBe('<p><a href="/z">x *y</a> w*</p>');
    expect(md('*[a*](/b)').html).toBe('<p>*<a href="/b">a*</a></p>');
  });

  it('lets the inner link win and never nests links', () => {
    expect(md('[a [b](/c) d](/e)').html).toBe('<p>[a <a href="/c">b</a> d](/e)</p>');
    expect(md('[a <https://x.test> b](/c)').html).toBe('<p><a href="/c">a https://x.test b</a></p>');
  });

  it('allows an image inside a link, and takes alt text from nested images', () => {
    expect(md('[![badge](https://i.test/b.svg)](/x)').html).toBe(
      '<p><a href="/x"><img src="https://i.test/b.svg" alt="badge" loading="lazy" decoding="async"></a></p>',
    );
    expect(md('![a ![b](https://i.test/b.png)](https://i.test/a.png)').html).toBe(
      '<p><img src="https://i.test/a.png" alt="a b" loading="lazy" decoding="async"></p>',
    );
  });

  it('closes a code span only with a run of the same length', () => {
    expect(md('``a ` b`` [`]`](/x)').html).toBe('<p><code>a ` b</code> <a href="/x"><code>]</code></a></p>');
    expect(md('a `` b').html).toBe('<p>a `` b</p>');
    expect(md('\\``x`').html).toBe('<p>`<code>x</code></p>');
  });

  it('strips optional closing hashes from headings', () => {
    expect(md('# a #\n\n## #\n\n#5').html).toBe('<h1>a</h1>\n<h2></h2>\n<p>#5</p>');
  });
});

describe('renderMarkdown performance (M3)', () => {
  // Each of these took seconds or more when every unmatched marker scanned to the end of the
  // paragraph (60 KB of `*a ` took 30 s). Now each is linear: well under the budget below.
  const SIZE = 100_000;
  const inputs: Record<string, string> = {
    'unmatched [': '['.repeat(SIZE),
    'unmatched *': '*a '.repeat(SIZE / 3),
    'unmatched _': '_a '.repeat(SIZE / 3),
    'closers only': 'a* '.repeat(SIZE / 3),
    'nested (': '[](' .repeat(SIZE / 3),
    'unclosed <': '[](<'.repeat(SIZE / 4),
    'backtick runs': '`` ` '.repeat(SIZE / 5),
    'autolink starts': '<https://a'.repeat(SIZE / 10),
    'links after openers': '['.repeat(SIZE / 2) + '[a](/b)'.repeat(SIZE / 14),
    'links after image openers': '!['.repeat(SIZE / 4) + '[a](/b)'.repeat(SIZE / 14),
    'unclosed titles': '[](x "'.repeat(SIZE / 6),
    'heading of spaces': `# a${' '.repeat(SIZE)}b`,
    'trailing spaces': `a${' '.repeat(SIZE)}b\nc`,
  };

  // CPU time rather than wall time: on a busy machine the test can wait seconds for a core, which says nothing
  // about the parser. A quadratic regression costs CPU and still fails.
  const cpuMs = () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  };

  it.each(Object.entries(inputs))('renders 100 KB of %s quickly', (_name, source) => {
    const start = cpuMs();
    md(source);
    // These take a few tens of milliseconds.
    expect(cpuMs() - start).toBeLessThan(1500);
  });
});
