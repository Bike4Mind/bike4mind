import { domainToASCII, domainToUnicode } from 'node:url';
import { execFile } from 'node:child_process';
import { gitArgumentPath, gitCommand, gitCommandEnv, hostGitArgs, quickGitTimeout } from '../../git/hostGitArgs';
import { parseRemoteLocation } from '../../fleet/repository';
import { findAllowedHost, type AllowedHost } from './sandboxProxy';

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

/** Runs git in `project` with the host's git arguments; the trimmed stdout, or null when git cannot run or fails. */
async function readGitOutput(project: string, gitArgs: string[]): Promise<string | null> {
  const env = await gitCommandEnv(project);
  const command = await gitCommand(
    project,
    hostGitArgs(['-C', gitArgumentPath(project, project), ...gitArgs], project)
  );
  if (!command) return null;
  return new Promise(resolve => {
    execFile(command.file, command.args, { env, timeout: quickGitTimeout(env), windowsHide: true }, (error, stdout) =>
      resolve(error ? null : stdout)
    );
  });
}

const REMOTE_URL_KEYS = '^remote\\..*\\.(pushurl|url)$';

/** `key value` lines of `git config --get-regexp`, as [key, value] pairs. */
function configPairs(output: string | null): [string, string][] {
  return (output ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const space = line.indexOf(' ');
      return space < 0
        ? ([line, ''] as [string, string])
        : ([line.slice(0, space), line.slice(space + 1).trim()] as [string, string]);
    });
}

const readRemoteUrls: RemoteUrlReader = async project =>
  configPairs(await readGitOutput(project, ['config', '--get-regexp', REMOTE_URL_KEYS]))
    .map(([, value]) => value)
    .filter(Boolean);

/** One configured remote: every `url`, and every `pushurl` (which push uses instead of `url` when set). */
export type GitRemoteUrls = { url: string[]; pushurl: string[] };

/**
 * The project's remotes by name, and the remote a bare `git fetch` / `git push` uses (the branch's upstream remote,
 * else `origin`). Read by the main process from git config; used only to classify a call's route.
 */
export type GitRemoteConfig = {
  remotes: ReadonlyMap<string, GitRemoteUrls>;
  fetchRemote: string;
  pushRemote: string;
  /** Whether the proxy would let a call reach this URL's host; a remote URL that fails it is not resolved. */
  allowsUrl?: (url: string) => boolean;
};

/** A `GitRemoteConfig.allowsUrl` for the hosts the proxy allows. */
export function urlOnAllowlist(allowlist: readonly AllowedHost[]): (url: string) => boolean {
  return url => {
    const host = parseRemoteLocation(url)?.host;
    const checked = host ? validateHostInput(host) : null;
    return checked?.ok === true && findAllowedHost(allowlist, checked.host) !== undefined;
  };
}

const GIT_REMOTE_KEY = /^remote\.(.+)\.(url|pushurl)$/;

/** Builds a `GitRemoteConfig` from `git config --get-regexp` pairs (keys as git prints them) and the current branch. */
export function parseGitRemoteConfig(pairs: readonly [string, string][], branch: string | null): GitRemoteConfig {
  const remotes = new Map<string, GitRemoteUrls>();
  let pushDefault: string | undefined;
  let branchRemote: string | undefined;
  let branchPushRemote: string | undefined;
  for (const [key, value] of pairs) {
    if (!value) continue;
    const remote = GIT_REMOTE_KEY.exec(key);
    if (remote) {
      const entry = remotes.get(remote[1] as string) ?? { url: [], pushurl: [] };
      entry[remote[2] === 'url' ? 'url' : 'pushurl'].push(value);
      remotes.set(remote[1] as string, entry);
    } else if (key === 'remote.pushdefault') {
      pushDefault = value;
    } else if (branch !== null && key === `branch.${branch}.remote`) {
      branchRemote = value;
    } else if (branch !== null && key === `branch.${branch}.pushremote`) {
      branchPushRemote = value;
    }
  }
  return {
    remotes,
    fetchRemote: branchRemote ?? 'origin',
    pushRemote: branchPushRemote ?? pushDefault ?? branchRemote ?? 'origin',
  };
}

/** The remote config of the git project at `project`; null when git cannot read it. */
export async function readGitRemoteConfig(project: string): Promise<GitRemoteConfig | null> {
  const output = await readGitOutput(project, [
    'config',
    '--get-regexp',
    `${REMOTE_URL_KEYS}|^remote\\.pushdefault$|^branch\\..*\\.(remote|pushremote)$`,
  ]);
  if (output === null) return null;
  const branch = (await readGitOutput(project, ['symbolic-ref', '--short', '-q', 'HEAD']))?.trim() || null;
  return parseGitRemoteConfig(configPairs(output), branch);
}

/** The hosts of the project's git remotes, read by the main process from its git config. Empty when none. */
export async function discoverRemoteHosts(project: string, read: RemoteUrlReader = readRemoteUrls): Promise<string[]> {
  return remoteHostsFromUrls(await read(project));
}
