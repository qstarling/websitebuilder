/**
 * The deploy key file, read again when it changes: a rotation adds and later removes keys without restarting the host.
 * The file is small, so every 30 seconds it is read and its text compared: an edit that keeps the size and
 * modification time (`cp -p`, a Kubernetes ConfigMap's symlink swap) is seen too. A file that cannot be read or parsed
 * keeps the keys read last, and is counted and reported once, however many checks see it.
 */

import { readFile } from 'node:fs/promises';
import { parseDeployKeys, type DeployKeys } from './deploy-tokens.js';

/** Where the host gets its keys from at each request. */
export interface KeySource {
  current(): DeployKeys;
  /** How many reloads failed, for `pb_host_deploy_keys_reload_failures_total`. */
  reloadFailures?(): number;
}

export interface KeyFile extends KeySource {
  reloadFailures(): number;
  /** Stops checking the file. */
  close(): void;
}

export interface WatchOptions {
  /** How often the file is checked, in milliseconds (default 30 s). */
  intervalMs?: number;
  /** Told about a reload that failed; the last keys stay in use. */
  onError?: (error: Error) => void;
}

/** Keys that never change. */
export const fixedKeys = (keys: DeployKeys): KeySource => ({ current: () => keys });

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Reads the key file, throwing a message to show when it cannot, then keeps it current. */
export async function watchKeyFile(path: string, options: WatchOptions = {}): Promise<KeyFile> {
  let text: string;
  let keys: DeployKeys;
  try {
    text = await readFile(path, 'utf8');
    keys = parseDeployKeys(text);
  } catch (error) {
    throw new Error(`Cannot use the deploy keys ${path}: ${message(error)}`);
  }
  let failures = 0;
  // What the last failed check saw, its text or its error, so a file left broken is counted once.
  let failed: string | undefined;
  const fail = (seen: string, error: unknown) => {
    if (seen === failed) return;
    failed = seen;
    failures += 1;
    options.onError?.(error instanceof Error ? error : new Error(String(error)));
  };
  let busy = false;
  const check = async (): Promise<void> => {
    let next: string;
    try {
      next = await readFile(path, 'utf8');
    } catch (error) {
      return fail(`error: ${message(error)}`, error);
    }
    if (next === text || next === failed) return;
    try {
      keys = parseDeployKeys(next);
    } catch (error) {
      return fail(next, error);
    }
    text = next;
    failed = undefined;
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void check().finally(() => (busy = false));
  }, options.intervalMs ?? 30_000);
  timer.unref();
  return { current: () => keys, reloadFailures: () => failures, close: () => clearInterval(timer) };
}
