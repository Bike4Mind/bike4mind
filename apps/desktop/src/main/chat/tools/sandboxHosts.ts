import { domainToASCII, domainToUnicode } from 'node:url';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { gitArgumentPath, gitCommand, gitCommandEnv, hostGitArgs, quickGitTimeout } from '../../git/hostGitArgs';
import { parseRemoteLocation } from '../../fleet/repository';
import { gitPath } from '../project/git';
import { findAllowedHost, type AllowedHost } from './sandboxProxy';
import { repoKey } from './githubGrant';

/**
 * The hosts a sandboxed command may reach before the user adds any (docs/sandbox-network-design.md 4.3).
 * GitHub's Actions log and artifact storage hosts are deliberately absent: `gh run` forms that follow them
 * route outside the sandbox instead.
 */
export const DEFAULT_ALLOWED_HOSTS: readonly AllowedHost[] = [
  { host: 'github.com' },
  { host: 'api.github.com' },
  { host: 'codeload.github.com' },
  { host: '*.githubusercontent.com' },
  { host: 'ghcr.io' },
  { host: 'pkg-containers.githubusercontent.com' },
  { host: 'gitlab.com' },
  { host: 'bitbucket.org' },
  { host: 'registry.npmjs.org' },
  { host: 'registry.yarnpkg.com' },
  { host: 'pypi.org' },
  { host: 'files.pythonhosted.org' },
  { host: 'crates.io' },
  { host: 'index.crates.io' },
  { host: 'static.crates.io' },
  { host: 'proxy.golang.org' },
  { host: 'sum.golang.org' },
  { host: 'rubygems.org' },
  { host: 'formulae.brew.sh' },
];

export type HostValidation = { ok: true; host: string; display: string } | { ok: false; reason: string };

const LABEL = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/;
const MAX_HOST_LENGTH = 253;

/**
 * Checks a host the user typed: an exact name or a `*.` suffix, with no scheme, path, port, credentials or
 * IP literal. Returns the ASCII (punycode) form that is stored and matched, and a display form for the UI.
 */
export function validateHostInput(input: string): HostValidation {
  const trimmed = input.trim().toLowerCase();
  if (trimmed === '') return { ok: false, reason: 'Enter a host name.' };
  if (/[\s/\\@:?#]/.test(trimmed)) {
    return { ok: false, reason: 'Enter only a host name, with no scheme, path, port or credentials.' };
  }
  const wildcard = trimmed.startsWith('*.');
  const name = (wildcard ? trimmed.slice(2) : trimmed).replace(/\.$/, '');
  if (name.includes('*')) return { ok: false, reason: 'A wildcard is allowed only as a leading "*.".' };
  const ascii = domainToASCII(name);
  if (ascii === '' || ascii.length > MAX_HOST_LENGTH) return { ok: false, reason: 'That is not a valid host name.' };
  const labels = ascii.split('.');
  if (labels.length < 2 || !labels.every(label => label.length <= 63 && LABEL.test(label))) {
    return { ok: false, reason: 'That is not a valid host name.' };
  }
  if (/^\d+$/.test(labels[labels.length - 1])) return { ok: false, reason: 'IP addresses cannot be allowed.' };
  const host = wildcard ? `*.${ascii}` : ascii;
  const unicode = domainToUnicode(ascii);
  return { ok: true, host, display: unicode === ascii ? host : `${wildcard ? '*.' : ''}${unicode} (${host})` };
}

/** The hosts of git remote URLs (https, ssh and scp forms); anything that is not a remote is skipped. */
export function remoteHostsFromUrls(urls: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const url of urls) {
    const host = parseRemoteLocation(url)?.host;
    if (!host) continue;
    const checked = validateHostInput(host);
    if (checked.ok && !checked.host.startsWith('*.')) hosts.add(checked.host);
  }
  return [...hosts];
}

type RemoteUrlReader = (project: string) => Promise<string[]>;

/** For reads whose answer is kept (ms): a slow first read must not be recorded as a project with no remotes. */
const KEPT_READ_TIMEOUT_MS = 10_000;

const readRemoteUrls: RemoteUrlReader = async project => {
  const env = await gitCommandEnv(project);
  const command = await gitCommand(
    project,
    hostGitArgs(
      ['-C', gitArgumentPath(project, project), 'config', '--get-regexp', '^remote\\..*\\.(pushurl|url)$'],
      project
    )
  );
  if (!command) return [];
  return new Promise(resolve => {
    execFile(command.file, command.args, { env, timeout: KEPT_READ_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      if (error) return resolve([]);
      resolve(
        stdout
          .split('\n')
          .map(line => line.slice(line.indexOf(' ') + 1).trim())
          .filter(Boolean)
      );
    });
  });
};

/** The hosts of the project's git remotes, read by the main process from its git config. Empty when none. */
export async function discoverRemoteHosts(project: string, read: RemoteUrlReader = readRemoteUrls): Promise<string[]> {
  return remoteHostsFromUrls(await read(project));
}

/** The scope entry for a remote URL on github.com, or null for any other host or shape. */
export function githubRepoOf(remote: string): string | null {
  const location = parseRemoteLocation(remote);
  if (!location || location.host.toLowerCase() !== 'github.com') return null;
  const segments = location.path.split('/').filter(Boolean);
  if (segments.length !== 2) return null;
  return repoKey(segments[0] as string, segments[1] as string);
}

/**
 * The URLs git itself uses for a remote of the repository at `folder`, with `insteadOf` rewrites applied and no
 * network use: `git remote get-url --all <name>`, or for the remote a bare fetch or pull implies (the branch's upstream
 * remote, else origin) `git ls-remote --get-url`. Null when git cannot say: not a repository, no such remote, git
 * missing, a timeout.
 */
export type GitRemoteUrlReader = (folder: string, name: string | null) => Promise<string[] | null>;

/** Runs git in `folder` with the host's git arguments; stdout lines on success, null on any failure or timeout. */
async function gitLines(folder: string, gitArgs: string[], timeoutMs?: number): Promise<string[] | null> {
  const env = await gitCommandEnv(folder);
  const command = await gitCommand(folder, hostGitArgs(['-C', gitArgumentPath(folder, folder), ...gitArgs], folder));
  if (!command) return null;
  return new Promise(resolve => {
    const timeout = timeoutMs ?? quickGitTimeout(env);
    execFile(command.file, command.args, { env, timeout, windowsHide: true }, (error, stdout) =>
      resolve(
        error
          ? null
          : stdout
              .split('\n')
              .map(line => line.trim())
              .filter(Boolean)
      )
    );
  });
}

/** The git folder every worktree and subfolder of the project's repository shares; null when git names none. */
export async function repositoryOf(project: string): Promise<string | null> {
  const lines = await gitLines(
    project,
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    KEPT_READ_TIMEOUT_MS
  );
  // git older than 2.31 echoes the option it does not know and prints a relative path.
  const common = lines?.length === 1 ? gitPath(project, lines[0] as string) : null;
  return common && isAbsolute(common) ? common : null;
}

/** Whether `remotes.<name>` is set: `git fetch <name>` then fetches a group of remotes, not the one remote. */
async function namesRemoteGroup(folder: string, name: string): Promise<boolean> {
  return (await gitLines(folder, ['config', '--get', '--', `remotes.${name}`])) !== null;
}

export const readGitRemoteUrls: GitRemoteUrlReader = async (folder, name) => {
  let remote = name;
  if (remote === null) {
    // `fetch.all` makes a bare fetch contact every remote, not only the one resolved below.
    if ((await gitLines(folder, ['config', '--type=bool', '--get', 'fetch.all']))?.[0] === 'true') return null;
    // The remote a bare fetch or pull uses: the branch's upstream remote, else origin.
    const branch = (await gitLines(folder, ['symbolic-ref', '--short', '-q', 'HEAD']))?.[0];
    const upstream = branch ? await gitLines(folder, ['config', '--get', '--', `branch.${branch}.remote`]) : null;
    remote = upstream?.[0] ?? 'origin';
  }
  if (await namesRemoteGroup(folder, remote)) return null;
  const urls = await gitLines(
    folder,
    name === null ? ['ls-remote', '--get-url'] : ['remote', 'get-url', '--all', name]
  );
  return urls && urls.length > 0 ? urls : null;
};

/**
 * Whether git config in `folder` holds a `url.<base>.insteadOf` rule naming github.com or a `remote.<name>.proxy`, or
 * cannot be read. git applies one such rule per URL and prefers the user's on a tie, and a remote's proxy beats the
 * empty one a read-grant call sets, so either may take the fetch away from the call's server (design 4.11).
 */
export async function rewritesGitHubUrls(folder: string): Promise<boolean> {
  const lines = await gitLines(folder, ['config', '--list']);
  if (lines === null) return true;
  return lines.some(line => {
    const key = line.slice(0, Math.max(line.indexOf('='), 0)).toLowerCase();
    if (key.startsWith('remote.') && key.endsWith('.proxy')) return true;
    return key.startsWith('url.') && key.endsWith('.insteadof') && line.toLowerCase().includes('github.com');
  });
}

/** Whether the proxy would let a call reach the host of a remote URL. */
export function urlOnAllowlist(allowlist: readonly AllowedHost[], url: string): boolean {
  const host = parseRemoteLocation(url)?.host;
  const checked = host ? validateHostInput(host) : null;
  return checked?.ok === true && findAllowedHost(allowlist, checked.host) !== undefined;
}

/**
 * The project's GitHub repositories (`owner/name`, lower case), from its git remotes as the main process reads them
 * (`githubRepoOf`). The read grant's scope; empty when there are none.
 */
export async function discoverGitHubRepos(project: string, read: RemoteUrlReader = readRemoteUrls): Promise<string[]> {
  const repos = (await read(project)).map(githubRepoOf).filter(repo => repo !== null);
  return [...new Set(repos)];
}
