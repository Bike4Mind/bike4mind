import { describe, expect, it, vi } from 'vitest';
import {
  SHADOW_DETECTION_LIST_LIMIT,
  type DetectionCaseAccount,
  type DetectionCaseBrief,
  type ShadowDetectionItem,
} from '@bike4mind/common';
import { loadUnreviewedCaseBriefs, type UnreviewedCaseBriefsDeps } from './unreviewedCaseBriefs';

vi.mock('@bike4mind/database', () => ({ shadowDetectionRepository: {} }));
vi.mock('./loadCaseBriefs', () => ({ loadCaseBriefs: vi.fn() }));

const NOW = new Date('2026-12-02T15:00:00Z');

const item = (id: string): ShadowDetectionItem => ({
  id,
  detector: 'accountCampaign',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: 'linked accounts',
  userIds: [`u-${id}`],
  network: null,
  signals: [],
  windowMinutes: null,
  group: null,
  payment: null,
  detectedAt: NOW,
  verdict: null,
  verdicts: [],
  revision: 0,
});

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

const account = (userId: string): DetectionCaseAccount => ({
  userId,
  status: 'active',
  maskedEmail: 'ab***@example.test',
  username: null,
  signedUpAt: null,
  spent30d: 0,
  grantCredits: null,
  balance: null,
  activeApiKeys: 0,
  shape: {
    randomPlusTag: false,
    dottedGmail: false,
    disposableDomain: false,
    aliasDomain: false,
    generatedLocalPart: false,
    keyboardMashUsername: false,
  },
});

function deps(items: ShadowDetectionItem[], briefs: Record<string, DetectionCaseBrief>) {
  return {
    listUnreviewedSince: vi.fn(async (_since: Date, limit: number) => items.slice(0, limit)),
    listContext: vi.fn(async (_items: readonly ShadowDetectionItem[]) => ({
      accounts: [],
      burstPeers: [],
      reviewers: [],
    })),
    loadBriefs: vi.fn(async ({ items: listed }: Parameters<UnreviewedCaseBriefsDeps['loadBriefs']>[0]) => ({
      caseAccounts: listed.map(entry => account(entry.userIds[0])),
      briefs: listed.flatMap(entry => (briefs[entry.id] ? [{ detectionId: entry.id, brief: briefs[entry.id] }] : [])),
    })),
  } satisfies UnreviewedCaseBriefsDeps;
}

describe('loadUnreviewedCaseBriefs', () => {
  it('pairs each ungraded detection with its brief and indexes the masked accounts', async () => {
    const d = deps([item('a'), item('b')], { a: brief('likely_abuse'), b: brief('needs_review') });

    const result = await loadUnreviewedCaseBriefs({ since: NOW, onEvidenceReadError: vi.fn() }, d);

    expect(result.cases.map(entry => [entry.item.id, entry.brief.conclusion])).toEqual([
      ['a', 'likely_abuse'],
      ['b', 'needs_review'],
    ]);
    expect(result.accounts.get('u-a')?.maskedEmail).toBe('ab***@example.test');
    expect(result.truncated).toBe(false);
    expect(d.listUnreviewedSince).toHaveBeenCalledWith(NOW, SHADOW_DETECTION_LIST_LIMIT + 1, undefined);
  });

  it('reads every ungraded detection when no window is given', async () => {
    const d = deps([], {});

    await loadUnreviewedCaseBriefs({ onEvidenceReadError: vi.fn() }, d);

    expect(d.listUnreviewedSince).toHaveBeenCalledWith(new Date(0), SHADOW_DETECTION_LIST_LIMIT + 1, undefined);
  });

  it('forwards the upper bound of the window to the repository', async () => {
    const d = deps([], {});
    const until = new Date(NOW.getTime() + 60_000);

    await loadUnreviewedCaseBriefs({ since: NOW, until, onEvidenceReadError: vi.fn() }, d);

    expect(d.listUnreviewedSince).toHaveBeenCalledWith(NOW, SHADOW_DETECTION_LIST_LIMIT + 1, until);
  });

  it('skips the context and brief reads when nothing is ungraded', async () => {
    const d = deps([], {});

    const result = await loadUnreviewedCaseBriefs({ onEvidenceReadError: vi.fn() }, d);

    expect(result).toEqual({
      cases: [],
      accounts: new Map(),
      truncated: false,
      evidenceReadFailed: false,
      largerCasesReadFailed: false,
    });
    expect(d.listContext).not.toHaveBeenCalled();
    expect(d.loadBriefs).not.toHaveBeenCalled();
  });

  it('briefs only the page window and says when more matched', async () => {
    const items = Array.from({ length: SHADOW_DETECTION_LIST_LIMIT + 1 }, (_, index) => item(String(index)));
    const d = deps(items, {});

    const result = await loadUnreviewedCaseBriefs({ onEvidenceReadError: vi.fn() }, d);

    expect(result.truncated).toBe(true);
    expect(d.listContext.mock.calls[0][0]).toHaveLength(SHADOW_DETECTION_LIST_LIMIT);
  });

  it('leaves out a detection whose brief was not built', async () => {
    const d = deps([item('a'), item('b')], { b: brief('likely_abuse') });

    const result = await loadUnreviewedCaseBriefs({ onEvidenceReadError: vi.fn() }, d);

    expect(result.cases.map(entry => entry.item.id)).toEqual(['b']);
  });

  it('reports the device baseline error to the caller and flags the briefs as degraded', async () => {
    const onEvidenceReadError = vi.fn();
    const error = new Error('spread read failed');
    const d = deps([item('a')], { a: brief('needs_review') });
    d.loadBriefs.mockImplementationOnce(async input => {
      input.onEvidenceReadError('domainHolds', error);
      return { caseAccounts: [], briefs: [{ detectionId: 'a', brief: brief('needs_review') }] };
    });

    const result = await loadUnreviewedCaseBriefs({ onEvidenceReadError }, d);

    expect(onEvidenceReadError).toHaveBeenCalledWith('domainHolds', error);
    expect(result.evidenceReadFailed).toBe(true);
  });

  it('reports unread larger cases apart from the evidence a case to review rests on', async () => {
    const onEvidenceReadError = vi.fn();
    const error = new Error('timed out');
    const d = deps([item('a')], {});
    d.loadBriefs.mockImplementationOnce(async input => {
      input.onEvidenceReadError('largerCases', error);
      return { caseAccounts: [], briefs: [{ detectionId: 'a', brief: brief('needs_review') }] };
    });

    const result = await loadUnreviewedCaseBriefs({ includeLargerCases: true, onEvidenceReadError }, d);

    expect(onEvidenceReadError).toHaveBeenCalledWith('largerCases', error);
    expect(result).toMatchObject({ evidenceReadFailed: false, largerCasesReadFailed: true });
  });

  it.each([true, undefined])('passes on whether to look for larger cases (%s)', async includeLargerCases => {
    const d = deps([item('a')], {});

    await loadUnreviewedCaseBriefs({ includeLargerCases, onEvidenceReadError: vi.fn() }, d);

    expect(d.loadBriefs).toHaveBeenCalledWith(expect.objectContaining({ includeLargerCases }));
  });

  it('is not degraded when the device baseline was read', async () => {
    const d = deps([item('a')], { a: brief('likely_abuse') });

    const result = await loadUnreviewedCaseBriefs({ onEvidenceReadError: vi.fn() }, d);

    expect(result.evidenceReadFailed).toBe(false);
  });
});
