import { afterEach, describe, expect, it } from 'vitest';
import { Registry, requestId } from './observe.js';
import type { LogEntry } from './server.js';
import { TOKEN, startTestHost, type TestHost } from './test/helpers.js';

describe('requestId', () => {
  it('keeps an incoming ID that looks like one, and makes a new one otherwise', () => {
    expect(requestId('proxy-42')).toBe('proxy-42');
    expect(requestId('a/b:c.d_e')).toBe('a/b:c.d_e');
    for (const bad of [undefined, '', 'has space', 'line\nbreak', 'x'.repeat(129), ['a', 'b']]) {
      expect(requestId(bad)).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(requestId(undefined)).not.toBe(requestId(undefined));
  });
});

describe('Registry', () => {
  it('writes counters and histograms in the Prometheus text format, sorted', () => {
    const registry = new Registry();
    const requests = registry.counter('t_requests_total', 'Requests.', ['route', 'status']);
    const latency = registry.histogram('t_latency_seconds', 'Latency\nin seconds.', ['route'], [0.1, 1]);
    requests.inc('GET /x', '200');
    requests.inc('GET /x', '200');
    requests.inc('odd"route\\', '404');
    latency.observe(0.05, 'a');
    latency.observe(0.1, 'a');
    latency.observe(5, 'a');
    expect(registry.text()).toBe([
      '# HELP t_latency_seconds Latency\\nin seconds.',
      '# TYPE t_latency_seconds histogram',
      't_latency_seconds_bucket{route="a",le="0.1"} 2',
      't_latency_seconds_bucket{route="a",le="1"} 2',
      't_latency_seconds_bucket{route="a",le="+Inf"} 3',
      `t_latency_seconds_sum{route="a"} ${0.05 + 0.1 + 5}`,
      't_latency_seconds_count{route="a"} 3',
      '# HELP t_requests_total Requests.',
      '# TYPE t_requests_total counter',
      't_requests_total{route="GET /x",status="200"} 2',
      't_requests_total{route="odd\\"route\\\\",status="404"} 1',
      '',
    ].join('\n'));
  });

  it('escapes backslash, double quote and newline in label values, and backslash and newline in HELP', () => {
    const registry = new Registry();
    // A real newline and the two characters `\` `n` must come out different: `\n` and `\\n`.
    const counter = registry.counter('t_total', 'C:\\dir\\n and "quoted"\nnext line.', ['value']);
    counter.inc('back\\slash "quote" new\nline literal\\n end\\');
    counter.inc('\\"');
    expect(registry.text()).toBe([
      String.raw`# HELP t_total C:\\dir\\n and "quoted"\nnext line.`,
      '# TYPE t_total counter',
      String.raw`t_total{value="\\\""} 1`,
      String.raw`t_total{value="back\\slash \"quote\" new\nline literal\\n end\\"} 1`,
      '',
    ].join('\n'));
  });
});

describe('the host’s access log and metrics', () => {
  let t: TestHost;
  let entries: LogEntry[];
  afterEach(() => t.close());

  async function start() {
    entries = [];
    t = await startTestHost({ log: (entry) => entries.push(entry) });
  }
  /** The access log entries, once the responses' 'finish' events have run. */
  async function requests(): Promise<LogEntry[]> {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return entries.filter((entry) => entry.msg === 'request');
  }

  it('logs one structured line per request, with its ID, which the response echoes', async () => {
    await start();
    const kept = await t.request('GET', '/healthz', { headers: { 'X-Request-ID': 'proxy-7' } });
    expect(kept.headers['x-request-id']).toBe('proxy-7');
    const made = await t.request('GET', '/v1/sites/blog', { headers: { 'X-Request-ID': 'no good', authorization: `Bearer ${TOKEN}` } });
    expect(made.headers['x-request-id']).toMatch(/^[0-9a-f]{32}$/);
    const log = await requests();
    expect(log).toEqual([
      expect.objectContaining({ msg: 'request', request_id: 'proxy-7', method: 'GET', route: 'GET /healthz', path: '/healthz', status: 200 }),
      expect.objectContaining({ request_id: made.headers['x-request-id'], route: 'GET /v1/sites/:site', status: 200, host: 'localhost' }),
    ]);
    expect(typeof log[0]!.duration_ms).toBe('number');
  });

  it('never logs the token, query strings or other headers', async () => {
    await start();
    await t.deploy('blog', { 'index.html': 'hi' });
    await t.request('GET', `/v1/sites/blog?token=${TOKEN}`, { headers: { authorization: `Bearer ${TOKEN}`, cookie: `session=${TOKEN}` } });
    await t.request('GET', '/v1/sites/blog', { headers: { authorization: `Bearer ${TOKEN}-wrong` } });
    await t.request('GET', '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } });
    await requests();
    const text = JSON.stringify(entries);
    expect(text).not.toContain(TOKEN);
    expect(entries.some((entry) => entry.msg === 'deploy started')).toBe(true);
  });

  it('serves Prometheus metrics to the token holder', async () => {
    await start();
    await t.request('GET', '/healthz');
    await t.request('GET', '/', { host: 'nobody.example' });
    await t.deploy('blog', { 'index.html': 'hi' }, true);
    await t.request('GET', '/', { host: 'blog.localhost' });

    expect((await t.request('GET', '/metrics')).status).toBe(401);
    const metrics = await t.request('GET', '/metrics', { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(metrics.status).toBe(200);
    expect(metrics.headers['content-type']).toBe('text/plain; version=0.0.4; charset=utf-8');
    for (const line of [
      'pb_host_http_requests_total{route="GET /healthz",status="200"} 1',
      'pb_host_http_requests_total{route="unknown-host",status="421"} 1',
      'pb_host_http_requests_total{route="POST /v1/sites/:site/deploys",status="201"} 1',
      'pb_host_http_requests_total{route="POST /v1/sites/:site/deploys/:id/finish",status="200"} 1',
      'pb_host_http_requests_total{route="site",status="200"} 1',
      'pb_host_http_requests_total{route="GET /metrics",status="401"} 1',
      'pb_host_http_request_duration_seconds_count{route="site"} 1',
      'pb_host_build_info{version="0.1.0-dev",commit=""} 1',
    ]) expect(metrics.text).toContain(`${line}\n`);
  });
});
