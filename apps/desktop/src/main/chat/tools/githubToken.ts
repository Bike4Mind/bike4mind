import { execFile } from 'node:child_process';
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
  /** The credentials, or null when gh is missing, signed out or slow. Never throws. */
  get: () => Promise<GitHubCredentials | null>;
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

/** `gh auth token` for github.com, run outside the sandbox with the user's own PATH and variables. */
export async function readWithGh(): Promise<GitHubCredentials | null> {
  const [login, path] = await Promise.all([resolveLoginShellVariables(), resolveUserPath()]);
  const gh = await findOnPath('gh', path);
  if (!gh || !SAFE_PROGRAM_PATH.test(gh)) return null;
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

/** Reads once and reuses the answer for a short while; concurrent callers share one read. */
export class GitHubTokenCache implements GitHubCredentialSource {
  private value: { credentials: GitHubCredentials | null; until: number } | null = null;
  private reading: Promise<GitHubCredentials | null> | null = null;

  constructor(
    private readonly read: () => Promise<GitHubCredentials | null> = readWithGh,
    private readonly now: () => number = Date.now
  ) {}

  async get(): Promise<GitHubCredentials | null> {
    if (this.value && this.now() < this.value.until) return this.value.credentials;
    this.reading ??= this.read()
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
