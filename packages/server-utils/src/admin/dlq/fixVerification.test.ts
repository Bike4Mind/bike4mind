import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ recordCheck: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ dlqFixLinkRepository: { recordCheck: h.recordCheck } }));

import { checkFixPr, parseFixPrUrl, verifyFixLink } from './fixVerification';

const merge = 'a'.repeat(40);
const running = 'b'.repeat(40);
const pr = { repository: 'owner/repo', pullNumber: 7 };

function githubReturning(pull: unknown, compare?: unknown) {
  return vi.fn(async (url: string | URL | Request) => {
    const body = String(url).includes('/compare/') ? compare : pull;
    return { ok: body !== undefined, json: async () => body } as Response;
  });
}

describe('parseFixPrUrl', () => {
  it('accepts only github.com pull request URLs', () => {
    expect(parseFixPrUrl('https://github.com/owner/repo/pull/7')).toEqual(pr);
    expect(parseFixPrUrl(' https://github.com/owner/repo/pull/7/ ')).toEqual(pr);
    for (const url of [
      'http://github.com/owner/repo/pull/7',
      'https://github.com.evil.test/owner/repo/pull/7',
      'https://github.com/owner/repo/issues/7',
      'https://github.com/owner/repo/pull/0',
      'https://github.com/owner/../pull/7',
      'https://github.com/owner/repo/pull/7?x=1',
    ])
      expect(parseFixPrUrl(url)).toBeNull();
  });
});

describe('checkFixPr', () => {
  it('verifies a merged PR whose merge commit the running commit contains', async () => {
    const fetchImpl = githubReturning({ merged: true, merge_commit_sha: merge }, { status: 'ahead' });
    expect(await checkFixPr(pr, running, fetchImpl)).toEqual({ status: 'verified', mergeCommit: merge });
    expect(fetchImpl.mock.calls[1][0]).toBe(
      `https://api.github.com/repos/owner/repo/compare/${merge}...${running}?per_page=1`
    );
  });
  it('verifies when the consumer runs the merge commit itself', async () => {
    const fetchImpl = githubReturning({ merged: true, merge_commit_sha: running });
    expect((await checkFixPr(pr, running, fetchImpl)).status).toBe('verified');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it.each([
    ['an unmerged PR', { merged: false, merge_commit_sha: merge }, { status: 'ahead' }],
    ['a PR without a merge commit', { merged: true, merge_commit_sha: null }, { status: 'ahead' }],
    ['a running commit behind the fix', { merged: true, merge_commit_sha: merge }, { status: 'behind' }],
    ['diverged history', { merged: true, merge_commit_sha: merge }, { status: 'diverged' }],
    ['a failed compare', { merged: true, merge_commit_sha: merge }, undefined],
    ['a PR that cannot be read', undefined, undefined],
  ])('leaves %s unverified', async (_name, pull, compare) => {
    expect((await checkFixPr(pr, running, githubReturning(pull, compare))).status).toBe('unverified');
  });
  it('reports a network error as a GitHub error, not as unverified', async () => {
    expect((await checkFixPr(pr, running, vi.fn().mockRejectedValue(new Error('offline')))).status).toBe('error');
  });
  it.each([403, 429, 500, 502])('reports HTTP %i as a GitHub error', async status => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status, json: async () => ({}) }) as Response);
    expect((await checkFixPr(pr, running, fetchImpl)).status).toBe('error');
  });
  it('reports a rate-limited compare as a GitHub error', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/compare/')
        ? ({ ok: false, status: 429, json: async () => ({}) } as Response)
        : ({ ok: true, status: 200, json: async () => ({ merged: true, merge_commit_sha: merge }) } as Response)
    );
    expect((await checkFixPr(pr, running, fetchImpl)).status).toBe('error');
  });
  it('reports an unreadable 200 body as a GitHub error', async () => {
    const fetchImpl = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('aborted');
          },
        }) as unknown as Response
    );
    expect(await checkFixPr(pr, running, fetchImpl)).toEqual({ status: 'error', reason: 'body' });
  });
  it('keeps a 404 as unverified', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }) as Response);
    expect((await checkFixPr(pr, running, fetchImpl)).status).toBe('unverified');
  });
});

describe('verifyFixLink', () => {
  const link = { queueLabel: 'q', signature: 's', ...pr, attachedBy: 'u', attachedAt: new Date() };
  const now = Date.parse('2026-12-01T00:00:00Z');
  beforeEach(() => h.recordCheck.mockReset().mockResolvedValue(undefined));
  it('is unavailable without a link and unverified without a running commit', async () => {
    expect(await verifyFixLink(null, running)).toBe('unavailable');
    expect(await verifyFixLink(link, undefined)).toBe('unverified');
    expect(await verifyFixLink(link, 'unknown')).toBe('unverified');
  });
  it('checks GitHub and stores the result against the running commit', async () => {
    const fetchImpl = githubReturning({ merged: true, merge_commit_sha: merge }, { status: 'ahead' });
    expect(await verifyFixLink(link, running, { now, fetchImpl })).toBe('verified');
    expect(h.recordCheck).toHaveBeenCalledWith(link, {
      runningCommit: running,
      status: 'verified',
      mergeCommit: merge,
      checkedAt: new Date(now),
    });
  });
  it('reuses a verified check for the same commit and rechecks after a redeploy', async () => {
    const verified = {
      ...link,
      check: { runningCommit: running, status: 'verified' as const, checkedAt: new Date(0) },
    };
    const fetchImpl = githubReturning({ merged: false });
    expect(await verifyFixLink(verified, running, { now, fetchImpl })).toBe('verified');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await verifyFixLink(verified, 'c'.repeat(40), { now, fetchImpl })).toBe('unverified');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it.each([429, 502])('does not store or downgrade a verified fix when GitHub answers %i', async status => {
    const verified = {
      ...link,
      check: { runningCommit: running, status: 'verified' as const, checkedAt: new Date(0) },
    };
    const fetchImpl = vi.fn(async () => ({ ok: false, status, json: async () => ({}) }) as Response);
    expect(await verifyFixLink(verified, 'c'.repeat(40), { now, fetchImpl })).toBe('error');
    expect(h.recordCheck).not.toHaveBeenCalled();
  });
  it('returns error and stores nothing when a 200 body cannot be read', async () => {
    const fetchImpl = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('aborted');
          },
        }) as unknown as Response
    );
    expect(await verifyFixLink(link, running, { now, fetchImpl })).toBe('error');
    expect(h.recordCheck).not.toHaveBeenCalled();
  });
  it('does not wait on GitHub again for the same PR right after an error', async () => {
    const other = { ...link, repository: 'owner/hangs' };
    const fetchImpl = vi.fn().mockRejectedValue(new Error('timeout'));
    for (let i = 0; i < 3; i++) expect(await verifyFixLink(other, running, { now, fetchImpl })).toBe('error');
    expect(fetchImpl).toHaveBeenCalledOnce();
    const recovered = githubReturning({ merged: true, merge_commit_sha: running });
    expect(await verifyFixLink(other, running, { now: now + 61_000, fetchImpl: recovered })).toBe('verified');
  });
  it('rechecks an unverified result only after the backoff', async () => {
    const recent = {
      ...link,
      check: { runningCommit: running, status: 'unverified' as const, checkedAt: new Date(now - 60_000) },
    };
    const fetchImpl = githubReturning({ merged: true, merge_commit_sha: running });
    expect(await verifyFixLink(recent, running, { now, fetchImpl })).toBe('unverified');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await verifyFixLink(recent, running, { now: now + 16 * 60_000, fetchImpl })).toBe('verified');
  });
});
