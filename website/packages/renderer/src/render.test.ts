import { describe, expect, it } from 'vitest';
import type { Node } from '@portfolio-blog/schema-ts';
import { MAX_RENDERED_NODES, pagesOverNodeBudget, renderHtmlDocument, renderPage, renderedNodeCount } from './index.js';
import { count, makeDoc, node } from './test/fixtures.js';
import rotationFixture from './test/vector-rotation.json';

const codes = (warnings: { code: string }[]) => warnings.map((w) => w.code);

/**
 * Every attribute name on every tag. Quoted values are removed first, so text inside a value
 * (which is escaped and therefore inert) is not mistaken for an attribute.
 */
function attributeNames(html: string): string[] {
  const names: string[] = [];
  for (const [tagText] of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    const withoutValues = tagText.replace(/"[^"]*"/g, '""');
    for (const [, name] of withoutValues.matchAll(/\s([^\s=<>/"']+)/g)) names.push((name ?? '').toLowerCase());
  }
  return names;
}
const rect = (breakpoint: string, x: number, y: number, width: number, height: number) => ({ breakpoint, x, y, width, height });

describe('renderPage: structure', () => {
  it('renders the page as a <main> holding its nodes', () => {
    const { html, warnings } = renderPage(
      makeDoc([node('title', 'heading', 'home', { properties: { text: 'Hello' } })]),
      'home',
    );
    expect(html).toBe(
      '<main data-page-id="home" class="pb-page"><h2 data-node-id="title" class="pb-node pb-heading">Hello</h2></main>',
    );
    expect(warnings).toEqual([]);
  });

  it('nests children under their parents', () => {
    const { html } = renderPage(
      makeDoc([
        node('hero', 'section'),
        node('card', 'container', 'hero'),
        node('copy', 'text', 'card', { properties: { text: 'Deep' } }),
      ]),
      'home',
    );
    expect(html).toContain('<section data-node-id="hero" class="pb-node pb-section"><div data-node-id="card" class="pb-node pb-container"><p data-node-id="copy" class="pb-node pb-text">Deep</p></div></section>');
  });

  it('orders siblings by `order`, then id, with unordered nodes last', () => {
    const { html } = renderPage(
      makeDoc([
        node('z-last', 'text', 'home'),
        node('b', 'text', 'home', { order: 1 }),
        node('a2', 'text', 'home', { order: 1 }),
        node('first', 'text', 'home', { order: 0 }),
      ]),
      'home',
    );
    const ids = [...html.matchAll(/data-node-id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['first', 'a2', 'b', 'z-last']);
  });

  it('renders only the requested page, and ignores detached nodes', () => {
    const doc = makeDoc([node('on-home', 'text', 'home'), node('on-about', 'text', 'about'), node('loose', 'text', null)], {
      pages: { home: { id: 'home', route: '/', title: 'Home' }, about: { id: 'about', route: '/about', title: 'About' } },
    });
    const home = renderPage(doc, 'home').html;
    expect(home).toContain('on-home');
    expect(home).not.toContain('on-about');
    expect(home).not.toContain('loose');
    expect(renderPage(doc, 'about').html).toContain('on-about');
  });

  it('is deterministic: output does not depend on object key order', () => {
    const nodes = [
      node('a', 'section', 'home', { order: 0, style: { padding: 'md' } }),
      node('b', 'text', 'a', { order: 0, properties: { text: 'x' }, layout: [rect('base', 0, 0, 10, 10)] }),
      node('c', 'text', 'home', { order: 1 }),
    ];
    const forward = renderPage(makeDoc(nodes), 'home');
    const reversed = renderPage(makeDoc([...nodes].reverse()), 'home');
    expect(reversed).toEqual(forward);
  });
});

describe('renderPage: node types', () => {
  const html = (n: Node, overrides = {}) => renderPage(makeDoc([n], overrides), 'home').html;

  it('clamps heading levels to 1-6 and defaults to 2', () => {
    expect(html(node('h', 'heading', 'home', { properties: { text: 'x', level: 1 } }))).toContain('<h1 ');
    expect(html(node('h', 'heading', 'home', { properties: { text: 'x', level: 6 } }))).toContain('<h6 ');
    for (const level of [0, 7, 2.5, '3', null]) {
      expect(html(node('h', 'heading', 'home', { properties: { text: 'x', level } }))).toContain('<h2 ');
    }
  });

  it('turns newlines in text into <br>', () => {
    expect(html(node('t', 'text', 'home', { properties: { text: 'a\nb\r\nc' } }))).toContain('a<br>b<br>c');
  });

  it('renders an empty image as a placeholder, and a real one as <img>', () => {
    expect(html(node('i', 'image'))).toContain('<div data-node-id="i" class="pb-node pb-image" data-empty="" role="img" aria-label=""></div>');
    const img = html(node('i', 'image', 'home', { properties: { src: '/a.png', alt: 'A "quote"' } }));
    expect(img).toContain('<img data-node-id="i" class="pb-node pb-image" src="/a.png" alt="A &quot;quote&quot;" loading="lazy" decoding="async">');
  });

  it('resolves an image through its asset', () => {
    const doc = makeDoc([node('i', 'image', 'home', { properties: { assetId: 'hero-img', alt: 'Hero' } })], {
      assets: { 'hero-img': { id: 'hero-img', type: 'image', url: 'https://cdn.example.com/hero.webp' } },
    });
    expect(renderPage(doc, 'home').html).toContain('src="https://cdn.example.com/hero.webp"');
  });

  it('warns about a missing asset and renders the placeholder', () => {
    const result = renderPage(makeDoc([node('i', 'image', 'home', { properties: { assetId: 'nope' } })]), 'home');
    expect(codes(result.warnings)).toEqual(['invalid-node']);
    expect(result.html).toContain('data-empty');
  });

  it('drops an image URL with a disallowed scheme', () => {
    const result = renderPage(makeDoc([node('i', 'image', 'home', { properties: { src: 'javascript:alert(1)' } })]), 'home');
    expect(result.html).not.toContain('javascript');
    expect(codes(result.warnings)).toEqual(['invalid-url']);
  });

  it('renders a button as a link when it has a safe href, otherwise as a <button>', () => {
    expect(html(node('b', 'button', 'home', { properties: { label: 'Work', href: '/work' } }))).toContain('<a data-node-id="b" class="pb-node pb-button" href="/work">Work</a>');
    expect(html(node('b', 'button', 'home', { properties: { label: 'Go' } }))).toContain('<button data-node-id="b" class="pb-node pb-button" type="button">Go</button>');
    const bad = renderPage(makeDoc([node('b', 'button', 'home', { properties: { label: 'Go', href: 'javascript:alert(1)' } })]), 'home');
    expect(bad.html).toContain('<button ');
    expect(bad.html).not.toContain('javascript');
    expect(codes(bad.warnings)).toEqual(['invalid-url']);
  });

  it('draws vector shapes', () => {
    const result = renderPage(
      makeDoc([
        node('v', 'vector', 'home', {
          properties: {
            viewBox: '0 0 200 100',
            label: 'Logo',
            shapes: [
              { id: 's1', type: 'rect', x: 1, y: 2, width: 30, height: 40, rx: 4, fill: '#f00' },
              { id: 's2', type: 'ellipse', cx: 50, cy: 50, radius: 10, stroke: '#000', strokeWidth: 2 },
              { id: 's3', type: 'line', points: [[0, 0], [10, 10]] },
              { id: 's4', type: 'polygon', points: [[0, 0], [10, 0], [5, 8]] },
              { id: 's5', type: 'path', d: 'M0 0 L10 10 C 1 2, 3 4, 5 6 Z' },
            ],
          },
        }),
      ]),
      'home',
    );
    expect(result.warnings).toEqual([]);
    expect(result.html).toContain('viewBox="0 0 200 100"');
    expect(result.html).toContain('<rect x="1" y="2" width="30" height="40" rx="4" fill="#f00"></rect>');
    expect(result.html).toContain('<ellipse cx="50" cy="50" rx="10" ry="10" stroke="#000" stroke-width="2"></ellipse>');
    expect(result.html).toContain('<line x1="0" y1="0" x2="10" y2="10"></line>');
    expect(result.html).toContain('<polygon points="0,0 10,0 5,8"></polygon>');
    expect(result.html).toContain('<path d="M0 0 L10 10 C 1 2, 3 4, 5 6 Z"></path>');
  });

  it('skips malformed vector shapes and falls back to a default viewBox', () => {
    const result = renderPage(
      makeDoc([
        node('v', 'vector', 'home', {
          properties: {
            viewBox: '0 0 <script>',
            shapes: [
              null,
              { id: 'a', type: 'star' },
              { id: 'b', type: 'path', d: 'M0 0 <script>alert(1)</script>' },
              { id: 'c', type: 'line', points: [[0, 0]] },
              { id: 'd', type: 'polygon', points: [[0, 0], [1, 1]] },
              { id: 'e', type: 'rect', width: 5, height: 5, fill: 'url(#x)' },
            ],
          },
        }),
      ]),
      'home',
    );
    expect(result.html).toContain('viewBox="0 0 100 100"');
    expect(result.html).not.toContain('<script');
    expect(result.html).not.toContain('url(');
    expect(codes(result.warnings)).toEqual(['invalid-shape', 'invalid-shape', 'invalid-shape', 'invalid-shape', 'invalid-shape', 'invalid-shape']);
  });

  it('warns when a vector shape fill or stroke is rejected but keeps the shape', () => {
    const result = renderPage(
      makeDoc([
        node('v', 'vector', 'home', {
          properties: {
            shapes: [
              { id: 'ok', type: 'rect', width: 5, height: 5, fill: '#e4522a' },
              { id: 'bad', type: 'rect', x: 10, width: 5, height: 5, fill: 'url(#x)' },
            ],
          },
        }),
      ]),
      'home',
    );
    expect(result.html).toContain('<rect width="5" height="5" fill="#e4522a"></rect>');
    expect(result.html).toContain('<rect x="10" width="5" height="5"></rect>');
    expect(result.html).not.toContain('url(');
    expect(result.warnings).toEqual([
      { code: 'invalid-shape', message: expect.stringContaining('fill'), nodeId: 'v' },
    ]);

    const stroke = renderPage(
      makeDoc([node('v', 'vector', 'home', { properties: { shapes: [{ id: 's', type: 'ellipse', radius: 3, stroke: 'url(#y)' }] } })]),
      'home',
    );
    expect(stroke.html).not.toContain('url(');
    expect(codes(stroke.warnings)).toEqual(['invalid-shape']);
  });

  it('turns rects and ellipses about their centre, as the solver does', () => {
    const shapes = rotationFixture.cases.map((c) => c.shape);
    const result = renderPage(makeDoc([node('v', 'vector', 'home', { properties: { shapes } })]), 'home');
    expect(result.warnings).toEqual([]);
    const transforms = [...result.html.matchAll(/<(?:rect|ellipse)\b[^>]*>/g)].map(([tag]) => /transform="([^"]*)"/.exec(tag)?.[1] ?? null);
    expect(transforms).toEqual(rotationFixture.cases.map((c) => c.transform));
  });

  it('writes any rotation as an angle in (-180, 180], and nothing it cannot write as a number', () => {
    const transforms = (shapes: unknown[]) => {
      const html = renderPage(makeDoc([node('v', 'vector', 'home', { properties: { shapes } })]), 'home').html;
      return [...html.matchAll(/transform="([^"]*)"/g)].map((match) => match[1]);
    };
    const rect = (extra: Record<string, unknown>) => ({ id: 'r', type: 'rect', width: 10, height: 10, ...extra });
    expect(transforms([rect({ rotation: 405 }), rect({ rotation: -190 }), rect({ rotation: 360 })])).toEqual(['rotate(45 5 5)', 'rotate(170 5 5)']);
    expect(transforms([rect({ rotation: 1e308 }), rect({ x: 1e308, rotation: 30 })]).every((t) => !/Infinity|NaN/.test(t ?? ''))).toBe(true);
    expect(transforms([rect({ x: 1e308, rotation: 30 })])).toEqual([]);
  });

  it('never writes a number it cannot format: such a value is dropped, or its shape skipped, with a warning', () => {
    const huge = 1e306;
    const result = renderPage(makeDoc([node('v', 'vector', 'home', { properties: {
      viewBox: `0 0 ${'9'.repeat(400)} 100`,
      shapes: [
        { id: 'r', type: 'rect', x: huge, y: 2, width: 10, height: -huge, rx: Number.POSITIVE_INFINITY, strokeWidth: huge },
        { id: 'e', type: 'ellipse', cx: 5, cy: huge, radius: huge, rotation: 30 },
        { id: 'l', type: 'line', points: [[0, 0], [huge, 1]] },
        { id: 'p', type: 'polygon', points: [[0, 0], [1, 0], [0, -huge]] },
        { id: 'd', type: 'path', d: 'M0 0 L1e999 1' },
        { id: 'ok', type: 'path', d: 'M0 0 L1e3 1.5e-2' },
      ],
    } })]), 'home');
    expect(result.html).not.toMatch(/Infinity|NaN|e\+/);
    expect(result.html).toContain('viewBox="0 0 100 100"');
    expect(result.html).toContain('<rect y="2" width="10"></rect>');
    expect(result.html).toContain('<ellipse cx="5"></ellipse>');
    expect(result.html).toContain('<path d="M0 0 L1e3 1.5e-2"></path>');
    expect(result.html).not.toMatch(/<line|<polygon|1e999/);
    expect(result.warnings.map((w) => w.message)).toEqual([
      "A vector shape's strokeWidth was rejected and dropped.",
      "A vector shape's x was rejected and dropped.",
      "A vector shape's height was rejected and dropped.",
      "A vector shape's rx was rejected and dropped.",
      "A vector shape's radius was rejected and dropped.",
      "A vector shape's cy was rejected and dropped.",
      'A vector shape was skipped: a point is too far out to draw.',
      'A vector shape was skipped: a point is too far out to draw.',
      'A vector shape was skipped: path data has a number too large to draw.',
    ]);
  });

  it('writes fill rules, line caps and joins, and drops unknown ones with a warning', () => {
    const shape = (extra: Record<string, unknown>) => ({ id: 's', type: 'path', d: 'M0 0 L1 1', ...extra });
    const result = renderPage(makeDoc([node('v', 'vector', 'home', { properties: { shapes: [
      shape({ fillRule: 'evenodd', strokeLinecap: 'round', strokeLinejoin: 'bevel' }),
      shape({ fillRule: 'winding', strokeLinecap: 'flat"><script>', strokeLinejoin: 7 }),
      // A rotation on a path is ignored: the editor bakes it into the points.
      shape({ rotation: 45 }),
      { id: 'r', type: 'rect', width: 2, height: 2, rotation: '45' },
    ] } })]), 'home');
    expect(result.html).toContain('<path d="M0 0 L1 1" fill-rule="evenodd" stroke-linecap="round" stroke-linejoin="bevel"></path>');
    expect(result.html).not.toContain('<script');
    expect(result.html).not.toContain('transform=');
    expect(result.warnings.map((w) => w.message)).toEqual([
      "A vector shape's fillRule was rejected and dropped.",
      "A vector shape's strokeLinecap was rejected and dropped.",
      "A vector shape's strokeLinejoin was rejected and dropped.",
      "A vector shape's rotation was rejected and dropped.",
    ]);
  });

  it('renders a 3D model as a figure for its scene (scene.test.ts has the rest)', () => {
    const doc = makeDoc([node('m', 'model3d', 'home', { properties: { sceneId: 'robot', label: 'Robot' } })], {
      scenes: { robot: { id: 'robot', modelAssetId: 'robot-model', camera: { type: 'perspective' } } },
      assets: { 'robot-model': { id: 'robot-model', type: 'model', url: 'https://cdn.example.com/robot.glb' } },
    });
    expect(renderPage(doc, 'home').html).toContain(
      '<figure data-node-id="m" class="pb-node pb-model3d" data-pb-scene="robot" data-pb-model="https://cdn.example.com/robot.glb" aria-label="Robot">',
    );
    const missing = renderPage(makeDoc([node('m', 'model3d', 'home', { properties: { sceneId: 'ghost' } })]), 'home');
    expect(codes(missing.warnings)).toEqual(['missing-scene']);
    expect(missing.html).not.toContain('data-pb-scene');
  });

  it('renders a locked block as its public name only, never its envelope or children', () => {
    const lock = { v: 1, game: 'tictactoe', mode: 'recall', start: '.........:x', salt: 'SALT-MARKER', content: { iv: 'IV', ct: 'CT-MARKER' } };
    const result = renderPage(makeDoc([
      node('l', 'locked', 'home', { properties: { label: 'A <secret>', teaser: 'TEASER-MARKER', lock } }),
      node('child', 'text', 'l', { properties: { text: 'CHILD-MARKER' } }),
    ]), 'home');
    expect(result.html).toContain('<div data-node-id="l" class="pb-node pb-locked" role="group" aria-label="A &lt;secret&gt;" data-nosnippet=""></div>');
    for (const marker of ['SALT-MARKER', 'CT-MARKER', 'TEASER-MARKER', 'CHILD-MARKER']) expect(result.html).not.toContain(marker);
    expect(codes(result.warnings)).toEqual(['ignored-children']);
  });

  it('does not render the children of a leaf at all: no CSS, scene or budget from them, and the walk agrees', () => {
    const doc = makeDoc([
      node('l', 'locked', 'home', { properties: { label: 'Locked' } }),
      node('styled', 'container', 'l', { style: { content: '"CHILD-MARKER"' } }),
      node('model', 'model3d', 'l', { properties: { sceneId: 's', label: 'Hidden' } }),
      node('deep', 'text', 'styled', { properties: { text: 'x' } }),
      node('after', 'text', 'home', { order: 1, properties: { text: 'After' } }),
    ], { scenes: { s: { id: 's', modelAssetId: 'm', camera: { type: 'perspective' } } } });
    const result = renderPage(doc, 'home');
    expect(result.css).not.toContain('CHILD-MARKER');
    expect(result.scenes).toBeFalsy();
    expect(codes(result.warnings)).toEqual(['ignored-children']);
    expect(renderedNodeCount(doc, 'home')).toBe(2);
    expect(renderedNodeCount(doc, 'home')).toBe(count(result.html, 'data-node-id='));
  });

  it('renders a component instance as the component it names, sharing its CSS', () => {
    const result = renderPage(
      makeDoc([
        node('card', 'container', null, { style: { padding: 24 }, layout: [rect('base', 5, 5, 50, 50)] }),
        node('card-title', 'heading', 'card', { properties: { text: 'Card' } }),
        node('a', 'component', 'home', { properties: { component: 'card' } }),
        node('b', 'component', 'home', { properties: { component: 'card' }, layout: [rect('base', 0, 100, 200, 80)] }),
      ]),
      'home',
    );
    expect(result.warnings).toEqual([]);
    const inner = '<div data-node-id="card" class="pb-node pb-container"><h2 data-node-id="card-title" class="pb-node pb-heading">Card</h2></div>';
    expect(result.html).toContain(`<div data-node-id="a" class="pb-node pb-component" data-component="card">${inner}</div>`);
    expect(result.html).toContain(`<div data-node-id="b" class="pb-node pb-component" data-component="card">${inner}</div>`);
    // One rule for the component however many instances there are; its own rect is not used.
    expect(count(result.css, '[data-node-id="card"] {')).toBe(1);
    expect(result.css).toContain('[data-node-id="card"] { padding: 24px; }');
    expect(result.css).toMatch(/\[data-node-id="b"\] \{[^}]*position: absolute/);
  });

  it('warns about an instance of a missing component, and one that contains itself', () => {
    const missing = renderPage(makeDoc([node('a', 'component', 'home', { properties: { component: 'ghost' } })]), 'home');
    expect(codes(missing.warnings)).toEqual(['missing-component']);
    expect(missing.html).toContain('<div data-node-id="a" class="pb-node pb-component" data-component="ghost"></div>');
    // Only a detached node can be a component: a node on a page is not one.
    const onPage = renderPage(makeDoc([node('t', 'text', 'home'), node('a', 'component', 'home', { properties: { component: 't' } })]), 'home');
    expect(codes(onPage.warnings)).toEqual(['missing-component']);

    const loop = renderPage(
      makeDoc([
        node('box', 'container', null),
        node('inner', 'component', 'box', { properties: { component: 'box' } }),
        node('a', 'component', 'home', { properties: { component: 'box' } }),
      ]),
      'home',
    );
    expect(codes(loop.warnings)).toEqual(['cycle']);
    expect(count(loop.html, 'data-node-id="box"')).toBe(1);
  });

  it('stops exponential component nesting at the node budget, with one warning (M4)', () => {
    // Nine levels of components, each holding four instances of the next: 42 nodes that would
    // expand to about 87,000 (47 MB of HTML before the budget).
    const nodes: Node[] = [node('c8', 'text', null, { properties: { text: 'leaf' } })];
    for (let level = 0; level < 8; level += 1) {
      nodes.push(node(`c${level}`, 'container', null));
      for (let i = 0; i < 4; i += 1) nodes.push(node(`c${level}-${i}`, 'component', `c${level}`, { order: i, properties: { component: `c${level + 1}` } }));
    }
    nodes.push(node('top', 'component', 'home', { properties: { component: 'c0' } }));
    const doc = makeDoc(nodes);

    // CPU time, so a busy machine's wait for a core does not count: 4^8 instances would cost far more.
    const cpu = () => process.cpuUsage().user / 1000;
    const start = cpu();
    const result = renderPage(doc, 'home');
    expect(cpu() - start).toBeLessThan(2000);
    expect(codes(result.warnings)).toEqual(['node-budget']);
    expect(count(result.html, 'data-node-id=')).toBe(MAX_RENDERED_NODES);
    expect(result.html.length).toBeLessThan(2_000_000);

    expect(renderedNodeCount(doc, 'home')).toBe(MAX_RENDERED_NODES + 1);
    expect(pagesOverNodeBudget(doc)).toEqual(['home']);
  });

  it('counts the nodes a page renders, instances included, as the renderer does', () => {
    const doc = makeDoc([
      node('card', 'container', null),
      node('title', 'heading', 'card'),
      node('self', 'component', 'card', { properties: { component: 'card' } }),
      node('a', 'component', 'home', { properties: { component: 'card' } }),
      node('b', 'component', 'home', { properties: { component: 'card' } }),
      node('ghost', 'component', 'home', { properties: { component: 'missing' } }),
      node('section', 'section', 'home'),
      node('copy', 'text', 'section'),
    ]);
    const { html } = renderPage(doc, 'home');
    expect(renderedNodeCount(doc, 'home')).toBe(count(html, 'data-node-id='));
    expect(renderedNodeCount(doc, 'home')).toBe(11);
    expect(renderedNodeCount(doc, 'nowhere')).toBe(0);
    expect(renderedNodeCount(doc, 'home', 3)).toBe(4);
    expect(pagesOverNodeBudget(doc)).toEqual([]);
  });

  it('renders a link block as one link around its children', () => {
    const result = renderPage(
      makeDoc([
        node('card', 'interactive', 'home', { properties: { kind: 'link', href: '/work', label: 'Brand System' } }),
        node('t', 'text', 'card', { order: 0, properties: { text: 'Read more' } }),
        node('cta', 'button', 'card', { order: 1, properties: { label: 'Go', href: '/elsewhere' } }),
      ]),
      'home',
    );
    expect(result.html).toContain('<a data-node-id="card" class="pb-node pb-interactive" data-interactive="link" href="/work" aria-label="Brand System"><p ');
    // A link inside a link is invalid HTML: the inner one becomes text.
    expect(result.html).toContain('<span data-node-id="cta" class="pb-node pb-button">Go</span>');
    expect(codes(result.warnings)).toEqual(['nested-link']);

    const newTab = renderPage(makeDoc([node('l', 'interactive', 'home', { properties: { kind: 'link', href: 'https://example.com', newTab: true } })]), 'home');
    expect(newTab.html).toContain('target="_blank" rel="noopener noreferrer"');
    const unsafe = renderPage(makeDoc([node('l', 'interactive', 'home', { properties: { kind: 'link', href: 'javascript:alert(1)' } })]), 'home');
    expect(unsafe.html).not.toContain('href');
    expect(codes(unsafe.warnings)).toEqual(['invalid-url']);
  });

  it('renders a disclosure as details and summary', () => {
    const result = renderPage(
      makeDoc([
        node('faq', 'interactive', 'home', { properties: { kind: 'disclosure', summary: 'What do you do?' } }),
        node('answer', 'text', 'faq', { properties: { text: 'Design.' } }),
      ]),
      'home',
    );
    expect(result.html).toContain('<details data-node-id="faq" class="pb-node pb-interactive" data-interactive="disclosure"><summary class="pb-summary">What do you do?</summary><p ');
    expect(result.warnings).toEqual([]);
  });

  it('renders an interactive node of an unknown kind as a container, with a warning', () => {
    const result = renderPage(makeDoc([node('x', 'interactive', 'home', { properties: { kind: 'carousel' } })]), 'home');
    expect(result.html).toContain('data-interactive="carousel"');
    expect(codes(result.warnings)).toEqual(['invalid-node']);
  });

  it('renders an unknown node type as a plain container, with a warning', () => {
    const result = renderPage(makeDoc([node('u', 'hologram' as Node['type']), node('k', 'text', 'u')]), 'home');
    expect(result.html).toContain('<div data-node-id="u" class="pb-node pb-unknown"><p ');
    expect(codes(result.warnings)).toEqual(['unknown-node-type']);
  });

  it('reports children of a leaf node instead of silently dropping them', () => {
    const result = renderPage(makeDoc([node('t', 'text', 'home', { properties: { text: 'x' } }), node('kid', 'text', 't')]), 'home');
    expect(result.html).not.toContain('kid');
    expect(codes(result.warnings)).toEqual(['ignored-children']);
  });
});

describe('renderPage: tokens and styles', () => {
  it('writes token variables and base typography onto the root selector', () => {
    const { css } = renderPage(makeDoc(), 'home');
    expect(css).toMatch(/^:root \{\n {2}--color-primary: #ff5a36;/);
    expect(css).toContain('  background: var(--color-background);');
    expect(css).toContain('  color: var(--color-text-primary);');
    expect(css).toContain('  font-family: var(--font-family-sans);');
    expect(css).toContain('  line-height: var(--line-height-normal);');
  });

  it('resolves token names and literals in node styles', () => {
    const { css, warnings } = renderPage(
      makeDoc([node('a', 'section', 'home', { style: { padding: 'xl lg', backgroundColor: 'surface', fontSize: 72, color: '#123' } })]),
      'home',
    );
    expect(css).toContain(
      '[data-node-id="a"] { padding: var(--space-xl) var(--space-lg); background-color: var(--color-surface); font-size: 72px; color: #123; }',
    );
    expect(warnings).toEqual([]);
  });

  it('skips unsafe styles and reports them, keeping the safe ones', () => {
    const { css, warnings } = renderPage(
      makeDoc([
        node('a', 'section', 'home', {
          style: { color: 'primary', background: 'red; } body { display: none', 'x}y': 1, width: 'expression(1)' },
        }),
      ]),
      'home',
    );
    expect(css).toContain('[data-node-id="a"] { color: var(--color-primary); }');
    expect(css).not.toContain('display: none');
    expect(codes(warnings)).toEqual(['invalid-style', 'invalid-style', 'invalid-style']);
  });

  it('rejects a value with mismatched quotes and keeps the declarations after it', () => {
    const { css, warnings } = renderPage(
      makeDoc([node('a', 'section', 'home', { style: { fontFamily: `"a'b"c'`, color: 'primary' } })]),
      'home',
    );
    expect(css).not.toContain(`"a'b"c'`);
    expect(css).toContain('[data-node-id="a"] { color: var(--color-primary); }');
    expect(codes(warnings)).toEqual(['invalid-style']);
  });

  it('skips unsafe tokens without breaking the rest', () => {
    const doc = makeDoc([], { tokens: { ...makeDoc().tokens, colors: { ...makeDoc().tokens.colors, primary: 'red; } x { y: z' } } });
    const { css, warnings } = renderPage(doc, 'home');
    expect(css).not.toContain('x { y: z');
    expect(css).not.toContain('--color-primary');
    expect(codes(warnings)).toEqual(['invalid-token']);
  });
});

describe('renderPage: responsive style', () => {
  it('writes each breakpoint style in its own media rule, after the base style', () => {
    const doc = makeDoc([
      node('t', 'heading', 'home', {
        properties: { text: 'T' },
        style: { fontSize: 'md', color: 'primary' },
        responsiveStyle: [
          { breakpoint: 'lg', style: { fontSize: 40 } },
          { breakpoint: 'md', style: { fontSize: 'xl', paddingTop: 'lg' } },
        ],
      }),
    ]);
    const { css, warnings } = renderPage(doc, 'home');
    expect(warnings).toEqual([]);
    expect(css).toContain('[data-node-id="t"] { font-size: var(--font-size-md); color: var(--color-primary); }');
    expect(css).toContain('@media (min-width: 768px) {\n  [data-node-id="t"] { font-size: var(--font-size-xl); padding-top: var(--space-lg); }\n}');
    expect(css).toContain('@media (min-width: 1024px) {\n  [data-node-id="t"] { font-size: 40px; }\n}');
  });

  it('adds an entry for the narrowest breakpoint to the base rule', () => {
    const doc = makeDoc([node('t', 'text', 'home', { style: { color: 'red' }, responsiveStyle: [{ breakpoint: 'base', style: { color: 'blue' } }] })]);
    expect(renderPage(doc, 'home').css).toContain('[data-node-id="t"] { color: red; color: blue; }');
  });

  it('skips unknown breakpoints, malformed entries and unsafe values, with warnings', () => {
    const doc = makeDoc([
      node('t', 'text', 'home', {
        responsiveStyle: [
          { breakpoint: 'huge', style: { color: 'red' } },
          { breakpoint: 'md' } as never,
          { breakpoint: 'md', style: { color: 'red;} body{display:none', margin: 4 } },
        ],
      }),
    ]);
    const { css, warnings } = renderPage(doc, 'home');
    expect(codes(warnings)).toEqual(['unknown-breakpoint', 'invalid-style', 'invalid-style']);
    expect(css).toContain('[data-node-id="t"] { margin: 4px; }');
    expect(css).not.toContain('display:none');
  });

  it('keeps a narrower rect and flow rule winning over a wider style', () => {
    const doc = makeDoc([
      node('box', 'container', 'home', {
        layout: [rect('base', 0, 0, 200, 100)],
        flow: [{ breakpoint: 'base', direction: 'row', padding: 8 }],
        responsiveStyle: [{ breakpoint: 'md', style: { width: 999, padding: 30, background: 'surface' } }],
      }),
    ]);
    const { css } = renderPage(doc, 'home');
    const md = css.slice(css.indexOf('@media (min-width: 768px)'));
    const rules = md.split('\n').filter((line) => line.includes('[data-node-id="box"]'));
    expect(rules[0]).toContain('width: 999px; padding: 30px; background: var(--color-surface)');
    expect(rules[1]).toContain('width: 200px');
    expect(rules[2]).toContain('padding: 8px');
  });
});

describe('renderPage: responsive layout', () => {
  const layoutDoc = () =>
    makeDoc([
      node('hero', 'section', 'home', { order: 0 }),
      node('title', 'heading', 'hero', {
        properties: { text: 'T' },
        layout: [rect('md', 40, 20, 600, 90), rect('base', 0, 0, 300, 80)],
      }),
    ]);

  it('positions a node within its parent, and grows the parent to contain it', () => {
    const { css } = renderPage(layoutDoc(), 'home');
    expect(css).toContain('[data-node-id="title"] { position: absolute; left: 0px; top: 0px; width: 300px; height: 80px; }');
    expect(css).toContain('[data-node-id="hero"] { position: relative; min-height: 80px; }');
  });

  it('adds mobile-first @media rules after the base rules, in ascending width', () => {
    const { css } = renderPage(layoutDoc(), 'home');
    expect(css).toContain(
      '@media (min-width: 768px) {\n  [data-node-id="title"] { position: absolute; left: 40px; top: 20px; width: 600px; height: 90px; }\n  [data-node-id="hero"] { min-height: 110px; }\n}',
    );
    expect(css.indexOf('[data-node-id="title"] { position: absolute; left: 0px')).toBeLessThan(css.indexOf('@media (min-width: 768px)'));
  });

  it('orders several breakpoints ascending, whatever order they were declared in', () => {
    const doc = makeDoc([
      node('a', 'text', 'home', { layout: [rect('xl', 0, 0, 1, 1), rect('sm', 0, 0, 1, 1), rect('lg', 0, 0, 1, 1)] }),
    ]);
    const widths = [...renderPage(doc, 'home').css.matchAll(/@media \(min-width: (\d+)px\)/g)].map((m) => Number(m[1]));
    expect(widths).toEqual([640, 1024, 1280]);
  });

  it('contains top-level laid-out nodes in the page element', () => {
    const doc = makeDoc([node('a', 'text', 'home', { layout: [rect('base', 0, 100, 50, 25)] })]);
    expect(renderPage(doc, 'home').css).toContain('[data-page-id="home"] { position: relative; min-height: 125px; }');
  });

  it('lets a layout rect override a style of the same property', () => {
    const doc = makeDoc([node('a', 'text', 'home', { style: { width: 999 }, layout: [rect('base', 0, 0, 50, 25)] })]);
    const rule = renderPage(doc, 'home').css.split('\n').find((line) => line.startsWith('[data-node-id="a"]'));
    expect(rule?.indexOf('width: 999px')).toBeLessThan(rule?.indexOf('width: 50px') ?? -1);
  });

  it('supports custom breakpoints', () => {
    const doc = makeDoc([node('a', 'text', 'home', { layout: [rect('tablet', 0, 0, 1, 1)] })]);
    const result = renderPage(doc, 'home', { breakpoints: { tablet: 620 } });
    expect(result.css).toContain('@media (min-width: 620px)');
    expect(result.warnings).toEqual([]);
  });

  it('reports unknown breakpoints and invalid rects, and still renders the node', () => {
    const doc = makeDoc([node('a', 'text', 'home', { layout: [rect('huge', 0, 0, 1, 1), rect('base', 0, 0, -5, 1)] })]);
    const result = renderPage(doc, 'home');
    expect(codes(result.warnings)).toEqual(['unknown-breakpoint', 'invalid-layout']);
    expect(result.html).toContain('data-node-id="a"');
    expect(result.css).not.toContain('position: absolute');
  });

  it('uses @container queries and marks the root as the container in container mode', () => {
    const result = renderPage(layoutDoc(), 'home', { responsive: 'container', rootSelector: '.page-preview' });
    expect(result.css).toContain('@container (min-width: 768px)');
    expect(result.css).not.toContain('@media');
    expect(result.css).toContain('.page-preview {\n');
    expect(result.css).toContain('  container-type: inline-size;');
    expect(result.css).toContain(':where(.page-preview) *, :where(.page-preview) *::before');
  });

  it('keeps the reset at zero specificity so node styles always win', () => {
    // `.root p` would outrank `[data-node-id="x"]` and zero every margin set on text, so it must use :where().
    const { css } = renderPage(makeDoc([node('t', 'text', 'home', { style: { marginTop: 30 } })]), 'home', { rootSelector: '.page-preview' });
    expect(css).toContain(':where(.page-preview) :where(p, h1, h2, h3, h4, h5, h6) { margin: 0; }');
    expect(css).toContain(':where(.page-preview) *, :where(.page-preview) *::before, :where(.page-preview) *::after { box-sizing: border-box; }');
    // Every selector in the reset is wrapped; none starts with the bare root selector.
    const reset = css.split('\n').filter((line) => line.includes('margin: 0;') || line.includes('box-sizing'));
    for (const line of reset) expect(line.startsWith('.page-preview')).toBe(false);
  });

  it('does not make the root a container in media mode', () => {
    expect(renderPage(layoutDoc(), 'home').css).not.toContain('container-type');
  });
});

describe('renderPage: flow layout', () => {
  const flowDoc = () =>
    makeDoc([
      node('row', 'container', 'home', {
        layout: [rect('base', 10, 20, 400, 50)],
        flow: [
          { breakpoint: 'base', direction: 'column', gap: 8 },
          { breakpoint: 'md', direction: 'row', gap: 16, padding: 24, align: 'center', wrap: true },
        ],
      }),
      node('a', 'container', 'row', { order: 0, layout: [rect('base', 999, 999, 100, 40), rect('lg', 0, 0, 120, 40)] }),
      node('b', 'text', 'row', { order: 1, properties: { text: 'In flow' } }),
    ]);

  it('makes a flow container a flex box, rule by rule, and its rect height a minimum', () => {
    const { css, warnings } = renderPage(flowDoc(), 'home');
    expect(warnings).toEqual([]);
    expect(css).toContain(
      '[data-node-id="row"] { position: absolute; left: 10px; top: 20px; width: 400px; min-height: 50px; display: flex; ' +
        'flex-direction: column; flex-wrap: nowrap; gap: 8px; padding: 0px; align-items: stretch; justify-content: flex-start; ' +
        'align-content: flex-start; }',
    );
    expect(css).toMatch(
      /@media \(min-width: 768px\) \{\n {2}\[data-node-id="row"\] \{ display: flex; flex-direction: row; flex-wrap: wrap; gap: 16px; padding: 24px; align-items: center;/,
    );
    // No containment: the children are in flow and size the container themselves.
    expect(css).not.toMatch(/\[data-node-id="row"\] \{[^}]*position: relative/);
  });

  it('sizes flow children by their rects and lets the flow place them', () => {
    const { css } = renderPage(flowDoc(), 'home');
    expect(css).toContain('[data-node-id="a"] { flex: none; width: 100px; height: 40px; }');
    expect(css).toMatch(/@media \(min-width: 1024px\) \{\n {2}\[data-node-id="a"\] \{ flex: none; width: 120px; height: 40px; \}/);
    expect(css).not.toMatch(/\[data-node-id="a"\] \{[^}]*left:/);
    // A child without a rect gets no layout rule at all.
    expect(css).not.toContain('[data-node-id="b"]');
  });

  it('uses the default column below the first rule', () => {
    const doc = makeDoc([node('f', 'section', 'home', { flow: [{ breakpoint: 'md', direction: 'row' }] })]);
    const { css } = renderPage(doc, 'home');
    expect(css).toContain('[data-node-id="f"] { display: flex; flex-direction: column;');
    expect(css).toMatch(/@media \(min-width: 768px\) \{\n {2}\[data-node-id="f"\] \{ display: flex; flex-direction: row;/);
  });

  it('ignores flow on leaves and reports bad rules without failing the page', () => {
    const doc = makeDoc([
      node('t', 'text', 'home', { properties: { text: 'x' }, flow: [{ breakpoint: 'base', direction: 'row' }] }),
      node('c', 'container', 'home', { flow: [{ breakpoint: 'base', direction: 'sideways' }] as never }),
    ]);
    const { css, warnings } = renderPage(doc, 'home');
    expect(css).not.toContain('display: flex');
    expect(codes(warnings)).toEqual(['invalid-flow']);
  });

  it('leaves documents without flow exactly as before', () => {
    const doc = makeDoc([
      node('box', 'container', 'home', { layout: [rect('base', 0, 0, 100, 50)] }),
      node('kid', 'container', 'box', { layout: [rect('base', 5, 5, 10, 10)] }),
    ]);
    expect(renderPage(doc, 'home').css).toContain(
      '[data-node-id="box"] { position: relative; min-height: 15px; position: absolute; left: 0px; top: 0px; width: 100px; height: 50px; }',
    );
  });
});

describe('renderPage: options', () => {
  it.each(['a, b', 'x { }', 'a/* b', '.a;.b', 'a\\b', '', '<style>'])('rejects the rootSelector %j', (rootSelector) => {
    expect(() => renderPage(makeDoc(), 'home', { rootSelector })).toThrow(TypeError);
  });

  it.each(['.preview', '#root', '[data-pb-root]', 'main.site > .wrap', ':root'])('accepts the rootSelector %j', (rootSelector) => {
    expect(() => renderPage(makeDoc(), 'home', { rootSelector })).not.toThrow();
  });

  it('throws for an invalid breakpoint option', () => {
    expect(() => renderPage(makeDoc(), 'home', { breakpoints: { bad: -1 } })).toThrow(RangeError);
  });
});

describe('renderPage: basePath', () => {
  const linkDoc = () =>
    makeDoc(
      [
        node('home-link', 'button', 'home', { properties: { label: 'Home', href: '/' } }),
        node('about-link', 'button', 'home', { properties: { label: 'About', href: '/about#team' } }),
        node('external', 'button', 'home', { properties: { label: 'Out', href: 'https://example.org/x' } }),
        node('cdn', 'button', 'home', { properties: { label: 'CDN', href: '//cdn.example.com/a' } }),
        node('relative', 'button', 'home', { properties: { label: 'Rel', href: 'contact' } }),
        node('anchor', 'button', 'home', { properties: { label: 'Top', href: '#top' } }),
        node('photo', 'image', 'home', { properties: { src: '/img/photo.jpg', alt: 'A photo' } }),
        node('hero', 'image', 'home', { properties: { assetId: 'hero-img', alt: 'Hero' } }),
        node('robot', 'model3d', 'home', { properties: { sceneId: 'robot' } }),
      ],
      {
        assets: {
          'hero-img': { id: 'hero-img', type: 'image', url: '/media/hero.webp' },
          'robot-model': { id: 'robot-model', type: 'model', url: '/models/robot.glb' },
        },
        scenes: { robot: { id: 'robot', modelAssetId: 'robot-model', camera: { type: 'perspective' } } },
      },
    );

  it('puts the base path in front of root-relative links, images, assets and models', () => {
    const { html, warnings } = renderPage(linkDoc(), 'home', { basePath: '/blog/' });
    expect(warnings).toEqual([]);
    expect(html).toContain('href="/blog/"');
    expect(html).toContain('href="/blog/about#team"');
    expect(html).toContain('src="/blog/img/photo.jpg"');
    expect(html).toContain('src="/blog/media/hero.webp"');
    expect(html).toContain('data-pb-model="/blog/models/robot.glb"');
  });

  it('leaves absolute, protocol-relative, relative and fragment URLs alone', () => {
    const { html } = renderPage(linkDoc(), 'home', { basePath: '/blog' });
    expect(html).toContain('href="https://example.org/x"');
    expect(html).toContain('href="//cdn.example.com/a"');
    expect(html).toContain('href="contact"');
    expect(html).toContain('href="#top"');
  });

  it('is the same as no base path for "" and "/"', () => {
    const plain = renderPage(linkDoc(), 'home');
    expect(plain.html).toContain('href="/about#team"');
    expect(renderPage(linkDoc(), 'home', { basePath: '' })).toEqual(plain);
    expect(renderPage(linkDoc(), 'home', { basePath: '/' })).toEqual(plain);
  });

  it('still drops disallowed schemes', () => {
    const doc = makeDoc([node('bad', 'button', 'home', { properties: { label: 'x', href: 'javascript:alert(1)' } })]);
    const { html, warnings } = renderPage(doc, 'home', { basePath: '/blog' });
    expect(html).not.toContain('javascript');
    expect(codes(warnings)).toEqual(['invalid-url']);
  });

  it.each(['/a/../b', 'https://example.com/blog', '/a b', '/a"b', '/blog?x'])('throws for the basePath %j', (basePath) => {
    expect(() => renderPage(makeDoc(), 'home', { basePath })).toThrow(TypeError);
  });

  it('applies to renderHtmlDocument too', () => {
    expect(renderHtmlDocument(linkDoc(), 'home', { basePath: '/blog' }).html).toContain('href="/blog/about#team"');
  });
});

describe('renderPage: robustness', () => {
  it('returns an empty result and a warning for a missing page, including prototype names', () => {
    for (const id of ['nope', '__proto__', 'constructor', 'toString']) {
      expect(renderPage(makeDoc(), id)).toEqual({
        html: '',
        css: '',
        warnings: [{ code: 'missing-page', message: `Page "${id}" does not exist.` }],
      });
    }
  });

  it('skips a node that shares the page id instead of recursing forever', () => {
    const result = renderPage(makeDoc([node('home', 'container', 'home'), node('kid', 'text', 'home')]), 'home');
    expect(codes(result.warnings)).toEqual(['cycle']);
    expect(count(result.html, 'data-node-id="kid"')).toBe(1);
  });

  it('renders a node that appears twice only once', () => {
    const doc = makeDoc([], {
      nodes: {
        k1: node('x', 'text', 'home', { properties: { text: 'one' } }),
        k2: node('x', 'text', 'home', { properties: { text: 'two' } }),
      },
    });
    const result = renderPage(doc, 'home');
    expect(count(result.html, 'data-node-id="x"')).toBe(1);
    expect(codes(result.warnings)).toEqual(['cycle']);
  });

  it('does not hang on nodes whose parents form a loop, and does not render them', () => {
    const result = renderPage(makeDoc([node('a', 'container', 'b'), node('b', 'container', 'a')]), 'home');
    expect(result.html).toBe('<main data-page-id="home" class="pb-page"></main>');
  });

  it('stops at a maximum depth instead of overflowing the stack', () => {
    const nodes: Node[] = [];
    for (let i = 0; i < 500; i += 1) nodes.push(node(`n${i}`, 'container', i === 0 ? 'home' : `n${i - 1}`));
    const result = renderPage(makeDoc(nodes), 'home');
    expect(count(result.html, '<div ')).toBe(200);
    expect(codes(result.warnings)).toContain('depth-limit');
  });

  it('skips malformed nodes and malformed collections without throwing', () => {
    const doc = makeDoc([node('ok', 'text', 'home')], {
      nodes: {
        ok: node('ok', 'text', 'home'),
        bad1: null as never,
        bad2: { type: 'text', parentId: 'home' } as never,
        bad3: { id: 5, type: 'text', parentId: 'home' } as never,
        loose: node('loose', 'text', null),
      },
    });
    const result = renderPage(doc, 'home');
    expect(result.html).toContain('data-node-id="ok"');
    expect(codes(result.warnings)).toEqual(['invalid-node', 'invalid-node']);
    expect(() => renderPage({ ...makeDoc(), nodes: undefined as never }, 'home')).not.toThrow();
  });

  it('treats ids like __proto__ and constructor as ordinary ids', () => {
    const doc = makeDoc([node('__proto__', 'text', 'home'), node('constructor', 'image', 'home', { properties: { assetId: 'constructor' } })]);
    const result = renderPage(doc, 'home');
    expect(result.html).toContain('data-node-id="__proto__"');
    expect(codes(result.warnings)).toEqual(['invalid-node']);
  });
});

describe('renderPage: hostile documents', () => {
  const evil = '</style><script>alert(1)</script>';

  it('escapes document text in elements and attributes', () => {
    const { html } = renderPage(
      makeDoc([
        node('t', 'text', 'home', { properties: { text: evil } }),
        node('h', 'heading', 'home', { properties: { text: `"><img src=x onerror=alert(1)>` } }),
        node('i', 'image', 'home', { properties: { src: '/a.png', alt: `" onerror="alert(1)` } }),
        node('c', 'component', 'home', { properties: { component: `"><script>` } }),
      ]),
      'home',
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    // The text "onerror=" survives as inert content, but no element may carry such an attribute.
    expect(attributeNames(html).filter((name) => name.startsWith('on'))).toEqual([]);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('escapes node ids in attributes and in CSS selectors', () => {
    const id = `a"]{}${evil}`;
    const { html, css } = renderPage(makeDoc([node(id, 'text', 'home', { style: { color: 'primary' }, layout: [rect('base', 0, 0, 1, 1)] })]), 'home');
    expect(html).not.toContain('<script');
    expect(css).not.toContain('<');
    expect(css).not.toContain('"]{}');
    expect(css).toContain('\\22 ');
  });

  it('escapes page ids in CSS selectors', () => {
    const id = `p"]{}${evil}`;
    const doc = makeDoc([node('n', 'text', id, { layout: [rect('base', 0, 0, 1, 1)] })], { pages: { [id]: { id, route: '/', title: 'T' } } });
    const { html, css } = renderPage(doc, id);
    expect(html).not.toContain('<script');
    expect(css).not.toContain('<');
  });

  it('cannot inject through a standalone document either', () => {
    const doc = makeDoc([node(evil, 'text', 'home', { properties: { text: evil }, style: { color: evil } })], {
      pages: { home: { id: 'home', route: '/', title: evil, description: evil } },
    });
    const { html } = renderHtmlDocument(doc, 'home');
    expect(count(html, '</style>')).toBe(1);
    expect(count(html, '<script')).toBe(0);
    expect(count(html, '</title>')).toBe(1);
  });
});

describe('renderHtmlDocument', () => {
  const doc = makeDoc([node('t', 'text', 'home', { properties: { text: 'Hi' } })], {
    pages: { home: { id: 'home', route: '/', title: 'Home & Away', description: 'About "me"' } },
  });

  it('wraps the page in a complete, standalone HTML document', () => {
    const { html, css } = renderHtmlDocument(doc, 'home');
    expect(html.startsWith('<!doctype html>\n<html lang="en">')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(html).toContain('<title>Home &amp; Away</title>');
    expect(html).toContain('<meta name="description" content="About &quot;me&quot;">');
    expect(html).toContain(`<style>\n${css}\n</style>`);
    expect(html).toContain('<body>\n<main data-page-id="home"');
  });

  it('honours the language option and omits an empty description', () => {
    const plain = makeDoc([], { pages: { home: { id: 'home', route: '/', title: 'Home' } } });
    const { html } = renderHtmlDocument(plain, 'home', { lang: 'fr"><x' });
    expect(html).toContain('<html lang="fr&quot;&gt;&lt;x">');
    expect(html).not.toContain('name="description"');
  });

  it('returns the empty result for a missing page', () => {
    expect(renderHtmlDocument(doc, 'nope').html).toBe('');
  });
});
