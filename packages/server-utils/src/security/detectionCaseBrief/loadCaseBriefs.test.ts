import { describe, expect, it, vi } from 'vitest';
import type { ShadowDetectionAccount, ShadowDetectionItem } from '@bike4mind/common';
import type { CaseBriefAccountRow, IUserSpendProfile, LatestUserAuditEntry } from '@bike4mind/database';
import { userService } from '@bike4mind/services';
import { loadCaseBriefs, type CaseBriefDeps, type LargerCaseCandidate } from './loadCaseBriefs';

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
  suspension: null,
  disputePending: false,
  moderation: null,
  devices: [DEVICE],
  ...overrides,
});

function deps(
  rows: CaseBriefAccountRow[],
  spend: Record<string, number> = {},
  spread: Map<string, number> = new Map([[DEVICE_KEY, 1]])
) {
  const fake = {
    findLargerCases: vi.fn(async (): Promise<LargerCaseCandidate[]> => []),
    loadAccounts: vi.fn(async (_ids: readonly string[]) => rows),
    spendByUsers: vi.fn(async (): Promise<Record<string, IUserSpendProfile>> =>
      Object.fromEntries(
        Object.entries(spend).map(([id, totalCredits]) => [
          id,
          { firstSpendAt: T0, lastSpendAt: T0, totalCredits, byModel: [] },
        ])
      )
    ),
    deviceSpread: vi.fn(async (_devices: userService.DeviceRecord[], _keys: Set<string>) => spread),
    findAdminBlockedDomains: vi.fn(async (): Promise<ReadonlySet<string>> => new Set()),
    latestSuspensions: vi.fn(async (): Promise<ReadonlyMap<string, LatestUserAuditEntry>> => new Map()),
    now: () => NOW,
  } satisfies CaseBriefDeps;
  return fake;
}

const FARM_ROWS = [
  row('u1', 'user-a+k3x9qz7w2m@gmail.com', 0),
  row('u2', 'user-b+p8d2mv5t1x@gmail.com', 2),
  row('u3', 'user-c@example.test', 30, { devices: [] }),
];

const farmInput = (onEvidenceReadError = vi.fn()) => ({
  items: [item('d1', ['u1']), item('d2', ['u2', 'u1'])],
  burstPeers: [{ detectionId: 'd1', userIds: ['u2', 'u3'], truncated: false }],
  accounts: [status('u1'), status('u2'), status('u3')],
  onEvidenceReadError,
});

describe('loadCaseBriefs', () => {
  it('reads every account and the shared devices once for the whole page, however many detections', async () => {
    const fake = deps(FARM_ROWS);

    const result = await loadCaseBriefs(farmInput(), fake);

    expect(fake.loadAccounts).toHaveBeenCalledTimes(1);
    expect(fake.loadAccounts).toHaveBeenCalledWith(['u1', 'u2', 'u3']);
    expect(fake.spendByUsers).toHaveBeenCalledTimes(1);
    expect(fake.spendByUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3'], new Date('2026-10-03T00:00:00Z'), 1, NOW);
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
    expect(result.briefs[0].brief.usage).toBeUndefined();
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
    const onEvidenceReadError = vi.fn();

    const { briefs } = await loadCaseBriefs(farmInput(onEvidenceReadError), fake);

    expect(onEvidenceReadError).toHaveBeenCalledWith('deviceBaseline', failure);
    expect(briefs.map(entry => entry.brief.conclusion)).toEqual(['needs_review', 'needs_review']);
  });

  it('skips the baseline read when no case shares a device', async () => {
    const fake = deps([row('u1', 'user-a@example.test', 0)]);

    await loadCaseBriefs(
      { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1')], onEvidenceReadError: vi.fn() },
      fake
    );

    expect(fake.deviceSpread).not.toHaveBeenCalled();
  });

  it('builds the per-account facts from usage spend, never from the balance, with the address masked and the listed key count', async () => {
    const fake = deps([row('u1', 'User.Ab@school.example.test', 0)], { u1: 12.345 });

    const { caseAccounts } = await loadCaseBriefs(
      { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1', 0, 2)], onEvidenceReadError: vi.fn() },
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
        onEvidenceReadError: vi.fn(),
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

  it("sums the case's spend by model across its members, with the first and last usage", async () => {
    const fake = deps(FARM_ROWS);
    const at = (hour: number) => new Date(`2026-11-01T${String(hour).padStart(2, '0')}:00:00Z`);
    const model = (name: string | null, credits: number, events: number) => ({ model: name, credits, events });
    fake.spendByUsers.mockResolvedValue({
      u1: {
        firstSpendAt: at(13),
        lastSpendAt: at(20),
        totalCredits: 700,
        byModel: [model('m-a', 500, 5), model('m-b', 200, 2)],
      },
      u2: {
        firstSpendAt: at(14),
        lastSpendAt: at(22),
        totalCredits: 550,
        byModel: [model('m-a', 300, 3), ...['m-c', 'm-d', 'm-e', 'm-f', null].map(name => model(name, 50, 1))],
      },
    });

    const { briefs } = await loadCaseBriefs({ ...farmInput(), includeUsage: true }, fake);

    expect(fake.spendByUsers).toHaveBeenCalledTimes(1);
    expect(fake.spendByUsers).toHaveBeenCalledWith(['u1', 'u2', 'u3'], new Date('2026-10-03T00:00:00Z'), 'all', NOW);
    expect(briefs[0].brief.usage).toEqual({
      credits: 1250,
      accountsWithUsage: 2,
      accountsUsed24h: 2,
      firstUsageAt: at(13),
      lastUsageAt: at(22),
      models: [
        { model: 'm-a', credits: 800, events: 8 },
        { model: 'm-b', credits: 200, events: 2 },
        { model: null, credits: 50, events: 1 },
        { model: 'm-c', credits: 50, events: 1 },
        { model: 'm-d', credits: 50, events: 1 },
      ],
      otherCredits: 100,
      atRisk: { credits: 0, activeAccounts: 3, workingKeys: 0 },
      partial: false,
    });
    expect(briefs[1].brief.usage).toMatchObject({ credits: 1250, accountsWithUsage: 2 });
  });

  it('counts the accounts with credit use in the last 24 hours, the boundary included', async () => {
    const fake = deps(FARM_ROWS);
    const lastUsed = (msAgo: number): IUserSpendProfile => ({
      firstSpendAt: new Date('2026-10-20T00:00:00Z'),
      lastSpendAt: new Date(NOW.getTime() - msAgo),
      totalCredits: 5,
      byModel: [],
    });
    const dayMs = 24 * 60 * 60_000;
    fake.spendByUsers.mockResolvedValue({ u1: lastUsed(60_000), u2: lastUsed(dayMs), u3: lastUsed(dayMs + 1) });

    const { briefs } = await loadCaseBriefs({ ...farmInput(), includeUsage: true }, fake);

    expect(briefs[0].brief.usage).toMatchObject({ accountsWithUsage: 3, accountsUsed24h: 2 });
    expect(briefs[1].brief.usage).toMatchObject({ accountsWithUsage: 2, accountsUsed24h: 2 });
  });

  it('counts only active accounts as still at risk, while all of them count toward the spend', async () => {
    const accounts: ShadowDetectionAccount[] = [
      status('u1', 1200.5, 2),
      { ...status('u2', 900, 3), status: 'suspended' },
      status('u3', -40, 1),
    ];

    const { briefs } = await loadCaseBriefs(
      { ...farmInput(), accounts, includeUsage: true },
      deps(FARM_ROWS, { u1: 5, u2: 7 })
    );

    expect(briefs[0].brief.usage).toMatchObject({
      credits: 12,
      atRisk: { credits: 1200.5, activeAccounts: 2, workingKeys: 3 },
    });
    // The second case holds u1 and u2 only.
    expect(briefs[1].brief.usage?.atRisk).toEqual({ credits: 1200.5, activeAccounts: 1, workingKeys: 2 });
  });

  it.each<[string, Partial<CaseBriefAccountRow>]>([
    ['a payment dispute hold', { disputePending: true }],
    ['a moderation suspension', { moderation: { status: 'suspended' } }],
  ])('does not count an account blocked by %s as at risk', async (_reason, blocked) => {
    const accounts = [status('u1', 500, 1), status('u2', 900, 2), status('u3', 100)];
    const rows = FARM_ROWS.map(entry => (entry.userId === 'u2' ? { ...entry, ...blocked } : entry));

    const { briefs } = await loadCaseBriefs({ ...farmInput(), accounts, includeUsage: true }, deps(rows));

    expect(briefs[0].brief.usage?.atRisk).toEqual({ credits: 600, activeAccounts: 2, workingKeys: 1 });
  });

  it('keeps the credits at risk known when only a missing account has no balance', async () => {
    const accounts: ShadowDetectionAccount[] = [
      status('u1', 500, 1),
      { ...status('u2', null, 1), status: 'missing' },
      status('u3', 100),
    ];

    const { briefs } = await loadCaseBriefs({ ...farmInput(), accounts, includeUsage: true }, deps(FARM_ROWS));

    expect(briefs[0].brief.usage?.atRisk).toEqual({ credits: 600, activeAccounts: 2, workingKeys: 1 });
  });

  it('leaves the credits at risk unknown when an active account has no readable balance', async () => {
    const accounts = [status('u1', 500, 1), status('u2', null, 1), status('u3', 100)];

    const { briefs } = await loadCaseBriefs({ ...farmInput(), accounts, includeUsage: true }, deps(FARM_ROWS));

    expect(briefs[0].brief.usage?.atRisk).toEqual({ credits: null, activeAccounts: 3, workingKeys: 2 });
  });

  it('ranks a shared model across the case even when it is eleventh on every account', async () => {
    const fake = deps(FARM_ROWS);
    const profile = (userId: string): IUserSpendProfile => ({
      firstSpendAt: T0,
      lastSpendAt: T0,
      totalCredits: 109,
      byModel: [
        ...Array.from({ length: 10 }, (_, index) => ({ model: `${userId}-model-${index}`, credits: 10, events: 1 })),
        { model: 'shared', credits: 9, events: 2 },
      ],
    });
    fake.spendByUsers.mockResolvedValue({ u1: profile('u1'), u2: profile('u2') });

    const { briefs } = await loadCaseBriefs({ ...farmInput(), includeUsage: true }, fake);

    const usage = briefs[0].brief.usage;
    expect(usage?.credits).toBe(218);
    expect(usage?.models[0]).toEqual({ model: 'shared', credits: 18, events: 4 });
    expect(usage?.otherCredits).toBe(160);
  });

  it('counts distinct members and marks a brief partial when the peer list is truncated', async () => {
    const fake = deps(FARM_ROWS, { u1: 5, u2: 7 });
    const { briefs } = await loadCaseBriefs(
      {
        ...farmInput(),
        items: [item('d1', ['u1', 'u1'])],
        burstPeers: [{ detectionId: 'd1', userIds: ['u1', 'u2', 'u2'], truncated: true }],
        includeUsage: true,
      },
      fake
    );

    expect(briefs[0].brief.members.map(member => member.userId)).toEqual(['u1', 'u2']);
    expect(briefs[0].brief.usage).toMatchObject({ credits: 12, accountsWithUsage: 2, partial: true });
  });

  it.each([
    { totalMembers: 4, partial: true },
    { totalMembers: 3, partial: false },
  ])(
    'reports partial usage based on omitted campaign members (total $totalMembers)',
    async ({ totalMembers, partial }) => {
      const userIds = ['u1', 'u2', 'u3'];
      const campaign: ShadowDetectionItem = {
        ...item('campaign', userIds),
        detector: 'accountCampaign',
        group: {
          policyVersion: 1,
          window: { from: T0, to: NOW },
          firstObservedAt: NOW,
          lastObservedAt: NOW,
          members: userIds.map(userId => ({ userId, membership: 'direct', linkCount: 2, signedUpAt: T0 })),
          links: [],
          evidence: [],
          ignored: [],
          unknown: { fingerprint: 0, network: 0 },
          truncated: true,
          totals: { direct: totalMembers, transitive: 0, links: 4 },
        },
      };
      const { briefs } = await loadCaseBriefs(
        { ...farmInput(), items: [campaign], burstPeers: [], includeUsage: true },
        deps(FARM_ROWS, { u1: 5, u2: 7 })
      );

      expect(briefs[0].brief.usage).toMatchObject({ credits: 12, accountsWithUsage: 2, partial });
    }
  );

  it('does not show an other bucket for the rounding difference between summation orders', async () => {
    const fake = deps(FARM_ROWS);
    fake.spendByUsers.mockResolvedValue({
      u1: {
        firstSpendAt: T0,
        lastSpendAt: T0,
        totalCredits: 0.1 + 0.2 + 0.3,
        byModel: [0.1, 0.2, 0.3].map((credits, index) => ({ model: `model-${index}`, credits, events: 1 })),
      },
    });

    const { briefs } = await loadCaseBriefs({ ...farmInput(), includeUsage: true }, fake);

    expect(briefs[0].brief.usage?.otherCredits).toBe(0);
  });

  it('gives a case with no spend an empty usage summary', async () => {
    const { briefs } = await loadCaseBriefs({ ...farmInput(), includeUsage: true }, deps(FARM_ROWS));

    expect(briefs[0].brief.usage).toEqual({
      credits: 0,
      accountsWithUsage: 0,
      accountsUsed24h: 0,
      firstUsageAt: null,
      lastUsageAt: null,
      models: [],
      otherCredits: 0,
      atRisk: { credits: 0, activeAccounts: 3, workingKeys: 0 },
      partial: false,
    });
  });

  it('propagates a failed account read so the caller decides how to degrade', async () => {
    const fake = deps([]);
    fake.spendByUsers.mockRejectedValue(new Error('timed out'));

    await expect(
      loadCaseBriefs(
        { items: [item('d1', ['u1'])], burstPeers: [], accounts: [status('u1')], onEvidenceReadError: vi.fn() },
        fake
      )
    ).rejects.toThrow('timed out');
  });

  describe('throwaway domains and earlier suspensions', () => {
    const members = Array.from({ length: 4 }, (_, index) => `m${index + 1}`);
    const heldRows = members.map((id, index) =>
      row(id, `person${index}@mail.held.example`, index, { devices: [], username: `Member ${id}` })
    );
    const heldInput = (onEvidenceReadError = vi.fn(), group: ShadowDetectionItem['group'] = null) => ({
      items: [{ ...item('d1', members), group }, item('d2', members)],
      burstPeers: [],
      accounts: members.map(id => status(id)),
      onEvidenceReadError,
    });
    const setupEvidence = { relationship: 'lifecycle', value: null, population: 4, userIds: members };
    const suspension = (overrides: Partial<LatestUserAuditEntry> = {}): LatestUserAuditEntry => ({
      action: 'user.suspended',
      reason: 'Case brief: Likely abuse. 3 accounts.',
      actorKind: 'user',
      occurredAt: T0,
      ...overrides,
    });

    it('looks up holds by registrable domain and suspension reasons once for the whole page', async () => {
      const fake = deps([{ ...heldRows[0], suspension: { category: null } }, ...heldRows.slice(1)]);
      fake.findAdminBlockedDomains.mockResolvedValue(new Set(['held.example']));
      fake.latestSuspensions.mockResolvedValue(new Map([['m1', suspension()]]));

      const { briefs, caseAccounts } = await loadCaseBriefs(heldInput(), fake);

      expect(fake.findAdminBlockedDomains).toHaveBeenCalledTimes(1);
      expect(fake.findAdminBlockedDomains).toHaveBeenCalledWith(['held.example']);
      expect(fake.latestSuspensions).toHaveBeenCalledTimes(1);
      expect(fake.latestSuspensions).toHaveBeenCalledWith(['m1']);
      expect(caseAccounts.every(account => account.shape.disposableDomain)).toBe(true);
      expect(briefs.map(entry => entry.brief.conclusion)).toEqual(['likely_abuse', 'likely_abuse']);
    });

    it('coworkers with patterned usernames are abuse only once an admin blocked their domain', async () => {
      const fake = deps(heldRows.map((held, index) => ({ ...held, username: `emp${1001 + index}` })));

      const unblocked = await loadCaseBriefs(heldInput(), fake);
      expect(unblocked.briefs[0].brief.conclusion).toBe('needs_review');

      fake.findAdminBlockedDomains.mockResolvedValue(new Set(['held.example']));
      const blocked = await loadCaseBriefs(heldInput(), fake);
      expect(blocked.briefs[0].brief.conclusion).toBe('likely_abuse');
    });

    it('takes matching setup steps only from the detection that recorded them', async () => {
      const fake = deps(heldRows);
      fake.findAdminBlockedDomains.mockResolvedValue(new Set(['held.example']));
      const [a, b, c] = members;
      const links = [
        [a, b],
        [a, c],
        [b, c],
      ].map(userIds => ({ userIds, relationships: ['lifecycle', 'mailDomain'] }));
      const group = { evidence: [setupEvidence], links } as unknown as ShadowDetectionItem['group'];

      const { briefs } = await loadCaseBriefs(heldInput(vi.fn(), group), fake);

      expect(briefs.map(entry => entry.brief.conclusion)).toEqual(['likely_abuse', 'needs_review']);
    });

    it('does not rely on matching setup steps in a record that has no links', async () => {
      const fake = deps(heldRows);
      fake.findAdminBlockedDomains.mockResolvedValue(new Set(['held.example']));
      const group = { evidence: [setupEvidence] } as unknown as ShadowDetectionItem['group'];

      const { briefs } = await loadCaseBriefs(heldInput(vi.fn(), group), fake);

      expect(briefs[0].brief.conclusion).toBe('needs_review');
    });

    it.each(['findAdminBlockedDomains', 'latestSuspensions'] as const)(
      'withholds the marker and reports it when %s fails',
      async failing => {
        const fake = deps([{ ...heldRows[0], suspension: { category: null } }, ...heldRows.slice(1)]);
        fake.findAdminBlockedDomains.mockResolvedValue(new Set(['held.example']));
        fake.latestSuspensions.mockResolvedValue(new Map([['m1', suspension()]]));
        const failure = new Error('timed out');
        fake[failing].mockRejectedValue(failure);
        const onEvidenceReadError = vi.fn();

        const { briefs } = await loadCaseBriefs(heldInput(onEvidenceReadError), fake);

        expect(onEvidenceReadError).toHaveBeenCalledExactlyOnceWith(
          failing === 'findAdminBlockedDomains' ? 'domainHolds' : 'suspensionReasons',
          failure
        );
        expect(briefs[0].brief.conclusion).toBe('needs_review');
      }
    );
  });
});

describe('loadCaseBriefs: larger cases', () => {
  const SERIES = ['maple7f3a9c1e', 'maple1b2d84e6', 'maple91c5f0a7', 'maple3e8b6d2c'];
  const ROWS = [
    ...SERIES.map((username, index) =>
      row(`m${index}`, `person${index}@gmail.com`, index, { username, devices: [], signupIp: `198.51.100.${index}` })
    ),
    row('innocent', 'fay.moss@gmail.com', 9, { username: 'fay.moss', devices: [] }),
    row('friend', 'eli.frost@gmail.com', 10, { username: 'eli.frost', devices: [] }),
  ];
  const candidate = (id: string, userIds: string[], over: Partial<LargerCaseCandidate> = {}): LargerCaseCandidate => ({
    id,
    userIds,
    detectedAt: T0,
    ...over,
  });
  const CAMPAIGN = candidate('big', ['m0', 'm1', 'm2', 'm3', 'innocent']);

  const load = async (
    detections: [string, string[]][],
    candidates: LargerCaseCandidate[],
    { includeLargerCases = true, onEvidenceReadError = vi.fn(), fake = deps(ROWS) } = {}
  ) => {
    fake.findLargerCases.mockImplementation(async () => candidates);
    const named = [...new Set(detections.flatMap(([, userIds]) => userIds))];
    const { briefs, caseAccounts } = await loadCaseBriefs(
      {
        items: detections.map(([id, userIds]) => item(id, userIds)),
        burstPeers: [],
        accounts: named.map(userId => status(userId)),
        includeLargerCases,
        onEvidenceReadError,
      },
      fake
    );
    return { fake, caseAccounts, headlines: briefs.map(entry => entry.brief.headline), briefs };
  };

  it('a single account that qualified in a larger case is part of it', async () => {
    const { briefs, caseAccounts } = await load([['d1', ['m0']]], [CAMPAIGN]);

    expect(briefs[0].brief).toMatchObject({
      conclusion: 'likely_abuse',
      headline: 'Part of a 5-account case',
      recommendedAction: { kind: 'suspend', userIds: ['m0'] },
    });
    expect(caseAccounts.map(account => account.userId)).toEqual(['m0']);
  });

  it('an innocent account in the larger case that did not qualify there is not', async () => {
    const { briefs } = await load(
      [
        ['d1', ['innocent']],
        ['d2', ['m0', 'innocent']],
      ],
      [CAMPAIGN]
    );

    for (const { brief } of briefs) expect(brief.conclusion).not.toBe('likely_abuse');
  });

  it('never chains through a case that is itself only part of a larger one', async () => {
    const inherited = candidate('pair', ['m0', 'm1']);
    const { briefs } = await load([['d1', ['m0']]], [inherited]);
    expect(briefs[0].brief.conclusion).toBe('needs_review');

    const linking = candidate('bridge', ['m0', 'm1', 'friend']);
    const viaBridge = await load([['d1', ['friend']]], [CAMPAIGN, linking]);
    expect(viaBridge.briefs[0].brief.conclusion).toBe('needs_review');
  });

  it('does not lean on itself', async () => {
    const { headlines } = await load([['big', CAMPAIGN.userIds]], [CAMPAIGN]);
    expect(headlines).toEqual(['4 usernames follow the same pattern']);
  });

  it('names the case with the most accounts', async () => {
    const smaller = candidate('small', ['m0', 'm1', 'm2'], { detectedAt: NOW });
    const { headlines } = await load([['d1', ['m0']]], [smaller, CAMPAIGN]);
    expect(headlines).toEqual(['Part of a 5-account case']);
  });

  it('adds one read however many detections are listed, over the last 30 days', async () => {
    const { fake } = await load(
      [
        ['d1', ['m0']],
        ['d2', ['m1']],
        ['d3', ['innocent']],
      ],
      [CAMPAIGN, candidate('other', ['m1', 'friend'])]
    );

    expect(fake.findLargerCases).toHaveBeenCalledTimes(1);
    expect(fake.findLargerCases).toHaveBeenCalledWith(['m0', 'm1', 'innocent'], new Date('2026-10-03T00:00:00Z'));
    expect(fake.loadAccounts.mock.calls).toEqual([[['m0', 'm1', 'innocent']], [['m2', 'm3', 'friend']]]);
    expect(fake.spendByUsers).toHaveBeenCalledTimes(2);
  });

  it('keeps the briefs of the page when the other accounts of a larger case cannot be read', async () => {
    const fake = deps(ROWS);
    const failure = new Error('timed out');
    fake.loadAccounts.mockImplementation(async (ids: readonly string[]) => {
      if (ids.includes('m3')) throw failure;
      return ROWS;
    });
    const onEvidenceReadError = vi.fn();
    const { briefs } = await load([['d1', ['m0']]], [CAMPAIGN], { fake, onEvidenceReadError });

    expect(onEvidenceReadError).toHaveBeenCalledWith('largerCases', failure);
    expect(briefs.map(entry => entry.brief.conclusion)).toEqual(['needs_review']);
  });

  it.each([
    ['common', COMMON_NETWORKS, 'needs_review'],
    ['uncommon', 1, 'likely_abuse'],
  ])('judges a device only the larger case shares by its spread (%s)', async (_label, networks, conclusion) => {
    const rows = ['x', 'y', 'z'].map((id, index) => row(id, `${id}@gmail.com`, index, { username: `${id}.stone` }));
    const fake = deps(rows, {}, new Map([[DEVICE_KEY, networks]]));
    const { briefs } = await load([['d1', ['x']]], [candidate('lab', ['x', 'y', 'z'])], { fake });

    expect(fake.deviceSpread).toHaveBeenCalledWith(expect.anything(), new Set([DEVICE_KEY]));
    expect(briefs[0].brief.conclusion).toBe(conclusion);
  });

  describe('evidence only the larger case needs', () => {
    const OTHER_DEVICE = { ...DEVICE, userAgent: 'Mozilla/5.0 (Linux; Android 16) Mobile' };
    const OTHER_KEY = userService.deviceKey(OTHER_DEVICE)!;
    const failure = new Error('timed out');
    const lab = candidate('lab', ['u1', 'x', 'y', 'z']);
    const others = ['x', 'y', 'z'].map((id, index) =>
      row(id, `${id}@held.example`, index, { devices: [OTHER_DEVICE], suspension: { category: null } })
    );
    const readRows = (fake: ReturnType<typeof deps>) =>
      fake.loadAccounts.mockImplementation(async ids => [...FARM_ROWS, ...others].filter(r => ids.includes(r.userId)));

    it('measures its devices apart, so a failure there keeps the links of the page', async () => {
      const fake = deps([]);
      readRows(fake);
      fake.deviceSpread.mockImplementation(async (_devices, keys) => {
        if (keys.has(OTHER_KEY)) throw failure;
        return new Map([[DEVICE_KEY, 1]]);
      });
      const onEvidenceReadError = vi.fn();

      const { briefs } = await load([['d1', ['u1', 'u2']]], [lab], { fake, onEvidenceReadError });

      expect(fake.deviceSpread.mock.calls.map(([, keys]) => [...keys])).toEqual([[DEVICE_KEY], [OTHER_KEY]]);
      expect(onEvidenceReadError).toHaveBeenCalledExactlyOnceWith('largerCases', failure);
      expect(briefs[0].brief.headline).toContain('2 accounts on one device');
    });

    it.each(['findAdminBlockedDomains', 'latestSuspensions'] as const)(
      'reports a failed %s for its accounts as larger cases, not as evidence of the page',
      async failing => {
        const fake = deps([]);
        readRows(fake);
        fake[failing].mockRejectedValue(failure);
        const onEvidenceReadError = vi.fn();

        await load([['d1', ['u1', 'u2']]], [lab], { fake, onEvidenceReadError });

        expect(onEvidenceReadError).toHaveBeenCalledExactlyOnceWith('largerCases', failure);
      }
    );

    it('reads the accounts of the page without waiting for the lookup', async () => {
      const fake = deps(ROWS);
      void loadCaseBriefs(
        {
          items: [item('d1', ['m0'])],
          burstPeers: [],
          accounts: [status('m0')],
          includeLargerCases: true,
          onEvidenceReadError: vi.fn(),
        },
        { ...fake, findLargerCases: () => new Promise<LargerCaseCandidate[]>(() => {}) }
      );

      expect(fake.loadAccounts).toHaveBeenCalledExactlyOnceWith(['m0']);
      expect(fake.spendByUsers).toHaveBeenCalledTimes(1);
    });
  });

  it('reads nothing extra unless asked', async () => {
    const { fake, briefs } = await load([['d1', ['m0']]], [CAMPAIGN], { includeLargerCases: false });

    expect(fake.findLargerCases).not.toHaveBeenCalled();
    expect(briefs[0].brief.conclusion).toBe('needs_review');
  });

  it('reports a failed read and withholds the conclusion', async () => {
    const fake = deps(ROWS);
    const failure = new Error('timed out');
    const onEvidenceReadError = vi.fn();
    const rejecting = { ...fake, findLargerCases: vi.fn(async () => Promise.reject(failure)) };

    const { briefs } = await loadCaseBriefs(
      {
        items: [item('d1', ['m0'])],
        burstPeers: [],
        accounts: [status('m0')],
        includeLargerCases: true,
        onEvidenceReadError,
      },
      rejecting
    );

    expect(onEvidenceReadError).toHaveBeenCalledWith('largerCases', failure);
    expect(briefs[0].brief.conclusion).toBe('needs_review');
  });
});
