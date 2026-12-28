import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createRelease,
  getCommitRange,
  getLatestRelease,
  getPRWithCommits,
  MAX_CONCURRENT_PR_READS,
  MAX_RATE_LIMIT_RETRIES,
  resolveCommitSha,
} from './githubApi';

const commit = (n: number) => ({
  sha: `s${n}`,
  commit: { message: `m${n}`, author: { name: 'a', email: 'a@example.com', date: '2026-01-01' } },
});

describe('getCommitRange', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv('GITHUB_REPOSITORY', 'acme/repo');
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('follows compare pagination past the 250-commit unpaginated cap', async () => {
    const all = Array.from({ length: 260 }, (_, i) => commit(i));
    fetchMock.mockImplementation(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      const commits = all.slice((page - 1) * 100, page * 100);
      return { ok: true, json: async () => ({ total_commits: all.length, commits }) };
    });

    const result = await getCommitRange('v1', 'v2');

    expect(result).toHaveLength(260);
    expect(result[259].sha).toBe('s259');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toContain('/compare/v1...v2?per_page=100&page=1');
  });

  it('stops on a short page when total_commits is missing', async () => {
    const all = Array.from({ length: 150 }, (_, i) => commit(i));
    fetchMock.mockImplementation(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return { ok: true, json: async () => ({ commits: all.slice((page - 1) * 100, page * 100) }) };
    });

    const result = await getCommitRange('v1', 'v2');

    expect(result).toHaveLength(150);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('resolveCommitSha', () => {
  beforeEach(() => {
    vi.stubEnv('GITHUB_REPOSITORY', 'acme/repo');
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('returns the commit sha the ref points at', async () => {
    const fetchMock = vi.fn(async (_url: string) => ({ ok: true, json: async () => ({ sha: 'f'.repeat(40) }) }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(resolveCommitSha('v1.0.0.2')).resolves.toBe('f'.repeat(40));
    expect(fetchMock.mock.calls[0][0]).toContain('/repos/acme/repo/commits/v1.0.0.2');
  });
});

describe('rate limiting', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const SHA = 'f'.repeat(40);
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const refused = (status: number, headers: Record<string, string> = {}, message = 'Please try again shortly.') =>
    new Response(JSON.stringify({ message }), { status, headers });

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    vi.stubEnv('GITHUB_REPOSITORY', 'acme/repo');
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reads at most MAX_CONCURRENT_PR_READS pull requests at once and returns them all', async () => {
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async url => {
      if (!url.includes('/commits')) return ok({ title: 'feat: x' });
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return ok([{ sha: SHA }]);
    });

    const pending = Promise.all(Array.from({ length: 30 }, (_, i) => getPRWithCommits(i + 1)));
    await vi.runAllTimersAsync();

    expect(await pending).toEqual(Array.from({ length: 30 }, () => ({ title: 'feat: x', commitShas: [SHA] })));
    expect(peak).toBe(MAX_CONCURRENT_PR_READS);
  });

  it('holds the slot until the commit read settles when the details read fails first', async () => {
    let active = 0;
    let peak = 0;
    fetchMock.mockImplementation(async url => {
      if (!url.includes('/commits')) return refused(404);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return ok([{ sha: SHA }]);
    });

    const pending = Promise.all(Array.from({ length: 12 }, (_, i) => getPRWithCommits(i + 1)));
    await vi.runAllTimersAsync();

    expect(await pending).toEqual(Array.from({ length: 12 }, () => null));
    expect(peak).toBe(MAX_CONCURRENT_PR_READS);
  });

  it.each([
    ['a 429 with Retry-After', () => refused(429, { 'retry-after': '7' }), 7_000],
    ['a 403 with Retry-After', () => refused(403, { 'retry-after': '7' }), 7_000],
    [
      'an exhausted quota, until it resets',
      () =>
        refused(403, {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Date.parse('2026-01-01T00:00:30Z') / 1000),
        }),
      30_000,
    ],
  ])('waits exactly as long as GitHub asks after %s', async (_name, response, waitMs) => {
    fetchMock.mockResolvedValueOnce(response()).mockResolvedValueOnce(ok({ sha: SHA }));

    const pending = resolveCommitSha('main');
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toBe(SHA);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('waits at least a minute after a secondary rate limit that names no wait', async () => {
    fetchMock
      .mockResolvedValueOnce(refused(403, {}, 'You have exceeded a secondary rate limit.'))
      .mockResolvedValueOnce(ok({ sha: SHA }));

    const pending = resolveCommitSha('main');
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toBe(SHA);
  });

  it('backs off for longer each time, then fails naming the attempts and the GitHub error', async () => {
    const calledAt: number[] = [];
    fetchMock.mockImplementation(async () => {
      calledAt.push(Date.now());
      return refused(429);
    });

    const failure = expect(resolveCommitSha('main')).rejects.toThrow(
      /Still rate limited after 6 attempts at \/repos\/acme\/repo\/commits\/main\. GitHub API error \(429\).*try again shortly/
    );
    await vi.runAllTimersAsync();
    await failure;

    expect(calledAt).toHaveLength(MAX_RATE_LIMIT_RETRIES + 1);
    const waits = calledAt.slice(1).map((at, i) => at - calledAt[i]);
    expect(waits[0]).toBeGreaterThanOrEqual(1_800);
    waits.slice(1).forEach((wait, i) => expect(wait).toBeGreaterThan(waits[i]));
  });

  it('fails at once when GitHub asks for a wait over the limit', async () => {
    fetchMock.mockResolvedValue(refused(429, { 'retry-after': '3600' }));

    await expect(resolveCommitSha('main')).rejects.toThrow(/asks to wait 3600s, over the 120s limit/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not mistake a rate-limited pull request with 404 in its number for a missing one', async () => {
    fetchMock.mockImplementation(async () => refused(429, { 'retry-after': '3600' }));

    await expect(getPRWithCommits(10404)).rejects.toThrow(/Rate limited at .*\/pulls\/10404/);
  });

  it.each([403, 404, 422, 500])('does not retry a %i that is not a rate limit', async status => {
    fetchMock.mockResolvedValue(refused(status, { 'x-ratelimit-remaining': '4000' }));

    await expect(resolveCommitSha('main')).rejects.toThrow(`GitHub API error (${status})`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resends the same body when creating a release is rate limited', async () => {
    fetchMock.mockResolvedValueOnce(refused(429, { 'retry-after': '1' })).mockResolvedValueOnce(ok({ html_url: 'u' }));

    const pending = createRelease({ tag: 'v2026.01.01.1', name: 'n', body: 'b', targetCommitish: SHA });
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toEqual({ html_url: 'u' });
    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
  });
});

describe('getLatestRelease', () => {
  const PROD_TAG = /^v\d+\.\d+\.\d+\.\d+$/;
  const stubReleases = (tags: string[]) => {
    const fetchMock = vi.fn(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'));
      return new Response(JSON.stringify(tags.slice((page - 1) * 100, page * 100).map(tag_name => ({ tag_name }))));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const packageTags = (count: number) => Array.from({ length: count }, (_, i) => `@acme/pkg@1.0.${i}`);

  beforeEach(() => {
    vi.stubEnv('GITHUB_REPOSITORY', 'acme/repo');
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('finds the newest production release behind a full page of package releases', async () => {
    const fetchMock = stubReleases([...packageTags(130), 'v2026.01.02.1', 'v2026.01.01.1']);

    await expect(getLatestRelease(PROD_TAG)).resolves.toMatchObject({ tag_name: 'v2026.01.02.1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns null once every page has been read without a match', async () => {
    const fetchMock = stubReleases(packageTags(130));

    await expect(getLatestRelease(PROD_TAG)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
