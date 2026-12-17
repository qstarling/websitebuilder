/**
 * What the host reports about itself: request IDs, and Prometheus metrics in the text exposition format.
 *
 * The metrics are written by hand rather than with a client library: the host needs a counter and a histogram,
 * which fit here, and it has no runtime dependencies at all.
 */

import { randomBytes } from 'node:crypto';

export const REQUEST_ID_HEADER = 'X-Request-ID';

/** 1 to 128 letters, digits, `-`, `_`, `.`, `:` and `/`: what proxies send, and nothing that could break a log line. */
const REQUEST_ID = /^[A-Za-z0-9._:/-]{1,128}$/;

/**
 * The ID for a request that arrived with `incoming` in X-Request-ID: that one when it looks like an ID, so a proxy's
 * log and this one share it, or else a new random one. Anything else is replaced, not cleaned.
 */
export function requestId(incoming: string | string[] | undefined): string {
  return typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : randomBytes(16).toString('hex');
}

/** Latency buckets in seconds, from a cached file to a large upload. */
const DEFAULT_BUCKETS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/**
 * The text format's escapes: `\` -> `\\`, newline -> `\n`, and in label values `"` -> `\"`. One pass over the
 * value, so an escape written for one character is never escaped again for another.
 */
const ESCAPES: Readonly<Record<string, string>> = { '\\': '\\\\', '\n': '\\n', '"': '\\"' };
const escapeHelp = (value: string) => value.replace(/[\\\n]/g, (char) => ESCAPES[char] ?? char);
const escapeLabel = (value: string) => value.replace(/[\\\n"]/g, (char) => ESCAPES[char] ?? char);
const formatValue = (value: number) => (value === Infinity ? '+Inf' : String(value));

function labelText(names: readonly string[], values: readonly string[], extra: [string, string][] = []): string {
  const pairs: [string, string][] = [...names.map((name, i): [string, string] => [name, values[i] ?? '']), ...extra];
  return pairs.length === 0 ? '' : `{${pairs.map(([name, value]) => `${name}="${escapeLabel(value)}"`).join(',')}}`;
}

/** The HELP and TYPE lines that open a metric. */
function header(out: string[], name: string, help: string, type: string): void {
  out.push(`# HELP ${name} ${escapeHelp(help)}`, `# TYPE ${name} ${type}`);
}

/** A map's values in the order of their keys, so a scrape is stable. */
const byKey = <T>(map: Map<string, T>): T[] => [...map.keys()].sort().map((key) => map.get(key)!);

interface Metric {
  readonly name: string;
  write(out: string[]): void;
}

/** Counts events by label values. */
export class Counter implements Metric {
  private readonly values = new Map<string, { labels: string[]; value: number }>();

  constructor(readonly name: string, private readonly help: string, private readonly labels: readonly string[]) {}

  inc(...labels: string[]): void {
    const key = JSON.stringify(labels);
    const entry = this.values.get(key) ?? { labels, value: 0 };
    entry.value += 1;
    this.values.set(key, entry);
  }

  write(out: string[]): void {
    header(out, this.name, this.help, 'counter');
    for (const entry of byKey(this.values)) out.push(`${this.name}${labelText(this.labels, entry.labels)} ${entry.value}`);
  }
}

/** Observes values (seconds) into cumulative buckets, by label values. */
export class Histogram implements Metric {
  private readonly series = new Map<string, { labels: string[]; counts: number[]; sum: number; count: number }>();

  constructor(
    readonly name: string,
    private readonly help: string,
    private readonly labels: readonly string[],
    private readonly buckets: readonly number[] = DEFAULT_BUCKETS,
  ) {}

  observe(value: number, ...labels: string[]): void {
    const key = JSON.stringify(labels);
    const entry = this.series.get(key) ?? { labels, counts: this.buckets.map(() => 0), sum: 0, count: 0 };
    this.buckets.forEach((bound, i) => {
      if (value <= bound) entry.counts[i]! += 1;
    });
    entry.sum += value;
    entry.count += 1;
    this.series.set(key, entry);
  }

  write(out: string[]): void {
    header(out, this.name, this.help, 'histogram');
    for (const { labels, counts, sum, count } of byKey(this.series)) {
      this.buckets.forEach((bound, i) => out.push(`${this.name}_bucket${labelText(this.labels, labels, [['le', formatValue(bound)]])} ${counts[i]}`));
      out.push(`${this.name}_bucket${labelText(this.labels, labels, [['le', '+Inf']])} ${count}`);
      out.push(`${this.name}_sum${labelText(this.labels, labels)} ${sum}`, `${this.name}_count${labelText(this.labels, labels)} ${count}`);
    }
  }
}

/** A value read when the metrics are scraped, so it never goes stale. */
export class Sampled implements Metric {
  constructor(readonly name: string, private readonly help: string, private readonly type: 'gauge' | 'counter', private readonly read: () => number) {}

  write(out: string[]): void {
    header(out, this.name, this.help, this.type);
    out.push(`${this.name} ${formatValue(this.read())}`);
  }
}

/** A gauge that is always 1, whose labels say something about the service, such as its version. */
export class Info implements Metric {
  constructor(readonly name: string, private readonly help: string, private readonly labels: Readonly<Record<string, string>>) {}

  write(out: string[]): void {
    header(out, this.name, this.help, 'gauge');
    out.push(`${this.name}${labelText(Object.keys(this.labels), Object.values(this.labels))} 1`);
  }
}

/** A set of metrics written together for a scrape, sorted by name. */
export class Registry {
  private readonly metrics: Metric[] = [];

  counter(name: string, help: string, labels: readonly string[]): Counter {
    return this.add(new Counter(name, help, labels));
  }

  histogram(name: string, help: string, labels: readonly string[], buckets?: readonly number[]): Histogram {
    return this.add(new Histogram(name, help, labels, buckets));
  }

  sampled(name: string, help: string, type: 'gauge' | 'counter', read: () => number): Sampled {
    return this.add(new Sampled(name, help, type, read));
  }

  info(name: string, help: string, labels: Readonly<Record<string, string>>): Info {
    return this.add(new Info(name, help, labels));
  }

  private add<T extends Metric>(metric: T): T {
    this.metrics.push(metric);
    return metric;
  }

  text(): string {
    const out: string[] = [];
    for (const metric of [...this.metrics].sort((a, b) => a.name.localeCompare(b.name))) metric.write(out);
    return `${out.join('\n')}\n`;
  }
}
