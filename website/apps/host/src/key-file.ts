/**
 * The deploy key file, read again when it changes: a rotation adds and later removes keys without restarting the host.
 * The file is checked every 30 seconds (its modification time and size); a file that cannot be read or parsed keeps
 * the keys read last. Kubernetes swaps a ConfigMap's file by symlink, which this sees as a change too.
 */

import { readFile, stat } from 'node:fs/promises';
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

async function read(path: string): Promise<{ keys: DeployKeys; version: string }> {
  const info = await stat(path);
  return { keys: parseDeployKeys(await readFile(path, 'utf8')), version: `${info.mtimeMs}:${info.size}` };
}

/** Reads the key file, throwing a message to show when it cannot, then keeps it current. */
export async function watchKeyFile(path: string, options: WatchOptions = {}): Promise<KeyFile> {
  let last: { keys: DeployKeys; version: string };
  try {
    last = await read(path);
  } catch (error) {
    throw new Error(`Cannot use the deploy keys ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let failures = 0;
  let busy = false;
  const check = async (): Promise<void> => {
    const info = await stat(path);
    if (`${info.mtimeMs}:${info.size}` !== last.version) last = await read(path);
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    check()
      .catch((error: unknown) => {
        // The version is not taken, so a broken file is tried again at the next check.
        failures += 1;
        options.onError?.(error instanceof Error ? error : new Error(String(error)));
      })
      .finally(() => (busy = false));
  }, options.intervalMs ?? 30_000);
  timer.unref();
  return { current: () => last.keys, reloadFailures: () => failures, close: () => clearInterval(timer) };
}
