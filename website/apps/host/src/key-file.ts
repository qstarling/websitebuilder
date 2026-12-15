/**
 * The deploy key file, read again when it changes (see watched-text.ts): a rotation adds and later removes keys
 * without restarting the host.
 */

import { parseDeployKeys, type DeployKeys } from './deploy-tokens.js';
import { watchFile, type Watched, type WatchOptions } from './watched-text.js';

export type { WatchOptions } from './watched-text.js';

/** Where the host gets its keys from at each request. */
export interface KeySource {
  current(): DeployKeys;
  /** How many reloads failed, for `pb_host_deploy_keys_reload_failures_total`. */
  reloadFailures?(): number;
}

export type KeyFile = Watched<DeployKeys>;

/** Keys that never change. */
export const fixedKeys = (keys: DeployKeys): KeySource => ({ current: () => keys });

/** Reads the key file, throwing a message to show when it cannot, then keeps it current. */
export const watchKeyFile = (path: string, options: WatchOptions = {}): Promise<KeyFile> =>
  watchFile('the deploy keys', path, parseDeployKeys, options);
