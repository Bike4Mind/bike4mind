import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isWithin } from './paths';
import { findOnPath, resolveLoginShellVariables, resolveUserPath } from './userPath';

/**
 * The GitHub login a call routed through the sandbox proxy uses (docs/sandbox-network-design.md 4.7). Inside the
 * sandbox gh cannot read its keychain login, so the main process reads the token the way gh itself does
 * (`gh auth token`, outside the sandbox) and hands it to proxied calls that need it. The token lives only in this
 * process's memory and in the environment of those calls: it is never written to disk, logged or returned.
 */

/** The token for github.com, and the gh that read it, which proxied git calls run as their credential helper. */
export type GitHubCredentials = { token: string; gh: string };

export type GitHubCredentialSource = {
  /**
   * The credentials, or null when gh is missing, signed out or slow, or when the gh on PATH lies under one of
   * `writable` (folders a sandboxed command may write), which is then never run. Never throws.
   */
  get: (writable?: readonly string[]) => Promise<GitHubCredentials | null>;
  /** Drops what is cached, so the next `get` reads again. */
  forget?: () => void;
  /** Whether the cached answer, still current, is that there is no login. No I/O. */
  knownMissing?: () => boolean;
};

/** How long a read token is reused (ms): a token gh refreshed or the user revoked is picked up within this. */
const TOKEN_LIFETIME_MS = 10 * 60_000;
/** How long a failed read is reused (ms), so a machine without gh does not run it for every call. */
const MISSING_LIFETIME_MS = 60_000;
const READ_TIMEOUT_MS = 5_000;
/** gh's token forms (`gho_`, `ghp_`, `github_pat_`, ...): anything else is not handed on. */
const TOKEN_SHAPE = /^[A-Za-z0-9_]{20,255}$/;
/**
 * The helper runs through git's shell, and `GIT_CONFIG_PARAMETERS` quotes values in single quotes, so a gh path
 * with any other character is not used.
 */
const SAFE_PROGRAM_PATH = /^\/[A-Za-z0-9._+/-]+$/;

/** The gh the user's PATH runs, with its real path; null when there is none or its path is unsafe for git. */
export async function locateGh(): Promise<{ path: string; real: string } | null> {
  const gh = await findOnPath('gh', await resolveUserPath());
  if (!gh || !SAFE_PROGRAM_PATH.test(gh)) return null;
  const real = await realpath(gh).catch(() => null);
  return real ? { path: gh, real } : null;
}

/** `gh auth token` for github.com from `gh`, run outside the sandbox with the user's own PATH and variables. */
export async function readWithGh(gh: string): Promise<GitHubCredentials | null> {
  const [login, path] = await Promise.all([resolveLoginShellVariables(), resolveUserPath()]);
  const env = { ...login, ...process.env, PATH: path };
  const stdout = await new Promise<string | null>(resolve => {
    execFile(
      gh,
      ['auth', 'token', '--hostname', 'github.com'],
      { env, timeout: READ_TIMEOUT_MS, windowsHide: true },
      (error, out) => resolve(error ? null : String(out))
    );
  });
  const token = stdout?.trim() ?? '';
  return TOKEN_SHAPE.test(token) ? { token, gh } : null;
}

/**
 * A cheap sign of gh's sign-in state: the modification time and size of its hosts file, which `gh auth login`,
 * `logout` and `switch` rewrite. Only stat'd, never read. Null when it cannot be read, and then nothing is cached.
 */
export async function ghLoginSignal(): Promise<string | null> {
  const env = { ...(await resolveLoginShellVariables()), ...process.env };
  const folder = env.GH_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'gh');
  const hosts = await stat(join(folder, 'hosts.yml')).catch(() => null);
  return hosts ? `${hosts.mtimeMs}:${hosts.size}` : null;
}

/** Whether any of `paths` lies under one of `roots`, as given or with links resolved. */
async function underAny(roots: readonly string[], paths: readonly string[]): Promise<boolean> {
  const resolved = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  return [...roots, ...resolved].some(root => paths.some(path => isWithin(root, path)));
}

type CachedLogin = { credentials: GitHubCredentials | null; until: number; signal: string };

/**
 * Reads once and reuses the answer for a short while; concurrent callers share one read. gh is located before
 * every answer, so a gh a sandboxed command could have planted is never run, and never handed out from the cache.
 * The answer is reused only while gh's sign-in state (`ghLoginSignal`) is unchanged, so it follows the account.
 */
export class GitHubTokenCache implements GitHubCredentialSource {
  private value: CachedLogin | null = null;
  private reading: { signal: string | null; login: Promise<GitHubCredentials | null> } | null = null;

  constructor(
    private readonly read: (gh: string) => Promise<GitHubCredentials | null> = readWithGh,
    private readonly now: () => number = Date.now,
    private readonly locate: () => Promise<{ path: string; real: string } | null> = locateGh,
    private readonly signal: () => Promise<string | null> = ghLoginSignal
  ) {}

  forget(): void {
    this.value = null;
    this.reading = null;
  }

  knownMissing(): boolean {
    return this.value !== null && this.value.credentials === null && this.now() < this.value.until;
  }

  async get(writable: readonly string[] = []): Promise<GitHubCredentials | null> {
    const gh = await this.locate().catch(() => null);
    if (!gh || (await underAny(writable, [gh.path, gh.real]))) return null;
    const signal = await this.signal().catch(() => null);
    const cached = this.value;
    const fresh = cached !== null && signal !== null && cached.signal === signal && this.now() < cached.until;
    if (fresh && (cached.credentials === null || cached.credentials.gh === gh.path)) return cached.credentials;
    if (this.reading && this.reading.signal === signal) return this.reading.login;
    const reading = {
      signal,
      login: this.read(gh.path)
        .catch(() => null)
        .then(credentials => {
          if (this.reading !== reading) return credentials;
          this.reading = null;
          const lifetime = credentials ? TOKEN_LIFETIME_MS : MISSING_LIFETIME_MS;
          this.value = signal === null ? null : { credentials, until: this.now() + lifetime, signal };
          return credentials;
        }),
    };
    this.reading = reading;
    return reading.login;
  }
}
