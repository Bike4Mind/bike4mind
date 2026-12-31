import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LakeDigestRecipient } from '@bike4mind/common';

const { assertAccess, feed, manage } = vi.hoisted(() => ({
  assertAccess: vi.fn(),
  feed: vi.fn(),
  manage: vi.fn(),
}));
vi.mock('./assertLakeAccess', () => ({ assertLakeAccessWithGrantsById: assertAccess }));
vi.mock('./listLakeFeed', () => ({ listLakeFeed: feed }));
vi.mock('./manageRule', () => ({ canManageLake: manage }));

import { runLakeDigest, type RunLakeDigestDeps } from './runLakeDigest';

const NOW = new Date('2026-12-10T13:00:00.000Z');
const WINDOW_END = NOW.getTime() - 5 * 60_000;
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const sub = (userId: string, lakeId: string, over: Record<string, unknown> = {}) => ({
  id: `${userId}-${lakeId}`,
  userId,
  dataLakeId: lakeId,
  cadence: 'daily' as const,
  coveredThrough: new Date(NOW.getTime() - 24 * 3600_000),
  lastProcessedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});
const recipient = (id: string, over: Partial<LakeDigestRecipient> = {}): LakeDigestRecipient => ({
  id,
  email: `${id}@example.test`,
  isAdmin: false,
  tags: [],
  lastCreditsPurchasedAt: undefined,
  serviceAccountOrganizationId: undefined,
  ...over,
});
const fileItem = (id: string, at: Date, fileName = `${id}.pdf`) => ({
  kind: 'file_added' as const,
  id,
  at: at.toISOString(),
  fabFileId: id,
  fileName,
});

function setup(opts: {
  subs: ReturnType<typeof sub>[];
  recipients?: LakeDigestRecipient[];
  unsubscribed?: string[];
  claim?: (userId: string) => Promise<boolean>;
  send?: () => Promise<unknown>;
  budgetMs?: number;
  now?: () => Date;
}) {
  const recipients = opts.recipients ?? [...new Set(opts.subs.map(s => s.userId))].map(id => recipient(id));
  const recordProcessed = vi.fn().mockResolvedValue(undefined);
  const claim = vi.fn(opts.claim ?? (async () => true));
  const release = vi.fn().mockResolvedValue(undefined);
  const sendEmail = vi.fn(opts.send ?? (async () => ({ queued: true })));
  const countPendingByLakes = vi.fn().mockResolvedValue({});
  const getSettingsValue = vi.fn().mockResolvedValue(true);
  const deps: RunLakeDigestDeps = {
    db: {
      subscriptions: { listAll: vi.fn().mockResolvedValue(opts.subs), recordProcessed },
      claims: { claim, release },
      users: { findDigestRecipientsByIds: vi.fn(async (ids: string[]) => recipients.filter(r => ids.includes(r.id))) },
      emailPreferences: { findGloballyUnsubscribedEmails: vi.fn().mockResolvedValue(opts.unsubscribed ?? []) },
      dataLakes: {} as RunLakeDigestDeps['db']['dataLakes'],
      dataLakeAccessGrants: {} as RunLakeDigestDeps['db']['dataLakeAccessGrants'],
      settings: { getSettingsValue } as unknown as RunLakeDigestDeps['db']['settings'],
      feed: {} as RunLakeDigestDeps['db']['feed'],
      proposals: { countPendingByLakes },
    },
    buildAccessContext: vi.fn(async () => ({}) as never),
    signUnsubscribeToken: (userId, lakeId) => `t:${userId}:${lakeId}`,
    mailer: { sendEmail },
    appUrl: 'https://app.example.test',
    now: opts.now ?? (() => NOW),
    budgetMs: opts.budgetMs,
  };
  return { deps, recordProcessed, claim, release, sendEmail, countPendingByLakes, getSettingsValue };
}

beforeEach(() => {
  vi.clearAllMocks();
  assertAccess.mockImplementation(async (lakeId: string) => ({
    lake: { id: lakeId, name: `Lake ${lakeId}`, status: 'active' },
    grants: [],
  }));
  feed.mockResolvedValue({ items: [], hasMore: false });
  manage.mockReturnValue(false);
});

describe('runLakeDigest', () => {
  it('sends one email per user covering every lake with files, and advances to windowEnd', async () => {
    feed.mockImplementation(async (lake: { id: string }) => ({
      items: [fileItem(`${lake.id}-f`, minutesAgo(60))],
      hasMore: false,
    }));
    const t = setup({ subs: [sub('u1', 'A'), sub('u1', 'B')] });
    const summary = await runLakeDigest(t.deps);
    expect(t.sendEmail).toHaveBeenCalledTimes(1);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('Lake A');
    expect(html).toContain('Lake B');
    expect(summary).toMatchObject({ sent: 1, failed: 0, sections: 2 });
    for (const lake of ['A', 'B']) {
      expect(t.recordProcessed).toHaveBeenCalledWith('u1', lake, NOW, new Date(WINDOW_END));
    }
  });

  it('excludes items newer than windowEnd and at or before coveredThrough', async () => {
    feed.mockResolvedValue({
      items: [
        fileItem('too-new', minutesAgo(2)),
        fileItem('inside', minutesAgo(60)),
        fileItem('old', new Date(NOW.getTime() - 48 * 3600_000)),
      ],
      hasMore: false,
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('inside.pdf');
    expect(html).not.toContain('too-new.pdf');
    expect(html).not.toContain('old.pdf');
  });

  it('clamps a stale subscription to 7 days', async () => {
    feed.mockResolvedValue({
      items: [
        fileItem('week', new Date(NOW.getTime() - 5 * 86400_000)),
        fileItem('ancient', new Date(NOW.getTime() - 20 * 86400_000)),
      ],
      hasMore: false,
    });
    const t = setup({ subs: [sub('u1', 'A', { coveredThrough: new Date(NOW.getTime() - 40 * 86400_000) })] });
    await runLakeDigest(t.deps);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('week.pdf');
    expect(html).not.toContain('ancient.pdf');
  });

  it('reads each lake feed once per run however many users subscribe', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    const t = setup({ subs: [sub('u1', 'A'), sub('u2', 'A'), sub('u3', 'A')] });
    await runLakeDigest(t.deps);
    expect(feed).toHaveBeenCalledTimes(1);
    expect(t.sendEmail).toHaveBeenCalledTimes(3);
  });

  it('forces the reader projection on the feed read', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    await runLakeDigest(setup({ subs: [sub('u1', 'A')] }).deps);
    expect(feed.mock.calls[0][4]).toEqual({ projection: 'reader' });
  });

  it('reads at most 4 pages of 50 and reports 200+ when capped', async () => {
    let n = 0;
    feed.mockImplementation(async () => {
      n++;
      return {
        items: Array.from({ length: 50 }, (_, i) => fileItem(`p${n}-${i}`, minutesAgo(10 + n * 50 + i))),
        hasMore: true,
        nextCursor: `${1000 + n}_${'a'.repeat(24)}`,
      };
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    expect(feed).toHaveBeenCalledTimes(4);
    expect(feed.mock.calls[0][2]).toMatchObject({ limit: 50 });
    expect((t.sendEmail.mock.calls[0][1] as { html: string }).html).toContain('200+ new files');
  });

  it('reports the files found, not the page limit, when a capped read held few files', async () => {
    let n = 0;
    feed.mockImplementation(async () => {
      n++;
      return {
        items: Array.from({ length: 50 }, (_, i) =>
          n === 1 && i < 3
            ? fileItem(`f${i}`, minutesAgo(10 + i))
            : { ...fileItem(`x${n}-${i}`, minutesAgo(10 + n * 50 + i)), kind: 'config_changed' }
        ),
        hasMore: true,
        nextCursor: `${1000 + n}_${'a'.repeat(24)}`,
      };
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('3+ new files');
    expect(html).not.toContain('200+');
  });

  it('sends nothing for a capped read that found no files', async () => {
    let n = 0;
    feed.mockImplementation(async () => {
      n++;
      return {
        items: Array.from({ length: 50 }, (_, i) => ({
          ...fileItem(`x${n}-${i}`, minutesAgo(10 + n * 50 + i)),
          kind: 'config_changed',
        })),
        hasMore: true,
        nextCursor: `${1000 + n}_${'a'.repeat(24)}`,
      };
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    const summary = await runLakeDigest(t.deps);
    expect(t.sendEmail).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ sent: 0, sections: 0 });
  });

  it('caps the list at 10 files with an "and N more" link', async () => {
    feed.mockResolvedValue({
      items: Array.from({ length: 14 }, (_, i) => fileItem(`f${i}`, minutesAgo(10 + i))),
      hasMore: false,
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('and 4 more');
    expect(html).toContain('/lakes/A?tab=new');
  });

  it('counts research-found files over every file, including those past the display limit', async () => {
    const research = (id: string, at: Date, foundByResearch: boolean) => ({
      ...fileItem(id, at),
      source: { foundByResearch, admission: 'auto' as const },
    });
    feed.mockResolvedValue({
      items: Array.from({ length: 14 }, (_, i) => research(`f${i}`, minutesAgo(10 + i), i === 0 || i >= 11)),
      hasMore: false,
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('Research found 4 of these files.');
  });

  it('counts research-found files only inside the subscriber window', async () => {
    const research = (id: string, at: Date) => ({
      ...fileItem(id, at),
      source: { foundByResearch: true, admission: 'auto' as const },
    });
    feed.mockResolvedValue({
      items: [
        research('newer', minutesAgo(2)),
        research('in1', minutesAgo(10)),
        research('in2', minutesAgo(20)),
        research('in3', minutesAgo(30)),
        research('in4', minutesAgo(40)),
        research('older', minutesAgo(30 * 60)),
      ],
      hasMore: false,
    });
    const t = setup({
      subs: [sub('u1', 'A'), sub('u2', 'A', { coveredThrough: new Date(NOW.getTime() - 48 * 3600_000) })],
    });
    await runLakeDigest(t.deps);
    const htmlFor = (email: string) => {
      const call = t.sendEmail.mock.calls.find(c => c[0] === email);
      return (call?.[1] as { html: string }).html;
    };
    expect(htmlFor('u1@example.test')).toContain('Research found 4 of these files.');
  });

  it('shows no research line when no file came from research, and says at least when capped', async () => {
    feed.mockResolvedValue({ items: [fileItem('f0', minutesAgo(10))], hasMore: false });
    const none = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(none.deps);
    expect((none.sendEmail.mock.calls[0][1] as { html: string }).html).not.toContain('Research found');

    feed.mockResolvedValue({
      items: Array.from({ length: 50 }, (_, i) => ({
        ...fileItem(`g${i}`, minutesAgo(10 + i)),
        source: { foundByResearch: true, admission: 'auto' as const },
      })),
      hasMore: true,
      nextCursor: `1000_${'a'.repeat(24)}`,
    });
    const capped = setup({ subs: [sub('u2', 'B')] });
    await runLakeDigest(capped.deps);
    expect((capped.sendEmail.mock.calls[0][1] as { html: string }).html).toContain('Research found at least');
  });

  it('ignores run_finished items', async () => {
    feed.mockResolvedValue({
      items: [{ kind: 'run_finished', id: 'r', at: minutesAgo(30).toISOString(), addedCount: 4 }],
      hasMore: false,
    });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    expect(t.sendEmail).not.toHaveBeenCalled();
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, new Date(WINDOW_END));
  });

  it('skips a denied lake without moving coveredThrough or sending its section', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    assertAccess.mockImplementation(async (lakeId: string) => {
      if (lakeId === 'B') throw new Error('not found');
      return { lake: { id: lakeId, name: `Lake ${lakeId}`, status: 'active' }, grants: [] };
    });
    const t = setup({ subs: [sub('u1', 'A'), sub('u1', 'B')] });
    await runLakeDigest(t.deps);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).not.toContain('Lake B');
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'B', NOW, undefined);
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, new Date(WINDOW_END));
  });

  it('skips lakes that are not active', async () => {
    assertAccess.mockResolvedValue({ lake: { id: 'A', name: 'A', status: 'archived' }, grants: [] });
    const t = setup({ subs: [sub('u1', 'A')] });
    await runLakeDigest(t.deps);
    expect(feed).not.toHaveBeenCalled();
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, undefined);
  });

  it('does not advance coveredThrough when the feed read fails', async () => {
    feed.mockRejectedValue(new Error('db down'));
    const t = setup({ subs: [sub('u1', 'A')] });
    const summary = await runLakeDigest(t.deps);
    expect(summary.failed).toBe(1);
    expect(t.sendEmail).not.toHaveBeenCalled();
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, undefined);
  });

  it('sends the healthy lake and advances only it when another lake feed read fails', async () => {
    feed.mockImplementation(async (lake: { id: string }) => {
      if (lake.id === 'A') throw new Error('db down');
      return { items: [fileItem('b-f', minutesAgo(60))], hasMore: false };
    });
    const t = setup({ subs: [sub('u1', 'A'), sub('u1', 'B')] });
    const summary = await runLakeDigest(t.deps);
    expect(t.sendEmail).toHaveBeenCalledTimes(1);
    const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
    expect(html).toContain('Lake B');
    expect(html).not.toContain('Lake A');
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'B', NOW, new Date(WINDOW_END));
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, undefined);
    expect(summary).toMatchObject({ sent: 1, failed: 1, sections: 1 });
  });

  it('releases the claim and keeps the window when the mailer rejects', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    for (const send of [async () => false, async () => Promise.reject(new Error('boom'))]) {
      const t = setup({ subs: [sub('u1', 'A')], send });
      const summary = await runLakeDigest(t.deps);
      expect(t.release).toHaveBeenCalledWith('u1', '2026-12-10');
      expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, undefined);
      expect(summary).toMatchObject({ sent: 0, failed: 1 });
    }
  });

  it('sends nothing when another run already holds the claim', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    const t = setup({ subs: [sub('u1', 'A')], claim: async () => false });
    await runLakeDigest(t.deps);
    expect(t.sendEmail).not.toHaveBeenCalled();
    expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', NOW, undefined);
  });

  it('claims per user and period, so a second run the same day sends no second email', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    const held = new Set<string>();
    const claim = async (userId: string) => !held.has(userId) && !!held.add(userId);
    const t = setup({ subs: [sub('u1', 'A')], claim });
    await runLakeDigest(t.deps);
    await runLakeDigest(t.deps);
    expect(t.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('skips recipients missing from the recipient query and globally unsubscribed addresses', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    const t = setup({
      subs: [sub('gone', 'A'), sub('optout', 'A'), sub('ok', 'A')],
      recipients: [recipient('optout'), recipient('ok')],
      unsubscribed: ['OPTOUT@example.test'],
    });
    const summary = await runLakeDigest(t.deps);
    expect(t.sendEmail).toHaveBeenCalledTimes(1);
    expect(t.sendEmail.mock.calls[0][0]).toBe('ok@example.test');
    expect(summary).toMatchObject({ users: 3, sent: 1, skipped: 2 });
  });

  it('orders users by oldest lastProcessedAt, never-processed first', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    const t = setup({
      subs: [
        sub('recent', 'A', { lastProcessedAt: minutesAgo(10) }),
        sub('never', 'A'),
        sub('older', 'A', { lastProcessedAt: minutesAgo(1000) }),
      ],
    });
    await runLakeDigest(t.deps);
    expect(t.sendEmail.mock.calls.map(c => c[0])).toEqual([
      'never@example.test',
      'older@example.test',
      'recent@example.test',
    ]);
  });

  it('stops starting users once the time budget is spent and does not throw', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    let tick = 0;
    const t = setup({
      subs: [sub('u1', 'A'), sub('u2', 'A'), sub('u3', 'A')],
      budgetMs: 1000,
      now: () => new Date(NOW.getTime() + tick++ * 600),
    });
    const summary = await runLakeDigest(t.deps);
    expect(t.sendEmail).toHaveBeenCalledTimes(1);
    expect(t.sendEmail.mock.calls[0][0]).toBe('u1@example.test');
    expect(summary).toMatchObject({ sent: 1, deferred: 2 });
  });

  it('adds the decisions line only for a managed lake with files, and drops it when the count read fails', async () => {
    feed.mockResolvedValue({ items: [fileItem('f', minutesAgo(60))], hasMore: false });
    manage.mockReturnValue(true);
    const ok = setup({ subs: [sub('u1', 'A')] });
    ok.countPendingByLakes.mockResolvedValue({ A: 2 });
    await runLakeDigest(ok.deps);
    expect((ok.sendEmail.mock.calls[0][1] as { html: string }).html).toContain('2 items are waiting for a decision');

    const failing = setup({ subs: [sub('u1', 'A')] });
    failing.countPendingByLakes.mockRejectedValue(new Error('x'));
    await runLakeDigest(failing.deps);
    expect(failing.sendEmail).toHaveBeenCalledTimes(1);
    expect((failing.sendEmail.mock.calls[0][1] as { html: string }).html).not.toContain('waiting for a decision');
  });

  it('memoizes the settings read across lakes and evicts a failed read', async () => {
    feed.mockResolvedValue({ items: [], hasMore: false });
    const t = setup({ subs: [sub('u1', 'A'), sub('u1', 'B')] });
    let seen: { getSettingsValue: (k: string) => Promise<unknown> } | undefined;
    assertAccess.mockImplementation(async (lakeId: string, _ctx: unknown, o: { db: { settings: typeof seen } }) => {
      seen = o.db.settings;
      await seen!.getSettingsValue('EnableX');
      return { lake: { id: lakeId, name: lakeId, status: 'active' }, grants: [] };
    });
    await runLakeDigest(t.deps);
    expect(t.getSettingsValue).toHaveBeenCalledTimes(1);

    t.getSettingsValue.mockRejectedValueOnce(new Error('x'));
    const t2 = setup({ subs: [sub('u1', 'A')] });
    t2.getSettingsValue.mockRejectedValueOnce(new Error('x'));
    assertAccess.mockImplementation(async (lakeId: string, _c: unknown, o: { db: { settings: typeof seen } }) => {
      await o.db.settings!.getSettingsValue('EnableX').catch(() => undefined);
      await o.db.settings!.getSettingsValue('EnableX');
      return { lake: { id: lakeId, name: lakeId, status: 'active' }, grants: [] };
    });
    await runLakeDigest(t2.deps);
    expect(t2.getSettingsValue).toHaveBeenCalledTimes(2);
  });

  it('builds the access context once per user', async () => {
    feed.mockResolvedValue({ items: [], hasMore: false });
    const t = setup({ subs: [sub('u1', 'A'), sub('u1', 'B'), sub('u1', 'C')] });
    await runLakeDigest(t.deps);
    expect(t.deps.buildAccessContext).toHaveBeenCalledTimes(1);
  });

  describe('weekly subscriptions', () => {
    const at = (iso: string) => new Date(iso);
    const MONDAY = at('2026-12-14T13:00:00.000Z');
    const TUESDAY = at('2026-12-15T13:00:00.000Z');
    const SUNDAY = at('2026-12-13T13:00:00.000Z');
    const DAY = 86400_000;
    const weekly = (userId: string, lakeId: string, now: Date, coveredDaysAgo: number, over = {}) =>
      sub(userId, lakeId, {
        cadence: 'weekly',
        coveredThrough: new Date(now.getTime() - coveredDaysAgo * DAY),
        ...over,
      });
    const fileAt = (id: string, now: Date, daysAgo: number) => fileItem(id, new Date(now.getTime() - daysAgo * DAY));

    it.each([
      ['Tuesday', TUESDAY],
      ['Sunday', SUNDAY],
    ])('skips a weekly subscription on a %s without touching its progress', async (_name, now) => {
      feed.mockResolvedValue({ items: [fileAt('f', now, 1)], hasMore: false });
      const t = setup({ subs: [weekly('u1', 'A', now, 6)], now: () => now });
      const summary = await runLakeDigest(t.deps);
      expect(t.sendEmail).not.toHaveBeenCalled();
      expect(t.recordProcessed).not.toHaveBeenCalled();
      expect(t.claim).not.toHaveBeenCalled();
      expect(feed).not.toHaveBeenCalled();
      expect(summary.users).toBe(0);
    });

    it('serves a weekly subscription on a Monday and advances it', async () => {
      feed.mockResolvedValue({ items: [fileAt('f', MONDAY, 2)], hasMore: false });
      const t = setup({ subs: [weekly('u1', 'A', MONDAY, 7)], now: () => MONDAY });
      await runLakeDigest(t.deps);
      expect(t.sendEmail).toHaveBeenCalledTimes(1);
      expect(t.recordProcessed).toHaveBeenCalledWith('u1', 'A', MONDAY, new Date(MONDAY.getTime() - 5 * 60_000));
    });

    it('does not let a not-due weekly subscription widen the lake read', async () => {
      feed.mockImplementation(async () => ({
        items: [fileAt('recent', TUESDAY, 1), fileAt('mid', TUESDAY, 4)],
        hasMore: false,
      }));
      const t = setup({
        subs: [
          sub('u1', 'A', { coveredThrough: new Date(TUESDAY.getTime() - 2 * DAY) }),
          weekly('u2', 'A', TUESDAY, 6),
        ],
        now: () => TUESDAY,
      });
      await runLakeDigest(t.deps);
      expect(feed).toHaveBeenCalledTimes(1);
      const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
      expect(html).toContain('recent.pdf');
      expect(html).not.toContain('mid.pdf');
      expect(t.recordProcessed.mock.calls.map(c => c[0])).toEqual(['u1']);
    });

    it('serves a weekly subscription on any day once uncovered for 8 days, clamped to 14', async () => {
      feed.mockResolvedValue({
        items: [fileAt('twelve', TUESDAY, 12), fileAt('twenty', TUESDAY, 20)],
        hasMore: false,
      });
      const t = setup({ subs: [weekly('u1', 'A', TUESDAY, 30)], now: () => TUESDAY });
      await runLakeDigest(t.deps);
      const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
      expect(html).toContain('twelve.pdf');
      expect(html).not.toContain('twenty.pdf');

      vi.clearAllMocks();
      const seven = setup({ subs: [weekly('u1', 'A', TUESDAY, 7.9)], now: () => TUESDAY });
      await runLakeDigest(seven.deps);
      expect(seven.sendEmail).not.toHaveBeenCalled();
      expect(seven.recordProcessed).not.toHaveBeenCalled();
      expect(feed).not.toHaveBeenCalled();
      const eight = setup({ subs: [weekly('u1', 'A', TUESDAY, 8)], now: () => TUESDAY });
      feed.mockResolvedValue({ items: [fileAt('f', TUESDAY, 3)], hasMore: false });
      await runLakeDigest(eight.deps);
      expect(eight.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('treats a weekly subscription on an inactive lake as due daily and sends nothing', async () => {
      assertAccess.mockImplementation(async (lakeId: string) => ({
        lake: { id: lakeId, name: 'Archived', status: 'archived' },
        grants: [],
      }));
      const covered = new Date(MONDAY.getTime() - 7 * DAY);
      const first = setup({ subs: [weekly('u1', 'A', MONDAY, 7)], now: () => MONDAY });
      await runLakeDigest(first.deps);
      expect(first.sendEmail).not.toHaveBeenCalled();
      expect(first.recordProcessed).toHaveBeenCalledWith('u1', 'A', MONDAY, undefined);

      const tuesday = setup({ subs: [weekly('u1', 'A', TUESDAY, 8, { coveredThrough: covered })], now: () => TUESDAY });
      await runLakeDigest(tuesday.deps);
      expect(tuesday.recordProcessed).toHaveBeenCalledWith('u1', 'A', TUESDAY, undefined);
      expect(tuesday.sendEmail).not.toHaveBeenCalled();
    });

    it('sends one Monday email with a daily and a weekly section under one claim', async () => {
      feed.mockImplementation(async (lake: { id: string }) => ({
        items: [fileAt(`${lake.id}-f`, MONDAY, 2)],
        hasMore: false,
      }));
      const t = setup({
        subs: [sub('u1', 'A', { coveredThrough: new Date(MONDAY.getTime() - 3 * DAY) }), weekly('u1', 'B', MONDAY, 7)],
        now: () => MONDAY,
      });
      const summary = await runLakeDigest(t.deps);
      expect(t.claim).toHaveBeenCalledTimes(1);
      expect(t.sendEmail).toHaveBeenCalledTimes(1);
      const html = (t.sendEmail.mock.calls[0][1] as { html: string }).html;
      expect(html).toContain('Lake A');
      expect(html).toContain('Lake B');
      expect(html).toContain('since Mon 7 Dec');
      expect(html.match(/since /g)).toHaveLength(1);
      expect(summary).toMatchObject({ sent: 1, sections: 2 });
    });
  });
});
