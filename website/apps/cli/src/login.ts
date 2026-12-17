/**
 * `pb login`, `pb logout` and `pb whoami`: an API token from pb-api, kept in the credentials file (credentials.ts).
 *
 * `pb login` is a device login: it shows an address of the editor and a code, the person checks the code there and
 * approves (choosing the token's sites and scopes), and the CLI, polling, gets the token. `pb login --with-token`
 * reads a token made in the editor from standard input instead; tokens are never taken as arguments.
 */

import { hostname } from 'node:os';
import { CredentialsError, isApiToken, readCredentials, removeCredentials, writeCredentials } from './credentials.js';
import { PlatformError, createPlatform, normalizeApiUrl, type PlatformFetch } from './platform.js';

type Env = Record<string, string | undefined>;

export interface LoginIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** What login needs from the outside world, replaced in tests. */
export interface LoginDeps {
  fetch?: PlatformFetch;
  sleep?(ms: number): Promise<void>;
  /** Standard input, for --with-token. */
  readStdin?(): Promise<string>;
}

/** The scopes a token can have, which `pb login --scope` may ask for. */
export const SCOPES = ['deploy', 'promote', 'projects:read', 'projects:write'] as const;

/** The editor's approval address, asking it to pre-check `scopes` (the person still chooses). */
function withScopes(verificationUrl: string, scopes: readonly string[]): string {
  if (scopes.length === 0) return verificationUrl;
  return `${verificationUrl}${verificationUrl.includes('?') ? '&' : '?'}${scopes.map((scope) => `scope=${encodeURIComponent(scope)}`).join('&')}`;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** The account server's address: --api, else $PB_API_URL, else the saved one. */
async function apiAddress(api: string | undefined, env: Env): Promise<string> {
  let raw = api ?? env.PB_API_URL;
  if (raw === undefined) {
    try {
      raw = (await readCredentials({ ...env, PB_API_TOKEN: undefined }))?.apiUrl;
    } catch {
      raw = undefined;
    }
  }
  if (raw === undefined) throw new PlatformError('Give the account server\'s address: pb login --api https://builder.example.com');
  const url = normalizeApiUrl(raw);
  if (url === null) throw new PlatformError(`${JSON.stringify(raw)} is not the http(s) address of an account server.`);
  return url;
}

export async function loginCommand(options: { api?: string; withToken: boolean; /** Scopes the approval pre-checks (SCOPES only). */ scopes?: readonly string[] }, io: LoginIo, env: Env, deps: LoginDeps): Promise<number> {
  const apiUrl = await apiAddress(options.api, env);
  const platform = createPlatform(apiUrl, deps.fetch);
  let token: string;
  if (options.withToken) {
    token = (await (deps.readStdin ?? readAllStdin)()).trim();
    if (!isApiToken(token)) {
      io.stderr('error: standard input is not an API token (pbt_…). Make one in the editor: Account, API tokens.\n');
      return 1;
    }
  } else {
    const login = await platform.startLogin(`pb on ${hostname().slice(0, 50)}`);
    io.stderr(
      `To sign in, open ${withScopes(login.verificationUrl, options.scopes ?? [])}\n` +
        `and check that it shows the code ${login.userCode}. Waiting for the approval…\n`,
    );
    const sleep = deps.sleep ?? sleepFor;
    let interval = Math.max(1, login.interval) * 1000;
    const deadline = Date.now() + login.expiresIn * 1000;
    for (;;) {
      await sleep(interval);
      const result = await platform.poll(login.deviceCode);
      if (result.kind === 'approved') {
        token = result.token;
        break;
      }
      if (result.kind === 'slow-down') interval += 5000;
      if (result.kind === 'denied') {
        io.stderr('error: the login was denied in the editor.\n');
        return 1;
      }
      if (result.kind === 'expired' || Date.now() > deadline) {
        io.stderr('error: the login expired before it was approved. Run pb login again.\n');
        return 1;
      }
    }
  }
  // Checked before it is kept: a token for another server, or a revoked one, is refused now rather than at deploy.
  const who = await platform.whoami(token);
  const path = await writeCredentials(env, { apiUrl, token, username: who.user.username });
  io.stdout(`Signed in to ${apiUrl} as ${who.user.username}. The token is in ${path}.\n`);
  return 0;
}

export async function logoutCommand(io: LoginIo, env: Env, deps: LoginDeps): Promise<number> {
  let credentials;
  try {
    credentials = await readCredentials(env);
  } catch (error) {
    if (!(error instanceof CredentialsError)) throw error;
    credentials = null;
  }
  if (credentials !== null) {
    try {
      await createPlatform(credentials.apiUrl, deps.fetch).revoke(credentials.token);
    } catch (error) {
      // An expired or already revoked token needs no revoking; anything else is said, and the file still goes.
      if (!(error instanceof PlatformError && error.status === 401)) {
        io.stderr(`warning: the token could not be revoked (${error instanceof Error ? error.message : String(error)}). Revoke it in the editor: Account, API tokens.\n`);
      }
    }
  }
  const removed = await removeCredentials(env);
  if (credentials?.source === 'environment') io.stderr('note: $PB_API_TOKEN is set; it is revoked now, so unset it.\n');
  io.stdout(credentials === null && !removed ? 'Not signed in.\n' : 'Signed out.\n');
  return 0;
}

export async function whoamiCommand(io: LoginIo, env: Env, deps: LoginDeps): Promise<number> {
  const credentials = await readCredentials(env);
  if (credentials === null) {
    io.stderr('Not signed in. Run pb login --api <account server>.\n');
    return 1;
  }
  const who = await createPlatform(credentials.apiUrl, deps.fetch).whoami(credentials.token);
  const sites = who.token.allSites ? 'all your sites' : who.token.sites.join(', ') || 'no sites';
  io.stdout(
    `${who.user.username} (${who.user.displayName}) on ${credentials.apiUrl}\n` +
      `token "${who.token.name}": ${who.token.scopes.join(', ')} on ${sites}; expires ${who.token.expiresAt}` +
      `${credentials.source === 'environment' ? ' (from $PB_API_TOKEN)' : ''}\n`,
  );
  return 0;
}
