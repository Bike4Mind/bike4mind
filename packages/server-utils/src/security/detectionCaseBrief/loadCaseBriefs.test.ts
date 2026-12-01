import { describe, expect, it, vi } from 'vitest';
import type { ShadowDetectionAccount, ShadowDetectionItem } from '@bike4mind/common';
import type { CaseBriefAccountRow } from '@bike4mind/database';
import { loadCaseBriefs, type CaseBriefDeps } from './loadCaseBriefs';

const NOW = new Date('2026-11-02T00:00:00Z');
const T0 = new Date('2026-11-01T12:00:00Z');
const DEVICE = {
  screenResolution: '390x844',
  devicePixelRatio: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile',
};

const item = (id: string, userIds: string[]): ShadowDetectionItem => ({
  id,
  detector: 'signupNetworkBurst',
  policyVersion: 1,
  wouldAction: 'contain',
  summary: 'signups from one IP',
  userIds,
  network: null,
  signals: [],
  windowMinutes: 60,
  group: null,
  payment: null,
  detectedAt: NOW,
  verdict: null,
  verdicts: [],
  revision: 0,
});

const status = (userId: string, currentCredits: number | null = 0): ShadowDetectionAccount => ({
  userId,
  status: 'active',
  signupMethod: 'otc',
  currentCredits,
});

const row = (userId: string, email: string, minutesAfter: number, overrides: Partial<CaseBriefAccountRow> = {}) => ({
  userId,
  email,
  username: userId,
  name: `Name ${userId}`,
  createdAt: new Date(T0.getTime() + minutesAfter * 60_000),
  signupIp: '198.51.100.7',
  signupAsn: 64501,
  hostingNetwork: false,
  grantCredits: 2000,
  devices: [DEVICE],
  ...overrides,
});

function deps(rows: CaseBriefAccountRow[], spend: Record<string, number> = {}, keys: Record<string, number> = {}) {
  const fake = {
    loadAccounts: vi.fn(async () => rows),
    spendByUsers: vi.fn(async () =>
      Object.fromEntries(
        Object.entries(spend).map(([id, totalCredits]) => [id, { firstSpendAt: T0, totalCredits, byModel: [] }])
      )
    ),
    activeApiKeysByUsers: vi.fn(async () => keys),
    now: () => NOW,
  } satisfies CaseBriefDeps;
  return fake;
}

describe('loadCaseBriefs', () => {
  it('reads every account once for the whole page, however many detections name it', async () => {
    const fake = deps([
      row('u1', 'sunset42+k3x9qz7w2m@gmail.com', 0),
      row('u2', 'river77+p8d2mv5t1x@gmail.com', 2),
      row('u3', 'nora.lane@gmail.com', 30, { devices: [] }),
    ]);
    const accounts = [status('u1'), status('u2'), status('u3')];

    const result = await loadCaseBriefs(
      {
        items: [item('d1', ['u1']), item('d2', ['u2', 'u1'])],
        burstPeers: [{ detectionId: 'd1', userIds: ['u2', 'u3'], truncated: false }],
        accounts,
      },
      fake
    );

    expect(fake.loadAccounts).toHaveBeenCalledTimes(1);
    expect(fake.loadAccounts).toHaveBeenCalledWith(['u1', 'u2', 'u3']);
    expect(fake.spendByUsers).toHaveBeenCalledTimes(1);
    expect(fake.spendByUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3'], new Date('2026-10-03T00:00:00Z'));
    expect(fake.activeApiKeysByUsers).toHaveBeenCalledTimes(1);
    expect(result.caseAccounts.map(account => account.userId)).toEqual(['u1', 'u2', 'u3']);
    expect(result.briefs.map(entry => entry.detectionId)).toEqual(['d1', 'd2']);
    expect(result.briefs[0].brief.members).toEqual([
      { userId: 'u1', role: 'named', gapMinutes: 2, sharesDevice: true },
      { userId: 'u2', role: 'peer', gapMinutes: 2, sharesDevice: true },
      { userId: 'u3', role: 'peer', gapMinutes: 28, sharesDevice: false },
    ]);
    expect(result.briefs[0].brief.conclusion).toBe('likely_abuse');
  });

  it('builds the per-account facts from usage spend, never from the balance', async () => {
    const fake = deps([row('u1', 'Jordan.Park@school.example.edu', 0)], { u1: 12.345 }, { u1: 2 });

    const { caseAccounts } = await loadCaseBriefs(
      { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1', 0)] },
      fake
    );

    expect(caseAccounts).toEqual([
      {
        userId: 'u1',
        status: 'active',
        maskedEmail: 'jo***@school.example.edu',
        email: 'Jordan.Park@school.example.edu',
        username: 'u1',
        signedUpAt: T0,
        spent30d: 12.35,
        grantCredits: 2000,
        balance: 0,
        activeApiKeys: 2,
        shape: {
          randomPlusTag: false,
          dottedGmail: false,
          disposableDomain: false,
          aliasDomain: false,
          generatedLocalPart: false,
          keyboardMashUsername: false,
        },
      },
    ]);
  });

  it('keeps an account with no user record, with no address and nothing spent', async () => {
    const fake = deps([]);

    const { caseAccounts, briefs } = await loadCaseBriefs(
      {
        items: [item('d1', ['gone'])],
        burstPeers: [],
        accounts: [{ userId: 'gone', status: 'missing', signupMethod: null, currentCredits: null }],
      },
      fake
    );

    expect(caseAccounts[0]).toMatchObject({
      userId: 'gone',
      status: 'missing',
      email: null,
      spent30d: 0,
      balance: null,
    });
    expect(briefs[0].brief.conclusion).toBe('needs_review');
  });

  it('propagates a failed read so the caller decides how to degrade', async () => {
    const fake = deps([]);
    fake.spendByUsers.mockRejectedValue(new Error('timed out'));

    await expect(
      loadCaseBriefs({ items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1')] }, fake)
    ).rejects.toThrow('timed out');
  });
});
