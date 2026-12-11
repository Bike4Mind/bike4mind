import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWED_HOSTS, discoverRemoteHosts, remoteHostsFromUrls, validateHostInput } from './sandboxHosts';

describe('DEFAULT_ALLOWED_HOSTS', () => {
  const hosts = DEFAULT_ALLOWED_HOSTS.map(entry => entry.host);

  it('lists the GitHub, git and registry hosts', () => {
    expect(hosts).toEqual(
      expect.arrayContaining([
        'github.com',
        'api.github.com',
        'codeload.github.com',
        '*.githubusercontent.com',
        'ghcr.io',
        'pkg-containers.githubusercontent.com',
        'gitlab.com',
        'registry.npmjs.org',
      ])
    );
  });

  it('leaves out per-run storage hosts', () => {
    expect(hosts.some(host => host.includes('blob.core.windows.net'))).toBe(false);
  });
});

describe('validateHostInput', () => {
  it.each([
    ['github.com', 'github.com'],
    ['  GitHub.COM ', 'github.com'],
    ['*.example.org', '*.example.org'],
    ['api.example.org.', 'api.example.org'],
  ])('accepts %s', (input, host) => {
    expect(validateHostInput(input)).toMatchObject({ ok: true, host });
  });

  it.each([
    [''],
    ['https://github.com'],
    ['github.com/path'],
    ['github.com:443'],
    ['user@github.com'],
    ['github.com?x=1'],
    ['*'],
    ['*.com.*'],
    ['a*.example.com'],
    ['localhost'],
    ['10.0.0.1'],
    ['bad host.com'],
    ['-bad.example.com'],
  ])('rejects %j', input => {
    expect(validateHostInput(input).ok).toBe(false);
  });

  it('stores an internationalized name as punycode and displays both forms', () => {
    const result = validateHostInput('bücher.example');
    expect(result).toMatchObject({ ok: true, host: 'xn--bcher-kva.example' });
    expect(result.ok && result.display).toBe('bücher.example (xn--bcher-kva.example)');
  });
});

describe('remoteHostsFromUrls', () => {
  it('takes the host of https, ssh and scp-style remotes once each', () => {
    expect(
      remoteHostsFromUrls([
        'https://github.com/acme/app.git',
        'git@github.com:acme/app.git',
        'ssh://git@git.example.com/team/app.git',
        'https://Gitea.Example.org/team/app',
      ])
    ).toEqual(['github.com', 'git.example.com', 'gitea.example.org']);
  });

  it('skips local paths and values that are not remotes', () => {
    expect(remoteHostsFromUrls(['/srv/git/app.git', '../sibling', 'not a url', ''])).toEqual([]);
  });
});

describe('discoverRemoteHosts', () => {
  it('reads the project config through the injected reader', async () => {
    const seen: string[] = [];
    const hosts = await discoverRemoteHosts('/work/app', async project => {
      seen.push(project);
      return ['git@gitlab.example.com:team/app.git'];
    });
    expect(seen).toEqual(['/work/app']);
    expect(hosts).toEqual(['gitlab.example.com']);
  });
});
