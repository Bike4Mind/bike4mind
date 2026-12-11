import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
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

/** Whether any of `paths` lies under one of `roots`, as given or with links resolved. */
async function underAny(roots: readonly string[], paths: readonly string[]): Promise<boolean> {
  const resolved = await Promise.all(roots.map(root => realpath(root).catch(() => root)));
  return [...roots, ...resolved].some(root => paths.some(path => isWithin(root, path)));
}

/**
 * Reads once and reuses the answer for a short while; concurrent callers share one read. gh is located before
 * every answer, so a gh a sandboxed command could have planted is never run, and never handed out from the cache.
 */
export class GitHubTokenCache implements GitHubCredentialSource {
  private value: { credentials: GitHubCredentials | null; until: number } | null = null;
  private reading: Promise<GitHubCredentials | null> | null = null;

  constructor(
    private readonly read: (gh: string) => Promise<GitHubCredentials | null> = readWithGh,
    private readonly now: () => number = Date.now,
    private readonly locate: () => Promise<{ path: string; real: string } | null> = locateGh
  ) {}

  async get(writable: readonly string[] = []): Promise<GitHubCredentials | null> {
    const gh = await this.locate().catch(() => null);
    if (!gh || (await underAny(writable, [gh.path, gh.real]))) return null;
    const cached = this.value && this.now() < this.value.until ? this.value : null;
    if (cached && (cached.credentials === null || cached.credentials.gh === gh.path)) return cached.credentials;
    this.reading ??= this.read(gh.path)
      .catch(() => null)
      .then(credentials => {
        const lifetime = credentials ? TOKEN_LIFETIME_MS : MISSING_LIFETIME_MS;
        this.value = { credentials, until: this.now() + lifetime };
        this.reading = null;
        return credentials;
      });
    return this.reading;
  }
}
