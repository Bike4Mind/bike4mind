import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  mockOctokit: { request: vi.fn(), paginate: vi.fn() },
}));

const mockConfig: Record<string, string | undefined> = {};
vi.mock('../../../utils/config', () => ({
  Config: new Proxy({}, { get: (_, key: string) => mockConfig[key] }),
}));

vi.mock('@octokit/rest', () => ({
  Octokit: vi.fn(function () {
    return h.mockOctokit;
  }),
}));
vi.mock('@octokit/auth-app', () => ({ createAppAuth: vi.fn() }));

import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import {
  getGitHubLakeAppConfig,
  deleteInstallation,
  listInstallerVisibleRepositories,
  listUserInstallations,
  getInstallation,
  getInstallationOctokit,
  getRepository,
  connectingAccountCanRead,
  getBranchHeadSha,
  getRecursiveTree,
  getBlobBytes,
  gitHubErrorStatus,
  gitHubRateLimitDelaySeconds,
  type GitHubLakeAppConfig,
} from './lakeAppClient';

const CONFIG: GitHubLakeAppConfig = {
  appId: 'app-1',
  slug: 'test-lake-app',
  privateKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----',
  clientId: 'client-1',
  clientSecret: 'secret-1',
};

const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

describe('getGitHubLakeAppConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.GITHUB_LAKE_APP_ID = 'app-1';
    mockConfig.GITHUB_LAKE_APP_SLUG = 'test-lake-app';
    mockConfig.GITHUB_LAKE_APP_PRIVATE_KEY = 'line1\\nline2';
    mockConfig.GITHUB_LAKE_APP_CLIENT_ID = 'client-1';
    mockConfig.GITHUB_LAKE_APP_CLIENT_SECRET = 'secret-1';
  });

  it('returns the config when every secret is set', () => {
    expect(getGitHubLakeAppConfig()).toEqual({
      appId: 'app-1',
      slug: 'test-lake-app',
      privateKey: 'line1\nline2',
      clientId: 'client-1',
      clientSecret: 'secret-1',
    });
  });

  it.each([
    'GITHUB_LAKE_APP_ID',
    'GITHUB_LAKE_APP_SLUG',
    'GITHUB_LAKE_APP_PRIVATE_KEY',
    'GITHUB_LAKE_APP_CLIENT_ID',
    'GITHUB_LAKE_APP_CLIENT_SECRET',
  ])('returns null when %s is the literal "not-configured"', key => {
    mockConfig[key] = 'not-configured';
    expect(getGitHubLakeAppConfig()).toBeNull();
  });

  it('returns null when a secret is undefined', () => {
    mockConfig.GITHUB_LAKE_APP_PRIVATE_KEY = undefined;
    expect(getGitHubLakeAppConfig()).toBeNull();
  });

  it('converts literal \\n escapes in the private key into real newlines', () => {
    mockConfig.GITHUB_LAKE_APP_PRIVATE_KEY = '-----BEGIN KEY-----\\nabc\\n-----END KEY-----';
    expect(getGitHubLakeAppConfig()?.privateKey).toBe('-----BEGIN KEY-----\nabc\n-----END KEY-----');
  });
});

describe('deleteInstallation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves without throwing when the installation is already gone (404)', async () => {
    h.mockOctokit.request.mockRejectedValue(notFound());
    await expect(deleteInstallation(CONFIG, 42)).resolves.toBeUndefined();
  });

  it('rethrows any other error', async () => {
    const err = Object.assign(new Error('server error'), { status: 500 });
    h.mockOctokit.request.mockRejectedValue(err);
    await expect(deleteInstallation(CONFIG, 42)).rejects.toBe(err);
  });

  it('calls the delete-installation endpoint with the installation id', async () => {
    h.mockOctokit.request.mockResolvedValue({});
    await deleteInstallation(CONFIG, 42);
    expect(h.mockOctokit.request).toHaveBeenCalledWith('DELETE /app/installations/{installation_id}', {
      installation_id: 42,
    });
  });
});

describe('listInstallerVisibleRepositories', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps the paginated repositories to id/fullName/defaultBranch/private', async () => {
    h.mockOctokit.paginate.mockResolvedValue([
      { id: 1, full_name: 'acme/one', default_branch: 'main', private: true },
      { id: 2, full_name: 'acme/two', default_branch: 'trunk', private: false },
    ]);
    await expect(listInstallerVisibleRepositories('user-token', 42)).resolves.toEqual([
      { id: 1, fullName: 'acme/one', defaultBranch: 'main', private: true },
      { id: 2, fullName: 'acme/two', defaultBranch: 'trunk', private: false },
    ]);
  });

  it('returns null when the user cannot see the installation (404)', async () => {
    h.mockOctokit.paginate.mockRejectedValue(notFound());
    await expect(listInstallerVisibleRepositories('user-token', 42)).resolves.toBeNull();
  });

  it('rethrows any other error', async () => {
    const err = Object.assign(new Error('rate limited'), { status: 429 });
    h.mockOctokit.paginate.mockRejectedValue(err);
    await expect(listInstallerVisibleRepositories('user-token', 42)).rejects.toBe(err);
  });
});

describe('listUserInstallations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps a personal account installation to accountType User, with its settings URL', async () => {
    h.mockOctokit.paginate.mockResolvedValue([
      {
        id: 10,
        account: { id: 501, login: 'octocat', type: 'User' },
        html_url: 'https://github.com/settings/installations/10',
        repository_selection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
      },
    ]);
    await expect(listUserInstallations('user-token')).resolves.toEqual([
      {
        id: 10,
        accountLogin: 'octocat',
        accountId: 501,
        accountType: 'User',
        settingsUrl: 'https://github.com/settings/installations/10',
        repositorySelection: 'selected',
        permissions: { contents: 'read', metadata: 'read' },
      },
    ]);
  });

  it('maps an organization account installation to accountType Organization', async () => {
    h.mockOctokit.paginate.mockResolvedValue([
      {
        id: 11,
        account: { login: 'acme', type: 'Organization' },
        html_url: 'https://github.com/organizations/acme/settings/installations/11',
        repository_selection: 'all',
        permissions: { contents: 'read' },
      },
    ]);
    await expect(listUserInstallations('user-token')).resolves.toEqual([
      expect.objectContaining({ id: 11, accountLogin: 'acme', accountType: 'Organization' }),
    ]);
  });

  it('falls back to the account slug and Organization type when there is no login (e.g. a bot account)', async () => {
    h.mockOctokit.paginate.mockResolvedValue([
      {
        id: 12,
        account: { slug: 'some-bot', type: 'Bot' },
        html_url: 'https://github.com/settings/installations/12',
        repository_selection: 'selected',
        permissions: {},
      },
    ]);
    await expect(listUserInstallations('user-token')).resolves.toEqual([
      expect.objectContaining({ accountLogin: 'some-bot', accountType: 'Organization' }),
    ]);
  });

  it('maps a missing account to a null accountId rather than inventing one', async () => {
    h.mockOctokit.paginate.mockResolvedValue([
      {
        id: 13,
        account: null,
        html_url: 'https://github.com/settings/installations/13',
        repository_selection: 'selected',
        permissions: {},
      },
    ]);
    await expect(listUserInstallations('user-token')).resolves.toEqual([
      expect.objectContaining({ id: 13, accountLogin: '', accountId: null }),
    ]);
  });
});

describe('request timeout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.mockOctokit.request.mockResolvedValue({});
    h.mockOctokit.paginate.mockResolvedValue([]);
  });

  // @octokit/request v10 ignores `request.timeout`; only a per-request abort signal stops a hung call.
  it.each([
    ['App', () => deleteInstallation(CONFIG, 42)],
    ['user-token', () => listUserInstallations('user-token')],
  ])('%s client gives every GitHub request an abort signal instead of the ignored request.timeout', async (_, call) => {
    await call();
    const { request } = vi.mocked(Octokit).mock.lastCall![0] as { request: { fetch?: typeof fetch; timeout?: number } };
    expect(request.timeout).toBeUndefined();

    const globalFetch = vi.fn<typeof fetch>(async () => new Response('{}'));
    vi.stubGlobal('fetch', globalFetch);
    try {
      await request.fetch!('https://api.github.com/rate_limit', { method: 'GET' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(globalFetch.mock.lastCall![1]!.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('getInstallation', () => {
  beforeEach(() => vi.clearAllMocks());

  const installationData = (account: unknown) => ({
    data: { id: 42, account, repository_selection: 'selected', permissions: { contents: 'read' } },
  });

  it('maps the account id and login', async () => {
    vi.mocked(createAppAuth).mockReturnValue(vi.fn() as never);
    h.mockOctokit.request.mockResolvedValueOnce(installationData({ id: 9001, login: 'acme' }));
    await expect(getInstallation(CONFIG, 42)).resolves.toEqual(
      expect.objectContaining({ id: 42, accountLogin: 'acme', accountId: 9001 })
    );
  });

  it('records a null accountId when the installation has no account', async () => {
    vi.mocked(createAppAuth).mockReturnValue(vi.fn() as never);
    h.mockOctokit.request.mockResolvedValueOnce(installationData(null));
    await expect(getInstallation(CONFIG, 42)).resolves.toEqual(
      expect.objectContaining({ accountLogin: '', accountId: null })
    );
  });
});

describe('getInstallationOctokit', () => {
  beforeEach(() => vi.clearAllMocks());

  it('mints an installation token scoped to the one bound repository', async () => {
    const auth = vi.fn().mockResolvedValue({ token: 'inst-token' });
    vi.mocked(createAppAuth).mockReturnValue(auth as never);

    const octokit = await getInstallationOctokit(CONFIG, 42, 7);

    expect(createAppAuth).toHaveBeenCalledWith({ appId: 'app-1', privateKey: CONFIG.privateKey });
    expect(auth).toHaveBeenCalledWith({ type: 'installation', installationId: 42, repositoryIds: [7] });
    expect(Octokit).toHaveBeenLastCalledWith(expect.objectContaining({ auth: 'inst-token' }));
    expect(octokit).toBe(h.mockOctokit);
  });

  // Without a `log`, Octokit's request log sends access-loss 404s to console.error, which pages.
  it('passes the warn-routing request log to both the App and the token client', async () => {
    vi.mocked(createAppAuth).mockReturnValue(vi.fn().mockResolvedValue({ token: 'inst-token' }) as never);
    h.mockOctokit.request.mockResolvedValueOnce({ data: { id: 42, account: null } });

    await getInstallation(CONFIG, 42);
    await getInstallationOctokit(CONFIG, 42, 7);

    const withLog = expect.objectContaining({ log: expect.objectContaining({ error: expect.any(Function) }) });
    expect(Octokit).toHaveBeenCalledTimes(2);
    expect(Octokit).toHaveBeenNthCalledWith(1, withLog);
    expect(Octokit).toHaveBeenNthCalledWith(2, withLog);
  });

  it('surfaces the 422 GitHub returns when the repository left the installation', async () => {
    const unprocessable = Object.assign(new Error('Unprocessable Entity'), { status: 422 });
    vi.mocked(createAppAuth).mockReturnValue(vi.fn().mockRejectedValue(unprocessable) as never);
    await expect(getInstallationOctokit(CONFIG, 42, 7)).rejects.toMatchObject({ status: 422 });
  });
});

describe('repository reads', () => {
  const octokitWith = (data: unknown) => ({ request: vi.fn().mockResolvedValue({ data }) });

  it('getRepository returns the live full name and default branch', async () => {
    const octokit = octokitWith({ id: 7, full_name: 'acme/renamed', default_branch: 'trunk' });
    await expect(getRepository(octokit as never, 'acme/old', 7)).resolves.toEqual({
      fullName: 'acme/renamed',
      defaultBranch: 'trunk',
    });
    expect(octokit.request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}', { owner: 'acme', repo: 'old' });
  });

  it('getRepository treats a different repository at the stored name as not found', async () => {
    const octokit = octokitWith({ id: 8, full_name: 'acme/old', default_branch: 'main' });
    await expect(getRepository(octokit as never, 'acme/old', 7)).rejects.toMatchObject({ status: 404 });
  });

  it('getBranchHeadSha reads the branch head commit', async () => {
    const octokit = octokitWith({ commit: { sha: 'head-sha' } });
    await expect(getBranchHeadSha(octokit as never, 'acme/docs', 'main')).resolves.toBe('head-sha');
    expect(octokit.request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/branches/{branch}', {
      owner: 'acme',
      repo: 'docs',
      branch: 'main',
    });
  });

  it('getRecursiveTree asks for the recursive tree at the pinned commit', async () => {
    const entries = [{ path: 'a.md', mode: '100644', type: 'blob', sha: 's1', size: 3 }];
    const octokit = octokitWith({ truncated: false, tree: entries });
    await expect(getRecursiveTree(octokit as never, 'acme/docs', 'c1')).resolves.toEqual({ truncated: false, entries });
    expect(octokit.request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
      owner: 'acme',
      repo: 'docs',
      tree_sha: 'c1',
      recursive: 'true',
    });
  });

  it('getBlobBytes decodes base64 content, embedded newlines included', async () => {
    const octokit = octokitWith({ content: 'aGVs\nbG8=\n', encoding: 'base64' });
    await expect(getBlobBytes(octokit as never, 'acme/docs', 's1')).resolves.toEqual(Buffer.from('hello'));
  });
});

describe('connectingAccountCanRead', () => {
  const octokitFor = (...responses: Array<{ data: unknown } | Error>) => {
    const request = vi.fn();
    for (const r of responses) {
      if (r instanceof Error) request.mockRejectedValueOnce(r);
      else request.mockResolvedValueOnce(r);
    }
    return { request };
  };

  it('is false when the account id no longer resolves to a user (404)', async () => {
    const octokit = octokitFor(notFound());
    await expect(connectingAccountCanRead(octokit as never, 'acme/repo', 99)).resolves.toBe(false);
    expect(octokit.request).toHaveBeenCalledTimes(1);
  });

  it('is false when GitHub reports permission none', async () => {
    const octokit = octokitFor({ data: { login: 'jo' } }, { data: { permission: 'none' } });
    await expect(connectingAccountCanRead(octokit as never, 'acme/repo', 99)).resolves.toBe(false);
  });

  it('is true for read, asking about the login resolved from the account id', async () => {
    const octokit = octokitFor({ data: { login: 'jo' } }, { data: { permission: 'read' } });
    await expect(connectingAccountCanRead(octokit as never, 'acme/repo', 99)).resolves.toBe(true);
    expect(octokit.request).toHaveBeenCalledWith('GET /user/{account_id}', { account_id: 99 });
    expect(octokit.request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/collaborators/{username}/permission', {
      owner: 'acme',
      repo: 'repo',
      username: 'jo',
    });
  });

  it('is false when the permission lookup 404s', async () => {
    const octokit = octokitFor({ data: { login: 'jo' } }, notFound());
    await expect(connectingAccountCanRead(octokit as never, 'acme/repo', 99)).resolves.toBe(false);
  });

  it('rethrows a 403 so a passing GitHub error retries instead of cutting the sync off', async () => {
    const forbidden = Object.assign(new Error('Forbidden'), { status: 403 });
    const octokit = octokitFor({ data: { login: 'jo' } }, forbidden);
    await expect(connectingAccountCanRead(octokit as never, 'acme/repo', 99)).rejects.toMatchObject({ status: 403 });
  });
});

describe('gitHubErrorStatus', () => {
  it.each([
    [Object.assign(new Error('x'), { status: 404 }), 404],
    [new Error('plain'), undefined],
    ['not an object', undefined],
    [null, undefined],
  ])('%o -> %s', (error, status) => {
    expect(gitHubErrorStatus(error)).toBe(status);
  });
});

describe('gitHubRateLimitDelaySeconds', () => {
  const now = Date.parse('2026-09-28T12:00:00Z');
  const nowSeconds = now / 1000;
  const httpError = (status: number, headers: Record<string, string>) =>
    Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });

  it('waits until the primary limit resets', () => {
    const error = httpError(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(nowSeconds + 120) });
    expect(gitHubRateLimitDelaySeconds(error, now)).toBe(120);
  });

  it('caps the wait at the 900 s SQS delay ceiling, so a longer wait chains', () => {
    const error = httpError(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(nowSeconds + 7200) });
    expect(gitHubRateLimitDelaySeconds(error, now)).toBe(900);
  });

  it('honors retry-after on a secondary limit even with quota remaining', () => {
    expect(
      gitHubRateLimitDelaySeconds(httpError(403, { 'retry-after': '60', 'x-ratelimit-remaining': '12' }), now)
    ).toBe(60);
    expect(gitHubRateLimitDelaySeconds(httpError(429, { 'retry-after': '30' }), now)).toBe(30);
  });

  it('honors an HTTP-date retry-after header', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const retryAt = new Date(now + 45_000).toUTCString();
      expect(gitHubRateLimitDelaySeconds(httpError(429, { 'retry-after': retryAt }), now)).toBe(45);
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to 60 s when the reset is missing or already past, so deferrals do not burn in seconds', () => {
    expect(gitHubRateLimitDelaySeconds(httpError(403, { 'x-ratelimit-remaining': '0' }), now)).toBe(60);
    const past = httpError(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(nowSeconds - 5) });
    expect(gitHubRateLimitDelaySeconds(past, now)).toBe(60);
    expect(gitHubRateLimitDelaySeconds(httpError(429, {}), now)).toBe(60);
  });

  it('is null for errors that are not rate limits', () => {
    expect(gitHubRateLimitDelaySeconds(httpError(403, { 'x-ratelimit-remaining': '12' }), now)).toBeNull();
    expect(gitHubRateLimitDelaySeconds(httpError(404, {}), now)).toBeNull();
    expect(gitHubRateLimitDelaySeconds(new Error('network'), now)).toBeNull();
  });
});
