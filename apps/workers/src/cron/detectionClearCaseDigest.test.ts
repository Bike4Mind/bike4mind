import { describe, expect, it, vi } from 'vitest';
import type { DetectionCaseBrief } from '@bike4mind/common';
import type { UnreviewedCaseBriefs } from '@bike4mind/server-utils/security/detectionCaseBrief/unreviewedCaseBriefs';

const m = vi.hoisted(() => ({ loadUnreviewedCaseBriefs: vi.fn() }));

vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  connectDB: vi.fn(),
  shadowDetectionRepository: {
    findConfirmedStillActive: async () => ({ userIds: [], cases: [], kept: [] }),
    listUnreviewedSince: async () => [],
  },
  usageEventRepository: { creditsChargedInWindows: async () => ({}) },
}));
vi.mock('@bike4mind/server-utils/security/detectionCaseBrief/unreviewedCaseBriefs', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadUnreviewedCaseBriefs: m.loadUnreviewedCaseBriefs,
}));
vi.mock('@bike4mind/server-utils/security/detectionCaseBrief/loadCaseBriefs', () => ({ loadCaseBriefs: vi.fn() }));
vi.mock('@bike4mind/utils', () => ({
  getSettingsMap: vi.fn(async () => ({})),
  getSettingsValue: vi.fn(() => 'https://hooks.slack.test/x'),
  postMessageToSlack: vi.fn(async () => true),
}));
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'mongodb://x/%STAGE%' } }));

import {
  DIGEST_WINDOW_HOURS,
  handler,
  runDetectionClearCaseDigest,
  scheduledTime,
  type ClearCaseDigestDeps,
} from './detectionClearCaseDigest';

const NOW = new Date('2026-12-02T15:00:00Z');

const brief = (conclusion: 'likely_abuse' | 'needs_review'): DetectionCaseBrief =>
  conclusion === 'likely_abuse'
    ? {
        conclusion,
        headline: '2 accounts on one device',
        reasons: [],
        members: [],
        recommendedVerdict: 'confirmed_abuse',
        recommendedAction: { kind: 'none' },
        excludedFromAction: [],
      }
    : {
        conclusion,
        headline: 'needs a look',
        reasons: [],
        members: [],
        recommendedVerdict: null,
        recommendedAction: { kind: 'none' },
      };

const briefs = (...conclusions: Array<'likely_abuse' | 'needs_review'>): UnreviewedCaseBriefs => ({
  evidenceReadFailed: false,
  cases: conclusions.map((conclusion, index) => ({
    item: {
      id: String(index),
      detector: 'accountCampaign',
      policyVersion: 1,
      wouldAction: 'contain',
      summary: '',
      userIds: [],
      network: null,
      signals: [],
      windowMinutes: null,
      group: null,
      payment: null,
      detectedAt: NOW,
      verdict: null,
      verdicts: [],
      revision: 0,
    },
    brief: brief(conclusion),
  })),
  accounts: new Map(),
  truncated: false,
});

function deps(overrides: Partial<ClearCaseDigestDeps> = {}) {
  return {
    readWebhookUrl: vi.fn(async () => ' https://hooks.slack.test/x '),
    loadBriefs: vi.fn(async () => briefs('likely_abuse', 'needs_review')),
    countStillActive: vi.fn(async () => 0),
    loadSpendingNow: vi.fn(async () => ({ accounts: 0, credits: 0 })),
    postMessage: vi.fn(async () => true),
    appUrl: 'https://app.example.test',
    now: () => NOW,
    ...overrides,
  } satisfies ClearCaseDigestDeps;
}

describe('runDetectionClearCaseDigest', () => {
  it('posts the clear cases from the last day to the trimmed security webhook', async () => {
    const d = deps();

    const result = await runDetectionClearCaseDigest(d);

    expect(result).toEqual({ status: 'posted', scanned: 2, clear: 1, stillActive: 0, spendingNow: 0 });
    expect(d.loadBriefs).toHaveBeenCalledWith(new Date(NOW.getTime() - DIGEST_WINDOW_HOURS * 60 * 60_000), NOW);
    expect(d.postMessage).toHaveBeenCalledWith(
      'https://hooks.slack.test/x',
      expect.stringContaining('1 likely-abuse case to review')
    );
    expect(d.postMessage.mock.calls[0][1]).toContain('https://app.example.test/admin?tab=shadow-detections');
  });

  it('is off, and reads nothing, when the webhook is unset', async () => {
    const d = deps({ readWebhookUrl: vi.fn(async () => '  ') });

    expect(await runDetectionClearCaseDigest(d)).toEqual({ status: 'disabled' });
    expect(d.loadBriefs).not.toHaveBeenCalled();
    expect(d.postMessage).not.toHaveBeenCalled();
  });

  it('posts nothing on a day with no clear case', async () => {
    const d = deps({ loadBriefs: vi.fn(async () => briefs('needs_review')) });

    expect(await runDetectionClearCaseDigest(d)).toEqual({ status: 'nothing_to_report', scanned: 1 });
    expect(d.postMessage).not.toHaveBeenCalled();
  });

  it('posts on a day with no clear case while accounts in confirmed cases are still active', async () => {
    const d = deps({ loadBriefs: vi.fn(async () => briefs('needs_review')), countStillActive: vi.fn(async () => 4) });

    expect(await runDetectionClearCaseDigest(d)).toEqual({
      status: 'posted',
      scanned: 1,
      clear: 0,
      stillActive: 4,
      spendingNow: 0,
    });
    expect(d.postMessage.mock.calls[0][1]).toContain('4 accounts in confirmed abuse cases are still active');
  });

  it('posts the accounts on unreviewed detections charged since detection in the window', async () => {
    const d = deps({
      loadBriefs: vi.fn(async () => briefs('needs_review')),
      loadSpendingNow: vi.fn(async () => ({ accounts: 3, credits: 1623 })),
    });

    expect(await runDetectionClearCaseDigest(d)).toMatchObject({ status: 'posted', spendingNow: 3 });
    expect(d.loadSpendingNow).toHaveBeenCalledWith(new Date(NOW.getTime() - DIGEST_WINDOW_HOURS * 60 * 60_000), NOW);
    expect(d.postMessage.mock.calls[0][1]).toContain(
      'Still spending: 3 accounts on unreviewed detections spent 1,623 credits since detection (last 24h).'
    );
  });

  it('leaves the spending line out when no account was charged since detection', async () => {
    const d = deps();

    await runDetectionClearCaseDigest(d);

    expect(d.postMessage.mock.calls[0][1]).not.toContain('Still spending');
  });

  it('throws when the still-active accounts cannot be counted, so the run reaches the DLQ', async () => {
    const d = deps({ countStillActive: vi.fn(async () => Promise.reject(new Error('db down'))) });

    await expect(runDetectionClearCaseDigest(d)).rejects.toThrow('db down');
    expect(d.postMessage).not.toHaveBeenCalled();
  });

  it('throws when Slack does not take the post, so the run reaches the DLQ', async () => {
    const d = deps({ postMessage: vi.fn(async () => false) });

    await expect(runDetectionClearCaseDigest(d)).rejects.toThrow('not delivered');
  });

  it('posts without links when the app URL is unknown', async () => {
    const d = deps({ appUrl: null });

    await runDetectionClearCaseDigest(d);

    expect(d.postMessage.mock.calls[0][1]).not.toContain('<');
  });

  it('throws instead of reporting a quiet day when the briefs lack some of their evidence', async () => {
    const d = deps({ loadBriefs: vi.fn(async () => ({ ...briefs('needs_review'), evidenceReadFailed: true })) });

    await expect(runDetectionClearCaseDigest(d)).rejects.toThrow('without all of their evidence');
    expect(d.postMessage).not.toHaveBeenCalled();
  });
});

describe('scheduledTime', () => {
  it('uses the EventBridge scheduled time so consecutive windows tile', () => {
    expect(scheduledTime({ time: '2026-12-02T15:00:00Z' })).toEqual(new Date('2026-12-02T15:00:00Z'));
  });

  it('falls back to the current time for a hand invocation', () => {
    const before = Date.now();
    expect(scheduledTime(undefined).getTime()).toBeGreaterThanOrEqual(before);
    expect(scheduledTime({ time: 'not a date' }).getTime()).toBeGreaterThanOrEqual(before);
  });
});

describe('handler', () => {
  it('bounds the window by the scheduled time, not the clock at start', async () => {
    m.loadUnreviewedCaseBriefs.mockResolvedValue(briefs('needs_review'));

    await handler({ time: '2026-12-01T15:00:00Z' });

    expect(m.loadUnreviewedCaseBriefs).toHaveBeenCalledWith(
      expect.objectContaining({
        since: new Date('2026-11-30T15:00:00.000Z'),
        until: new Date('2026-12-01T15:00:00.000Z'),
      })
    );
  });
});
