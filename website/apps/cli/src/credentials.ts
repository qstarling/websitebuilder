/**
 * Where `pb login` keeps its API token: `$XDG_CONFIG_HOME/pb/credentials.json` (or `~/.config/pb/…`), readable only
 * by its owner. A file that others can read is refused rather than used, since anyone who can read it can deploy as
 * you. `$PB_API_TOKEN` (with `$PB_API_URL`) takes the place of the file, for CI.
 *
 * Tokens never come from the command line: arguments show up in process listings and shell history.
 */

import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type Env = Record<string, string | undefined>;

export interface Credentials {
  /** pb-api's address, e.g. `https://builder.example.com`. */
  apiUrl: string;
  /** The API token, `pbt_…`. */
  token: string;
  /** Who the token acts for, as pb-api said when it was saved. */
  username?: string;
  /** Where the credentials came from: the file, or the environment. */
  source: 'file' | 'environment';
}

/** A credentials file that cannot be used, with a message to show. */
export class CredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialsError';
  }
}

/** The credentials file's path, or null when the environment names no home or config folder. */
export function credentialsPath(env: Env): string | null {
  const config = env.XDG_CONFIG_HOME?.trim() || (env.HOME?.trim() ? join(env.HOME.trim(), '.config') : '');
  return config === '' ? null : join(config, 'pb', 'credentials.json');
}

/** Whether a string looks like an API token. */
export const isApiToken = (value: string): boolean => /^pbt_[a-z2-7]{8}_[A-Za-z0-9_-]{43}$/.test(value);

/**
 * The credentials to use: `$PB_API_TOKEN` when set, else the file's, else null. Throws a CredentialsError for a file
 * others can read, or one that is not what `pb login` writes.
 */
export async function readCredentials(env: Env): Promise<Credentials | null> {
  const fromEnv = env.PB_API_TOKEN?.trim();
  const path = credentialsPath(env);
  const saved = path === null ? null : await readSaved(path);
  const apiUrl = env.PB_API_URL?.trim() || (typeof saved?.apiUrl === 'string' ? saved.apiUrl : '');
  if (fromEnv) {
    if (!isApiToken(fromEnv)) throw new CredentialsError('$PB_API_TOKEN is not an API token (pbt_…).');
    if (apiUrl === '') throw new CredentialsError('$PB_API_TOKEN is set, so set $PB_API_URL to the account server\'s address too.');
    return { apiUrl, token: fromEnv, source: 'environment' };
  }
  if (saved === null) return null;
  if (typeof saved.token !== 'string' || !isApiToken(saved.token) || apiUrl === '') {
    throw new CredentialsError(`${path} is not what pb login writes; remove it and run pb login again.`);
  }
  return { apiUrl, token: saved.token, source: 'file', ...(typeof saved.username === 'string' ? { username: saved.username } : {}) };
}

/** The saved file's contents, or null when there is none. Refuses a file others can read. */
async function readSaved(path: string): Promise<Partial<Credentials> | null> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile()) throw new CredentialsError(`${path} is not a plain file; remove it and run pb login again.`);
  if ((info.mode & 0o077) !== 0) throw new CredentialsError(`${path} can be read by other users, so it is not used. Run: chmod 600 ${path}`);
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Partial<Credentials>;
  } catch {
    throw new CredentialsError(`${path} is not valid JSON; remove it and run pb login again.`);
  }
}

/** Saves credentials, readable only by their owner, replacing the file in one step. */
export async function writeCredentials(env: Env, credentials: { apiUrl: string; token: string; username: string }): Promise<string> {
  const path = credentialsPath(env);
  if (path === null) throw new CredentialsError('Set $HOME or $XDG_CONFIG_HOME so pb login knows where to keep its token.');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    // Created 0600, so the token is never readable by others, not even for a moment.
    await writeFile(temporary, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return path;
}

/** Deletes the credentials file; whether there was one. */
export async function removeCredentials(env: Env): Promise<boolean> {
  const path = credentialsPath(env);
  if (path === null) return false;
  try {
    await lstat(path);
  } catch {
    return false;
  }
  await rm(path, { force: true });
  return true;
}
