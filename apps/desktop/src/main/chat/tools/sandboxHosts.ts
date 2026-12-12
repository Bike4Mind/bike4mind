import { domainToASCII, domainToUnicode } from 'node:url';
import { execFile } from 'node:child_process';
import { gitArgumentPath, gitCommand, gitCommandEnv, hostGitArgs, quickGitTimeout } from '../../git/hostGitArgs';
import { parseRemoteLocation } from '../../fleet/repository';
import type { AllowedHost } from './sandboxProxy';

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
    execFile(command.file, command.args, { env, timeout: quickGitTimeout(env), windowsHide: true }, (error, stdout) => {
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
