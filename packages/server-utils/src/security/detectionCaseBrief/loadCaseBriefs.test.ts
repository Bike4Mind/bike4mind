import { describe, expect, it, vi } from 'vitest';
import type { ShadowDetectionAccount, ShadowDetectionItem } from '@bike4mind/common';
import type { CaseBriefAccountRow } from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { loadCaseBriefs, type CaseBriefDeps } from './loadCaseBriefs';

const NOW = new Date('2026-11-02T00:00:00Z');
const T0 = new Date('2026-11-01T12:00:00Z');
const DEVICE = {
  screenResolution: '390x844',
  devicePixelRatio: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile',
};
const DEVICE_KEY = userService.deviceKey(DEVICE)!;
const COMMON_NETWORKS = userService.DEFAULT_DEVICE_LINK_POLICY.commonDeviceMinNetworks;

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

const status = (userId: string, currentCredits: number | null = 0, activeApiKeys = 0): ShadowDetectionAccount => ({
  userId,
  status: 'active',
  signupMethod: 'otc',
  currentCredits,
  activeApiKeys,
  sameMailboxAccounts: 0,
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

function deps(
  rows: CaseBriefAccountRow[],
  spend: Record<string, number> = {},
  spread: Map<string, number> = new Map([[DEVICE_KEY, 1]])
) {
  const fake = {
    loadAccounts: vi.fn(async () => rows),
    spendByUsers: vi.fn(async () =>
      Object.fromEntries(
        Object.entries(spend).map(([id, totalCredits]) => [id, { firstSpendAt: T0, totalCredits, byModel: [] }])
      )
    ),
    deviceSpread: vi.fn(async () => spread),
    now: () => NOW,
  } satisfies CaseBriefDeps;
  return fake;
}

const FARM_ROWS = [
  row('u1', 'user-a+k3x9qz7w2m@gmail.com', 0),
  row('u2', 'user-b+p8d2mv5t1x@gmail.com', 2),
  row('u3', 'user-c@example.test', 30, { devices: [] }),
];

const farmInput = (onDeviceSpreadError = vi.fn()) => ({
  items: [item('d1', ['u1']), item('d2', ['u2', 'u1'])],
  burstPeers: [{ detectionId: 'd1', userIds: ['u2', 'u3'], truncated: false }],
  accounts: [status('u1'), status('u2'), status('u3')],
  onDeviceSpreadError,
});

describe('loadCaseBriefs', () => {
  it('reads every account and the shared devices once for the whole page, however many detections', async () => {
    const fake = deps(FARM_ROWS);

    const result = await loadCaseBriefs(farmInput(), fake);

    expect(fake.loadAccounts).toHaveBeenCalledTimes(1);
    expect(fake.loadAccounts).toHaveBeenCalledWith(['u1', 'u2', 'u3']);
    expect(fake.spendByUsers).toHaveBeenCalledTimes(1);
    expect(fake.spendByUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3'], new Date('2026-10-03T00:00:00Z'));
    expect(fake.deviceSpread).toHaveBeenCalledTimes(1);
    expect(fake.deviceSpread).toHaveBeenCalledWith([DEVICE, DEVICE], new Set([DEVICE_KEY]));
    expect(result.caseAccounts.map(account => account.userId)).toEqual(['u1', 'u2', 'u3']);
    expect(result.briefs.map(entry => entry.detectionId)).toEqual(['d1', 'd2']);
    expect(result.briefs[0].brief.members).toEqual([
      { userId: 'u1', role: 'named', gapMinutes: 2, sharesDevice: true },
      { userId: 'u2', role: 'peer', gapMinutes: 2, sharesDevice: true },
      { userId: 'u3', role: 'peer', gapMinutes: 28, sharesDevice: false },
    ]);
    expect(result.briefs[0].brief.conclusion).toBe('likely_abuse');
  });

  it('does not link accounts on a device seen across many networks', async () => {
    const fake = deps(FARM_ROWS, {}, new Map([[DEVICE_KEY, COMMON_NETWORKS]]));

    const { briefs } = await loadCaseBriefs(farmInput(), fake);

    expect(briefs[0].brief.conclusion).toBe('needs_review');
    expect(briefs[0].brief.members.every(member => !member.sharesDevice)).toBe(true);
  });

  it('treats every device as common when the baseline cannot be read, and reports it', async () => {
    const fake = deps(FARM_ROWS);
    const failure = new Error('baseline timed out');
    fake.deviceSpread.mockRejectedValue(failure);
    const onDeviceSpreadError = vi.fn();

    const { briefs } = await loadCaseBriefs(farmInput(onDeviceSpreadError), fake);

    expect(onDeviceSpreadError).toHaveBeenCalledWith(failure);
    expect(briefs.map(entry => entry.brief.conclusion)).toEqual(['needs_review', 'needs_review']);
  });

  it('skips the baseline read when no case shares a device', async () => {
    const fake = deps([row('u1', 'user-a@example.test', 0)]);

    await loadCaseBriefs(
      { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1')], onDeviceSpreadError: vi.fn() },
      fake
    );

    expect(fake.deviceSpread).not.toHaveBeenCalled();
  });

  it('builds the per-account facts from usage spend, never from the balance, with the address masked and the listed key count', async () => {
    const fake = deps([row('u1', 'User.Ab@school.example.test', 0)], { u1: 12.345 });

    const { caseAccounts } = await loadCaseBriefs(
      { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1', 0, 2)], onDeviceSpreadError: vi.fn() },
      fake
    );

    expect(caseAccounts).toEqual([
      {
        userId: 'u1',
        status: 'active',
        maskedEmail: 'us***@school.example.test',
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
    expect(JSON.stringify(caseAccounts)).not.toContain('User.Ab');
  });

  it('keeps an account with no user record, with no address and nothing spent', async () => {
    const fake = deps([]);

    const { caseAccounts, briefs } = await loadCaseBriefs(
      {
        items: [item('d1', ['gone'])],
        burstPeers: [],
        accounts: [
          {
            userId: 'gone',
            status: 'missing',
            signupMethod: null,
            currentCredits: null,
            activeApiKeys: 0,
            sameMailboxAccounts: 0,
          },
        ],
        onDeviceSpreadError: vi.fn(),
      },
      fake
    );

    expect(caseAccounts[0]).toMatchObject({
      userId: 'gone',
      status: 'missing',
      maskedEmail: null,
      spent30d: 0,
      balance: null,
    });
    expect(briefs[0].brief.conclusion).toBe('needs_review');
  });

  it('propagates a failed account read so the caller decides how to degrade', async () => {
    const fake = deps([]);
    fake.spendByUsers.mockRejectedValue(new Error('timed out'));

    await expect(
      loadCaseBriefs(
        { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1')], onDeviceSpreadError: vi.fn() },
        fake
      )
    ).rejects.toThrow('timed out');
  });
});
