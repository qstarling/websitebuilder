import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyDocument, type ContentItem, type SiteDocument } from '@portfolio-blog/document';
import { run } from './index.js';
import { pushKey, type PlatformFetch } from './platform.js';

const TOKEN = `pbt_abcdefgh_${'A'.repeat(43)}`;
const PROJECT = 'prj_blog';

const post = (id: string, fields: Partial<ContentItem> = {}): ContentItem => ({
  id, route: `/blog/${id}`, title: `Title ${id}`, excerpt: null, tags: [], publishedAt: '2026-01-01T00:00:00Z', body: `About ${id}.`, ...fields,
});

function makeDoc(posts: ContentItem[] = [post('hello'), post('second')], projects = [post('chair', { route: '/work/chair' })]): SiteDocument {
  return {
    ...createEmptyDocument(),
    pages: { home: { id: 'home', route: '/', title: 'Home' } } as SiteDocument['pages'],
    content: { posts, projects, postsListing: { route: '/blog', title: 'Blog' } },
  };
}

interface Revision {
  id: string;
  text: string;
  author: string;
  kind: string;
  message: string;
  /** The Idempotency-Key of the push that made it. */
  key?: string;
}

/** A stand-in for pb-api's project routes: one project, "blog", with a "main" configuration. */
interface FakeApi {
  url: string;
  revisions: Revision[];
  scopes: string[];
  /** The answer the next push gets instead of being appended. */
  refuse?: { status: number; body: unknown; headers?: Record<string, string> };
  requests: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[];
}

let dir: string;
let folder: string;
let server: Server;
let api: FakeApi;

const head = () => api.revisions.at(-1)!;
const json = (res: import('node:http').ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(value));
};

/** Someone else's push, straight to the server. */
function serverPush(doc: SiteDocument, author = 'bob'): string {
  const id = `rev_${api.revisions.length + 1}x`;
  api.revisions.push({ id, text: JSON.stringify(doc), author, kind: 'checkpoint', message: '' });
  return id;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pb-sync-'));
  folder = join(dir, 'site');
  api = { url: '', revisions: [], scopes: ['projects:read', 'projects:write'], requests: [] };
  serverPush(makeDoc(), 'alice');
  server = createServer((req, res) => {
    void (async () => {
      let body = '';
      for await (const chunk of req) body += chunk;
      api.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: { code: 'invalid-token' } });
      const config = `/api/v1/projects/${PROJECT}/configurations/main`;
      switch (`${req.method} ${req.url}`) {
        case 'GET /api/v1/projects':
          return json(res, 200, { items: [{ id: 'prj_other', name: 'prj_named', siteId: null }], nextCursor: 'two' });
        case 'GET /api/v1/projects?cursor=two':
          return json(res, 200, { items: [{ id: PROJECT, name: 'blog', siteId: 'site_x' }, { id: 'prj_twin1', name: 'twin' }, { id: 'prj_twin2', name: 'twin' }] });
        case `GET ${config}/document`: {
          const tag = `"${head().id}"`;
          if (req.headers['if-none-match'] === tag) {
            res.writeHead(304, { ETag: tag });
            return res.end();
          }
          res.writeHead(200, { 'Content-Type': 'application/json', ETag: tag });
          return res.end(head().text);
        }
        case `POST ${config}/revisions`: {
          if (!api.scopes.includes('projects:write')) return json(res, 403, { error: { code: 'insufficient-scope', message: 'no' } });
          if (api.refuse) return json(res, api.refuse.status, api.refuse.body, api.refuse.headers);
          const replayed = api.revisions.find((revision) => revision.key === req.headers['idempotency-key']);
          if (replayed) return json(res, 201, { revision: { id: replayed.id } }, { ETag: `"${replayed.id}"` });
          if (req.headers['if-match'] !== `"${head().id}"`) {
            return json(res, 412, { error: { code: 'head-moved', message: 'moved', head: { id: head().id, createdAt: '2026-12-15T10:02:11Z', author: head().author } } }, { ETag: `"${head().id}"` });
          }
          const pushed = JSON.parse(body) as { document: unknown; kind: string; message: string };
          const id = serverPush(pushed.document as SiteDocument, 'alice');
          Object.assign(head(), { kind: pushed.kind, message: pushed.message, key: req.headers['idempotency-key'], text: body.slice('{"document":'.length, body.lastIndexOf(',"kind":')) });
          return json(res, 201, { revision: { id } }, { ETag: `"${id}"` });
        }
      }
      json(res, 404, { error: { code: 'not-found', message: 'There is nothing at this address.' } });
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const env = () => ({ XDG_CONFIG_HOME: join(dir, 'config'), PB_API_TOKEN: TOKEN, PB_API_URL: api.url });

async function pb(argv: string[], deps: { fetch?: PlatformFetch } = {}, environment = env()) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { stdout: (t) => out.push(t), stderr: (t) => err.push(t) }, environment, deps);
  return { code, out: out.join(''), err: err.join('') };
}

const pullTo = (...extra: string[]) => pb(['pull', '--dir', folder, ...extra]);
const pushFrom = (...extra: string[]) => pb(['push', '--dir', folder, ...extra]);
const read = (path: string) => readFile(join(folder, path), 'utf8');
const edit = async (path: string, from: string, to: string) => writeFile(join(folder, path), (await read(path)).replace(from, to));
const state = async () => JSON.parse(await read('.pb/state.json'));
const pushes = () => api.requests.filter((request) => request.method === 'POST');
const headDoc = () => JSON.parse(head().text) as SiteDocument;
/** Every file in the folder, and its text. */
async function snapshot(): Promise<Record<string, string>> {
  const paths = ((await readdir(folder, { recursive: true })) as string[]).sort();
  const out: Record<string, string> = {};
  for (const path of paths) out[path] = await readFile(join(folder, path), 'utf8').catch(() => '<folder>');
  return out;
}

describe('pb pull', () => {
  it('writes the configuration into a folder by project name, then finds nothing new', async () => {
    const first = await pullTo('--project', 'blog');
    expect(first).toMatchObject({ code: 0, err: '' });
    expect(first.out).toContain('A posts/hello.md');
    expect(first.out).toContain(`Pulled rev_1x of main into ${folder}: 3 added.`);
    expect(await read('posts/hello.md')).toContain('title: "Title hello"');
    expect(await read('.pb/base.json')).toBe(head().text);
    expect(await state()).toMatchObject({ source: { kind: 'api', api: api.url, projectId: PROJECT, configuration: 'main', revision: 'rev_1x' }, conflicts: [] });

    const again = await pullTo();
    expect(again).toMatchObject({ code: 0, out: 'Already up to date (rev_1x).\n' });
    expect(api.requests.at(-1)!.headers['if-none-match']).toBe('"rev_1x"');
    // The token is only ever a header.
    expect(api.requests.every((request) => !request.url.includes('pbt_'))).toBe(true);
  });

  it('refuses a name that is no project or several, a folder it did not write, and another configuration', async () => {
    expect((await pullTo('--project', 'nope')).err).toContain('No project named nope');
    expect((await pullTo('--project', 'twin')).err).toContain('2 projects are named twin: pass one\'s id (prj_twin1, prj_twin2)');
    expect((await pullTo()).err).toContain('Say which project to pull');
    await mkdir(join(folder, 'posts'), { recursive: true });
    await writeFile(join(folder, 'posts', 'mine.md'), 'mine');
    await writeFile(join(folder, 'posts', 'Bad.md'), 'x');
    const strangers = await pullTo('--project', PROJECT);
    expect(strangers.code).toBe(1);
    expect(strangers.err).toContain('has files pb pull did not write: posts/mine.md, posts/Bad.md.');
    expect((await pullTo('--project', PROJECT, '--force')).code).toBe(0);
    expect(await read('posts/mine.md')).toBe('mine');
    expect((await pullTo('--project', PROJECT, '--configuration', 'draft')).err).toContain('is synced with prj_blog\'s configuration main');
    expect((await pullTo('--project', 'prj_other')).code).toBe(1);
  });

  it('takes a name that looks like an id as a name, unless a project has that id', async () => {
    expect((await pullTo('--project', 'prj_named')).err).toContain('There is nothing at this address.');
    expect(api.requests.at(-1)!.url).toBe('/api/v1/projects/prj_other/configurations/main/document');
    expect((await pullTo('--project', 'prj_nameless')).err).toContain('There is nothing at this address.');
    expect(api.requests.at(-1)!.url).toBe('/api/v1/projects/prj_nameless/configurations/main/document');
  });

  it('refuses an answer that is not a list of projects', async () => {
    const html: PlatformFetch = async (url, init) => (url.endsWith('/projects') ? new Response('<html>Sign in</html>') : fetch(url, init));
    expect((await pb(['pull', '--project', 'blog', '--dir', folder], { fetch: html })).err).toContain('not a list of projects');
  });

  it('keeps the folder usable when a write of .pb stops on the way, and gives each folder its own id', async () => {
    await pullTo('--project', PROJECT);
    serverPush(makeDoc([post('hello', { title: 'New' })]));
    // .pb/assets.json cannot be replaced: the pull fails after its files are written.
    await rm(join(folder, '.pb/assets.json'));
    await mkdir(join(folder, '.pb/assets.json/blocked'), { recursive: true });
    expect((await pullTo()).code).toBe(1);
    await rm(join(folder, '.pb/assets.json'), { recursive: true });
    expect(await pullTo()).toMatchObject({ code: 0, out: 'Already up to date (rev_2x).\n' });
    expect(await read('posts/hello.md')).toContain('title: "New"');

    const other = join(dir, 'other');
    expect((await pb(['pull', '--project', PROJECT, '--dir', other])).code).toBe(0);
    const ids = [(await state()).source.folder, JSON.parse(await readFile(join(other, '.pb/state.json'), 'utf8')).source.folder];
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('stores the account server\'s address as the state reads it back', async () => {
    const upper = { ...env(), PB_API_URL: api.url.replace('http', 'HTTP') };
    expect((await pb(['pull', '--project', PROJECT, '--dir', folder], {}, upper)).code).toBe(0);
    expect((await state()).source.api).toBe(api.url);
    expect((await pb(['pull', '--dir', folder], {}, upper)).out).toContain('Already up to date');
  });

  it('merges the server\'s changes with the folder\'s, field by field', async () => {
    await pullTo('--project', PROJECT);
    await writeFile(join(folder, 'posts/broken.md'), 'no front matter');
    serverPush(makeDoc());
    const broken = await pullTo();
    expect([broken.code, broken.err]).toEqual([1, expect.stringContaining('posts/broken.md:1  error front-matter')]);
    expect(broken.err).toContain('Nothing was written.');
    await rm(join(folder, 'posts/broken.md'));
    await edit('posts/hello.md', 'About hello.', 'Edited here.');
    await rm(join(folder, 'posts/second.md'));
    await writeFile(join(folder, 'posts/idea.md'), '---\ntitle: Idea\nroute: /blog/idea\n---\n\nSoon.\n');
    serverPush(makeDoc([post('hello', { title: 'Retitled there' }), post('second'), post('third')]));

    const dry = await pullTo('--dry-run', '--json');
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ base: { revision: 'rev_3x' }, errors: [] });
    expect(dry.err).toContain('Would pull rev_3x of main');
    expect((await state()).source.revision).toBe('rev_1x');

    const merged = await pullTo();
    expect(merged.code).toBe(0);
    expect(merged.out).toMatch(/A posts\/third.md +third +\/blog\/third {2}published\n/);
    expect(merged.out).toMatch(/M posts\/hello.md +hello +title\n/);
    const hello = await read('posts/hello.md');
    expect(hello).toContain('title: "Retitled there"');
    expect(hello).toContain('Edited here.');
    // The new file got its id; the deleted one stays deleted, and tracked, for push --delete.
    expect(await read('posts/idea.md')).toMatch(/^---\nid: "post-/);
    expect((await state()).items['posts/second']).toMatchObject({ path: 'posts/second.md' });
    await expect(read('posts/second.md')).rejects.toThrow();

    // The server's deletion removes a file that did not change here.
    serverPush(makeDoc([post('hello', { title: 'Retitled there' }), post('second')]));
    expect((await pullTo()).out).toMatch(/D posts\/third.md +third +deleted\n/);
    await expect(read('posts/third.md')).rejects.toThrow();
    expect((await pushFrom()).err).toContain('1 post has no file; pass --delete to remove it');
    const pushed = await pushFrom('--delete');
    expect(pushed.code).toBe(0);
    expect(headDoc().content!.posts.map((item) => item.title)).toEqual(['Retitled there', 'Idea']);
    expect(headDoc().content!.posts[0]!.body).toBe('Edited here.');
  });

  it('writes the server\'s version beside a file in conflict, and push waits until it is gone', async () => {
    await pullTo('--project', PROJECT);
    await edit('posts/hello.md', 'Title hello', 'Mine');
    await edit('posts/second.md', 'About second.', 'Changed here.');
    await rm(join(folder, 'projects/chair.md'));
    serverPush(makeDoc([post('hello', { title: 'Theirs', body: 'New body there.' })], [post('chair', { route: '/work/chair', title: 'Chair 2' })]));

    const pulled = await pullTo();
    expect(pulled.code).toBe(0);
    expect(pulled.err).toContain('conflict: posts/hello title changed both here and in main');
    expect(pulled.err).toContain('conflict: posts/second was deleted from main, but its body changed here');
    expect(pulled.err).toContain('conflict: projects/chair was deleted here, but main changed its title');
    expect(pulled.out).toContain('2 in conflict');
    // The file keeps its title, and takes the server's body.
    expect(await read('posts/hello.md')).toMatch(/title: "Mine"[\s\S]*New body there\./);
    expect(await read('posts/hello.remote.md')).toContain('title: "Theirs"');
    expect(await read('projects/chair.remote.md')).toContain('title: "Chair 2"');
    expect(await read('posts/second.md')).toContain('Changed here.');
    expect((await state()).conflicts).toEqual(['posts/hello.md', 'projects/chair.md']);

    const refused = await pushFrom();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('Resolve the conflicts first: posts/hello.md (the server\'s version is posts/hello.remote.md)');
    expect((await pullTo()).code).toBe(1);
    expect(pushes()).toHaveLength(0);

    await rm(join(folder, 'posts/hello.remote.md'));
    await rm(join(folder, 'projects/chair.remote.md'));
    expect((await pushFrom('--delete')).code).toBe(0);
    expect(headDoc().content!.posts.map((item) => [item.title, item.body])).toEqual([['Mine', 'New body there.'], ['Title second', 'Changed here.']]);
    expect(headDoc().content!.projects).toEqual([]);
    expect((await state()).conflicts).toEqual([]);
  });
});

describe('pb push', () => {
  it('pushes the changes as an import onto the pulled revision, then has nothing to push', async () => {
    await pullTo('--project', PROJECT);
    await edit('posts/hello.md', 'Title hello', 'Hello again');
    await writeFile(join(folder, 'posts/idea.md'), '---\ntitle: Idea\nroute: /blog/idea\n---\n\nSoon.\n');

    const dry = await pushFrom('--dry-run');
    expect(dry.out).toContain('Would push 1 changed, 1 added to main (base rev_1x). Nothing was sent.');
    const json = await pushFrom('--dry-run', '--json');
    expect(JSON.parse(json.out)).toMatchObject({ changes: [{ status: 'M', path: 'posts/hello.md' }, { status: 'A', path: 'posts/idea.md' }], base: { revision: 'rev_1x' } });
    expect(pushes()).toHaveLength(0);

    const pushed = await pushFrom();
    expect(pushed).toMatchObject({ code: 0, out: expect.stringContaining('Pushed 1 changed, 1 added to main as rev_2x.') });
    const [request] = pushes();
    expect(request!.headers['if-match']).toBe('"rev_1x"');
    const { folder: id } = (await state()).source;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(request!.headers['idempotency-key']).toBe(pushKey({ base: 'rev_1x', document: head().text, message: 'pb push: 1 changed, 1 added', folder: id }));
    expect(request!.headers['idempotency-key']).toMatch(/^[a-z2-7]{52}$/);
    expect(head()).toMatchObject({ kind: 'import', message: 'pb push: 1 changed, 1 added' });
    expect(headDoc().content!.posts.map((item) => item.title)).toEqual(['Hello again', 'Title second', 'Idea']);
    // The new revision is the base, and the new file has its id.
    expect(await read('.pb/base.json')).toBe(head().text);
    expect((await state()).source.revision).toBe('rev_2x');
    expect(await read('posts/idea.md')).toContain(`id: "${headDoc().content!.posts[2]!.id}"`);

    expect(await pushFrom()).toMatchObject({ code: 0, out: 'Nothing to push.\n' });
    expect(pushes()).toHaveLength(1);
    await edit('posts/hello.md', 'About hello.', 'Again.');
    expect((await pushFrom('-m', 'By hand')).code).toBe(0);
    expect(head().message).toBe('By hand');
  });

  it('says who moved the configuration, and changes neither files nor state; pull then push succeeds', async () => {
    await pullTo('--project', PROJECT);
    await edit('posts/hello.md', 'Title hello', 'Mine');
    serverPush(makeDoc([post('hello', { excerpt: 'From bob' }), post('second')]));
    const before = await snapshot();

    const moved = await pushFrom();
    expect(moved.code).toBe(1);
    expect(moved.err).toContain('error: main moved since your last pull: bob pushed rev_2x at 2026-12-15T10:02:11Z. Nothing was pushed.\nRun pb pull');
    expect(await snapshot()).toEqual(before);

    expect((await pullTo()).code).toBe(0);
    expect((await pushFrom()).code).toBe(0);
    expect(headDoc().content!.posts[0]).toMatchObject({ title: 'Mine', excerpt: 'From bob' });
  });

  it('checks the files first, and shows the server\'s refusals', async () => {
    await pullTo('--project', PROJECT);
    await edit('posts/hello.md', 'route: "/blog/hello"', 'route: "/"');
    const invalid = await pushFrom();
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain('duplicate-route');
    expect(invalid.err).toContain('Nothing was pushed.');
    await edit('posts/hello.md', 'route: "/"', 'route: "/blog/hi"');

    const refusals: [FakeApi['refuse'], string][] = [
      [{ status: 422, body: { error: { code: 'invalid-document', message: 'The document does not match.', issues: [{ path: '/content/posts/0', message: 'bad' }] } } }, 'The document does not match.\n  /content/posts/0: bad'],
      [{ status: 413, body: { error: { code: 'document-too-large', message: 'big' } } }, 'larger than the account server takes'],
      [{ status: 429, body: { error: { code: 'rate-limited', message: 'slow' } }, headers: { 'Retry-After': '42' } }, 'try again in 42 seconds'],
      [{ status: 428, body: { error: { code: 'if-match-required', message: 'x' } } }, 'needs the revision a push is based on'],
    ];
    for (const [refuse, message] of refusals) {
      api.refuse = refuse;
      const refused = await pushFrom();
      expect(refused.code).toBe(1);
      expect(refused.err).toContain(message);
    }
    api.refuse = undefined;
    api.scopes = ['projects:read'];
    expect((await pushFrom()).err).toContain('Run pb login again and choose it');
    expect((await state()).source.revision).toBe('rev_1x');
  });

  it('sends the token only to the signed-in account server', async () => {
    await pullTo('--project', PROJECT);
    const stateText = await read('.pb/state.json');
    await writeFile(join(folder, '.pb/state.json'), stateText.replace(api.url, 'https://evil.example'));
    const count = api.requests.length;
    for (const argv of [['pull', '--dir', folder], ['push', '--dir', folder]]) {
      const refused = await pb(argv);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('this folder belongs to another account server; sign in there: pb login --api <account server>. This folder\'s account server is https://evil.example.');
    }
    expect(api.requests).toHaveLength(count);

    const out: string[] = [];
    const signedOut = await run(['push', '--dir', folder], { stdout: (t) => out.push(t), stderr: (t) => out.push(t) }, { XDG_CONFIG_HOME: join(dir, 'config') });
    expect([signedOut, out.join('')]).toEqual([1, 'error: Not signed in. Run pb login --api <account server>. This folder\'s account server is https://evil.example.\n']);
  });

  it('refuses a state file naming an odd configuration before any request', async () => {
    await pullTo('--project', PROJECT);
    const stateText = await read('.pb/state.json');
    const count = api.requests.length;
    for (const configuration of ['..', '.', 'Main', 'a b']) {
      await writeFile(join(folder, '.pb/state.json'), stateText.replace('"configuration": "main"', `"configuration": ${JSON.stringify(configuration)}`));
      for (const argv of [['pull', '--dir', folder], ['push', '--dir', folder]]) {
        expect(await pb(argv)).toMatchObject({ code: 1, err: expect.stringContaining('.pb/state.json is not one pb wrote') });
      }
    }
    expect(api.requests).toHaveLength(count);
    expect((await pullTo('--configuration', '..')).code).toBe(2);
  });

  it('keys a retried push like the first try, and another document or base differently', async () => {
    await pullTo('--project', PROJECT);
    await edit('posts/hello.md', 'Title hello', 'Hello again');
    api.refuse = { status: 503, body: { error: { code: 'unavailable', message: 'later' } } };
    await pushFrom();
    await pushFrom();
    await edit('posts/hello.md', 'Hello again', 'Hello once more');
    await pushFrom();
    const keys = pushes().map((request) => request.headers['idempotency-key']);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    const push = { base: 'rev_1x', document: 'doc', message: 'm', folder: 'a' };
    for (const other of [{ base: 'rev_2x' }, { document: 'doc2' }, { message: 'n' }, { folder: 'b' }]) expect(pushKey({ ...push, ...other })).not.toBe(pushKey(push));
    expect(pushes().every((request) => request.headers['if-match'] === '"rev_1x"')).toBe(true);
  });

  it('sends the same push again after a lost answer, which the server replays', async () => {
    await pullTo('--project', PROJECT);
    await writeFile(join(folder, 'posts/idea.md'), '---\nid: post-mine\ntitle: Idea\nroute: /blog/idea\n---\n\nSoon.\n');
    await writeFile(join(folder, 'posts/a-idea.md'), '---\ntitle: A idea\nroute: /blog/a-idea\n---\n\nSoon.\n');
    const lost: PlatformFetch = async (url, init) => {
      await fetch(url, init);
      throw new Error('connection reset');
    };
    expect((await pb(['push', '--dir', folder], { fetch: lost })).err).toContain('Could not reach the account server');
    expect(await read('posts/a-idea.md')).toMatch(/^---\nid: "post-/);
    expect(await pushFrom()).toMatchObject({ code: 0, out: expect.stringContaining('Pushed 2 added to main as rev_2x.') });
    expect(api.revisions).toHaveLength(2);
    const [first, second] = pushes();
    expect(second!.headers['idempotency-key']).toBe(first!.headers['idempotency-key']);
    expect(await pushFrom()).toMatchObject({ code: 0, out: 'Nothing to push.\n' });
  });

  it('keeps an edit saved while the push was on its way', async () => {
    await pullTo('--project', PROJECT);
    await writeFile(join(folder, 'posts/idea.md'), '---\ntitle: Idea\nroute: /blog/idea\n---\n\nSoon.\n');
    const meanwhile: PlatformFetch = async (url, init) => {
      if (init.method === 'POST') await edit('posts/idea.md', 'Soon.', 'Later.');
      return fetch(url, init);
    };
    expect((await pb(['push', '--dir', folder], { fetch: meanwhile })).code).toBe(0);
    expect(headDoc().content!.posts[2]!.body).toBe('Soon.');
    expect(await read('posts/idea.md')).toMatch(new RegExp(`^---\nid: "${headDoc().content!.posts[2]!.id}"\n[^]*\n\nLater[.]\n$`));
    expect(await pushFrom()).toMatchObject({ code: 0, out: expect.stringContaining('Pushed 1 changed') });
    expect(headDoc().content!.posts[2]!.body).toBe('Later.');
  });

  it('refuses while any .remote.md is beside the files, recorded or not', async () => {
    await pullTo('--project', PROJECT);
    await writeFile(join(folder, 'posts/hello.remote.md'), 'theirs');
    await edit('posts/hello.md', 'Title hello', 'Mine');
    expect((await pushFrom()).err).toContain('Resolve the conflicts first: posts/hello.md (the server\'s version is posts/hello.remote.md)');
    expect(pushes()).toHaveLength(0);
  });

  it('refuses to push a document larger than pb reads back', async () => {
    const body = 'a'.repeat(200_000);
    serverPush(makeDoc(Array.from({ length: 40 }, (_, i) => post(`p${i}`, { body }))));
    await pullTo('--project', PROJECT);
    for (const name of ['x', 'y', 'z']) await writeFile(join(folder, `posts/${name}.md`), `---\ntitle: ${name}\nroute: /blog/${name}\n---\n\n${body}\n`);
    expect(await pushFrom()).toMatchObject({ code: 1, err: expect.stringContaining('The document to push would be larger than 8 MiB') });
    expect(pushes()).toHaveLength(0);
  });

  it('escapes what the server sends, and never prints the token', async () => {
    await pullTo('--project', PROJECT);
    serverPush(makeDoc([post('hello'), post('second'), post('evil\u001b[2J', { route: '/blog/x\u001b]0;owned\u0007' })]));
    const pulled = await pullTo();
    expect(pulled.code).toBe(0);
    expect(pulled.out).toContain('"evil\\u001b[2J"');
    // The state it wrote for that id reads back.
    expect((await pullTo()).out).toContain('Already up to date');
    serverPush(makeDoc());
    expect((await pullTo()).code).toBe(0);
    api.refuse = { status: 422, body: { error: { code: 'invalid-document', message: 'Bad\u001b[31m', issues: [{ path: '/x\u001b[2J', message: '\u009bno' }] } } };
    await edit('posts/hello.md', 'Title hello', 'Mine');
    const refused = await pushFrom('--json');
    expect(refused.code).toBe(1);
    api.refuse = { status: 418, body: { error: { code: 'constructor' } } };
    const odd = await pushFrom();
    expect(odd.err).toContain('The account server answered 418.');
    api.refuse = { status: 422, body: { error: { message: 'Invalid.', issues: [null, 'x', { path: 3, message: 'no path' }, { path: '/a', message: 'bad' }] } } };
    expect((await pushFrom()).err).toBe('error: Invalid.\n  : no path\n  /a: bad\n');
    for (const output of [pulled, refused, odd]) {
      expect((output.out + output.err).replace(/\n/g, '')).not.toMatch(/\p{Cc}/u);
      expect(output.out + output.err).not.toContain(TOKEN);
    }
  });

  it('takes the current folder once pulled, and refuses a folder it did not pull', async () => {
    expect((await pb(['push'])).err).toContain('Missing --dir');
    await pullTo('--project', PROJECT);
    const cwd = process.cwd();
    process.chdir(folder);
    try {
      expect(await pb(['push'])).toMatchObject({ code: 0, out: 'Nothing to push.\n' });
      expect((await pb(['pull'])).out).toContain('Already up to date');
    } finally {
      process.chdir(cwd);
    }
    const exported = join(dir, 'exported');
    await writeFile(join(dir, 'doc.json'), JSON.stringify(makeDoc()));
    expect((await pb(['content', 'export', join(dir, 'doc.json'), '--dir', exported])).code).toBe(0);
    expect((await pb(['push', '--dir', exported])).err).toContain('was exported from ../doc.json: use pb content import');
    expect((await pb(['pull', '--dir', exported])).err).toContain('was exported from ../doc.json');
    expect((await pb(['push', '--dir', join(dir, 'none')])).err).toContain('was not pulled: run pb pull --project');
    expect((await pb(['content', 'import', join(dir, 'doc.json'), '--dir', folder])).err).toContain(`is synced with ${api.url}: use pb pull and pb push`);
  });
});

describe('reading the configuration\'s document', () => {
  const answer = (body: string | Uint8Array, headers: Record<string, string>): PlatformFetch => async (url) =>
    url.endsWith('/projects') ? Response.json({ items: [{ id: PROJECT, name: 'blog' }] }) : new Response(body, { headers });

  it('refuses a document without a revision, or larger than 8 MiB however it is sent', async () => {
    expect((await pullTo('--project', PROJECT)).code).toBe(0);
    await rm(folder, { recursive: true });
    const noTag = await pb(['pull', '--project', PROJECT, '--dir', folder], { fetch: answer('{}', { ETag: '"nope"' }) });
    expect(noTag.err).toContain('without the revision it is');
    const big = new Uint8Array(8 * 1024 * 1024 + 1);
    for (const fetch of [answer(big, { ETag: '"rev_1x"' }), answer('{}', { ETag: '"rev_1x"', 'Content-Length': String(big.length) })]) {
      const refused = await pb(['pull', '--project', PROJECT, '--dir', folder], { fetch });
      expect(refused.err).toContain('larger than 8 MiB');
    }
    const unreachable = await pb(['pull', '--project', PROJECT, '--dir', folder], { fetch: async () => Promise.reject(new Error('down')) });
    expect(unreachable.err).toContain('Could not reach the account server');
    // A body that breaks off, and a cancel that fails, are told as the account server's.
    const broken = new ReadableStream({ start: (controller) => controller.error(new TypeError('terminated')) });
    expect((await pb(['pull', '--project', PROJECT, '--dir', folder], { fetch: answer(broken as unknown as Uint8Array, { ETag: '"rev_1x"' }) })).err)
      .toBe('error: The account server stopped sending the document.\n');
    const stuck = () => new ReadableStream({ pull: (controller) => controller.enqueue(big), cancel: () => Promise.reject(new Error('stuck')) });
    const tooLarge: Record<string, string>[] = [{ ETag: '"rev_1x"' }, { ETag: '"rev_1x"', 'Content-Length': String(big.length) }, { ETag: '"nope"' }];
    for (const headers of tooLarge) {
      const refused = await pb(['pull', '--project', PROJECT, '--dir', folder], { fetch: answer(stuck() as unknown as Uint8Array, headers) });
      expect(refused.err).toMatch(/larger than 8 MiB|without the revision it is/);
    }
  });
});
