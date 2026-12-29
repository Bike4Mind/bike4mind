import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    projectExists: vi.fn(),
    projectAggregate: vi.fn(),
    agentCount: vi.fn(),
    dataLakeFindOne: vi.fn(),
    fabFileExists: vi.fn(),
    publishedExists: vi.fn(),
    txFind: vi.fn(),
    heldFind: vi.fn(),
    addCredits: vi.fn(),
    artifactExists: vi.fn(),
    apiKeyExists: vi.fn(),
    usageDistinct: vi.fn(),
    stampedKeys: vi.fn(),
    stamp: vi.fn(),
    emitGearUnlocked: vi.fn(),
    miscExists: vi.fn(),
    miscFindOne: vi.fn(),
    importFindOne: vi.fn(),
    overridesByKey: vi.fn(),
    hearthHasAnyChannel: vi.fn(),
    userFindById: vi.fn(),
    gearMinAgeSetting: vi.fn(),
    projectCollaboratorQualifies: vi.fn(),
  },
}));

// baseApi mock: callable chain routed by req.method (same shape as the serve tests).
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        use: () => chain,
        get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((h.GET = fns[fns.length - 1]), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: unknown) => fn,
}));

vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({
  Project: {
    exists: (...a: unknown[]) => mocks.projectExists(...a),
    aggregate: (...a: unknown[]) => mocks.projectAggregate(...a),
  },
}));
vi.mock('@bike4mind/database/models/content/FabFileModel', () => ({
  FabFile: { exists: (...a: unknown[]) => mocks.fabFileExists(...a) },
}));
vi.mock('@bike4mind/database/models/content/PublishedArtifactModel', () => ({
  PublishedArtifact: { exists: (...a: unknown[]) => mocks.publishedExists(...a) },
}));
vi.mock('@bike4mind/database/models/content/ArtifactModel', () => ({
  Artifact: { exists: (...a: unknown[]) => mocks.artifactExists(...a) },
}));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({
  ApiKey: { exists: (...a: unknown[]) => mocks.apiKeyExists(...a) },
}));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({
  UsageEvent: { distinct: (...a: unknown[]) => mocks.usageDistinct(...a) },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  User: {
    exists: (...a: unknown[]) => mocks.miscExists(...a),
    findById: (...a: unknown[]) => mocks.userFindById(...a),
  },
}));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  Session: { exists: (...a: unknown[]) => mocks.miscExists(...a) },
}));
vi.mock('@bike4mind/database/models/ai/AgentModel', () => ({
  Agent: { exists: (...a: unknown[]) => mocks.miscExists(...a) },
  agentRepository: { countByUserId: (...a: unknown[]) => mocks.agentCount(...a) },
}));
vi.mock('@bike4mind/database/models/content/MementoModel', () => ({
  Memento: { exists: (...a: unknown[]) => mocks.miscExists(...a) },
}));
vi.mock('@bike4mind/database/models/content/QuestMasterPlanModel', () => ({
  QuestMasterPlan: { exists: (...a: unknown[]) => mocks.miscExists(...a) },
}));
vi.mock('@bike4mind/database/models/ai/McpServerModel', () => ({
  McpServer: { exists: (...a: unknown[]) => mocks.miscExists(...a) },
}));
vi.mock('@bike4mind/database/models/ai/DataLakeModel', () => ({
  dataLakeRepository: { findOne: (...a: unknown[]) => mocks.dataLakeFindOne(...a) },
}));
vi.mock('@bike4mind/database/models/billing/CreditTransactionModel', () => ({
  creditTransactionRepository: { find: (...a: unknown[]) => mocks.txFind(...a) },
}));
vi.mock('@bike4mind/database/models/billing/HeldCreditRewardModel', () => ({
  heldCreditRewardRepository: { findByTransactionIds: (...a: unknown[]) => mocks.heldFind(...a) },
}));
vi.mock('@bike4mind/database/models/content/GearStampModel', () => ({
  gearStampRepository: {
    stampedKeys: (...a: unknown[]) => mocks.stampedKeys(...a),
    stamp: (...a: unknown[]) => mocks.stamp(...a),
  },
}));
vi.mock('@server/analytics/gearEvents', () => ({
  emitGearUnlocked: (...a: unknown[]) => mocks.emitGearUnlocked(...a),
}));
vi.mock('@bike4mind/database/models/content/GearOverrideModel', () => ({
  gearOverrideRepository: { byKey: (...a: unknown[]) => mocks.overridesByKey(...a) },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { getSettingsValue: (...a: unknown[]) => mocks.gearMinAgeSetting(...a) },
}));
vi.mock('@bike4mind/database/models/hearth/MongoHearthStore', () => ({
  hearthRepository: { hasAnyChannelForUser: (...a: unknown[]) => mocks.hearthHasAnyChannel(...a) },
}));
vi.mock('@bike4mind/database/models/content/ImportHistoryJobModel', () => ({
  importHistoryJobRepository: { findOne: (...a: unknown[]) => mocks.importFindOne(...a) },
}));
vi.mock('@bike4mind/database/models/ai/RapidReplyAuditLogModel', () => ({
  rapidReplyAuditLogRepository: { findOne: (...a: unknown[]) => mocks.miscFindOne(...a) },
}));
vi.mock('@bike4mind/database/models/content/ResearchDataModel', () => ({
  researchDataRepository: { findOne: (...a: unknown[]) => mocks.miscFindOne(...a) },
}));
// Not on the status path: kept so the read-only assertions below fail if the route ever pays a reward.
vi.mock('@bike4mind/services/creditService/addCredits', () => ({
  addCredits: (...a: unknown[]) => mocks.addCredits(...a),
}));
vi.mock('@bike4mind/services/creditService/payCreditReward', () => ({
  // Stand-in for the payout gate (the real services bundle cannot load under the common mock below).
  isRewardRecipientBlocked: (party: {
    isBanned?: boolean;
    moderation?: { status?: string };
    signupGrant?: { blocked?: unknown; unlockForfeited?: unknown };
  }) =>
    !!party.isBanned ||
    party.moderation?.status === 'suspend_pending' ||
    !!party.signupGrant?.blocked ||
    !!party.signupGrant?.unlockForfeited,
}));
vi.mock('@bike4mind/common', () => ({
  ApiKeyScope: { ME_READ: 'me:read', ADMIN: 'admin:*' },
  CreditHolderType: { User: 'User' },
}));

// Gear promotions are covered against a real database in promotionClaim.e2e.test.ts.
vi.mock('@server/services/gears/promotions', () => ({
  promotionsByGear: async () => new Map(),
}));

vi.mock('@server/services/gears/socialParty', () => ({
  hasQualifyingProjectCollaborator: (...a: unknown[]) => mocks.projectCollaboratorQualifies(...a),
}));

import handler from '../status';
import { GEAR_DEFAULTS, GEAR_KEYS } from '@server/services/gears/catalog';
import { GEAR_PRESENTATION } from '@client/lib/gears/presentation';
import { groupGearsByTab } from '@client/lib/gears/tabs';

const run = (user?: { id: string; impersonatedBy?: string }) => {
  const { req, res } = createMocks({ method: 'GET' });
  if (user) (req as Record<string, unknown>).user = user;
  return {
    res,
    promise: (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res),
  };
};

const lockEverything = () => {
  mocks.projectExists.mockResolvedValue(null);
  mocks.projectAggregate.mockResolvedValue([]);
  mocks.agentCount.mockResolvedValue(0);
  mocks.dataLakeFindOne.mockResolvedValue(null);
  mocks.fabFileExists.mockResolvedValue(null);
  mocks.publishedExists.mockResolvedValue(null);
  mocks.artifactExists.mockResolvedValue(null);
  mocks.apiKeyExists.mockResolvedValue(null);
  mocks.usageDistinct.mockResolvedValue([]);
  mocks.stampedKeys.mockResolvedValue(new Set());
  mocks.stamp.mockResolvedValue(true);
  mocks.emitGearUnlocked.mockResolvedValue(undefined);
  mocks.miscExists.mockResolvedValue(null);
  mocks.miscFindOne.mockResolvedValue(null);
  mocks.importFindOne.mockResolvedValue(null);
  mocks.overridesByKey.mockResolvedValue(new Map());
  mocks.hearthHasAnyChannel.mockResolvedValue(false);
  mocks.txFind.mockResolvedValue([]);
  mocks.heldFind.mockResolvedValue([]);
  mocks.projectCollaboratorQualifies.mockResolvedValue(false);
  // Default: trusted account so existing status tests continue to pass.
  mocks.userFindById.mockReturnValue({
    lean: () => Promise.resolve({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), emailVerified: true }),
  });
};

beforeEach(() => {
  Object.values(mocks).forEach(m => m.mockReset());
  lockEverything();
  mocks.addCredits.mockResolvedValue({ currentCredits: 100 });
});

describe('GET /api/gears/status', () => {
  it('propagates a failed trust lookup without reporting eligibility', async () => {
    mocks.projectExists.mockResolvedValue({ _id: 'p1' });
    const lookupError = new Error('User lookup unavailable');
    mocks.userFindById.mockReturnValue({ lean: () => Promise.reject(lookupError) });

    const { res, promise } = run({ id: 'u1' });

    await expect(promise).rejects.toBe(lookupError);
    expect(res._isEndCalled()).toBe(false);
    expect(mocks.addCredits).not.toHaveBeenCalled();
  });

  it('401s without a user', async () => {
    const { res, promise } = run();
    await promise;
    expect(res._getStatusCode()).toBe(401);
  });

  it('403s a key minted for a connected app without evaluating gears', async () => {
    const { req, res } = createMocks({ method: 'GET' });
    Object.assign(req, {
      user: { id: 'u1' },
      apiKeyInfo: { keyId: 'k1', scopes: ['me:read'], oauthExchangeClientId: 'c1' },
    });
    await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);

    expect(res._getStatusCode()).toBe(403);
    expect(mocks.projectExists).not.toHaveBeenCalled();
  });

  it('reports all gears locked for a brand-new user and grants nothing', async () => {
    const { res, promise } = run({ id: 'u1' });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mocks.userFindById).toHaveBeenCalledExactlyOnceWith('u1', {
      createdAt: 1,
      emailVerified: 1,
      isBanned: 1,
      disputePending: 1,
      moderation: 1,
      deletedAt: 1,
      isSynthetic: 1,
      'signupGrant.blocked': 1,
      'signupGrant.unlockForfeited': 1,
    });
    const body = res._getJSONData() as { gears: Array<{ unlocked: boolean }>; totalUnlocked: number };
    expect(body.gears).toHaveLength(GEAR_DEFAULTS.length);
    expect(body.gears.every(g => !g.unlocked)).toBe(true);
    expect(body.totalUnlocked).toBe(0);
    expect(mocks.addCredits).not.toHaveBeenCalled();
  });

  it('derives unlocks from data existence and reports the reward as claimable without paying it', async () => {
    // Answer true only for the destination arm ($or query), not the shareproject arm.
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string; unlocked: boolean; claimable?: boolean }> };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.unlocked).toBe(true);
    expect(projects.claimable).toBe(true);
    // Read-only: the payout is POST /api/gears/claim's job.
    expect(mocks.addCredits).not.toHaveBeenCalled();
  });

  it('a reward queued for the trickle pool reads as claimed and queued, not claimable', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.heldFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects', status: 'held' }]);

    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; claimable?: boolean; claimed?: boolean; rewardQueued?: boolean }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects).toMatchObject({ claimed: true, rewardQueued: true });
    expect(projects.claimable).toBeUndefined();
  });

  it('a reward voided at release is not claimable and reads as unavailable', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.heldFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects', status: 'void' }]);

    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; claimable?: boolean; rewardPending?: boolean; pendingReason?: string }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.claimable).toBeUndefined();
    expect(projects).toMatchObject({ rewardPending: true, pendingReason: 'unavailable' });
  });

  it('a ledger row wins over a queued row left behind by a losing concurrent claim', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.txFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects' }]);
    mocks.heldFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects', status: 'held' }]);

    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; claimed?: boolean; claimable?: boolean; rewardQueued?: boolean }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.claimed).toBe(true);
    expect(projects.rewardQueued).toBeUndefined();
    expect(projects.claimable).toBeUndefined();
  });

  it.each([
    { label: 'a suspend_pending moderation status', account: { moderation: { status: 'suspend_pending' } } },
    { label: 'a ban', account: { isBanned: true } },
    { label: 'an admin grant block', account: { signupGrant: { blocked: { at: new Date() } } } },
    {
      label: 'a forfeited signup unlock',
      account: { signupGrant: { unlockForfeited: { cause: 'refund', at: new Date() } } },
    },
  ])('an account with $label sees an unlocked gear as unavailable, not claimable', async ({ account }) => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.userFindById.mockReturnValue({
      lean: () =>
        Promise.resolve({
          createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
          emailVerified: true,
          ...account,
        }),
    });

    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; unlocked: boolean; claimable?: boolean; pendingReason?: string }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.unlocked).toBe(true);
    expect(projects.claimable).toBeUndefined();
    expect(projects.pendingReason).toBe('unavailable');
  });

  it('a gear already in the ledger is not claimable', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.txFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects' }]);

    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string; unlocked: boolean; claimable?: boolean }> };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.unlocked).toBe(true);
    expect(projects.claimable).toBeUndefined();
  });

  it('a paid gear stays claimed after its unlock lapses (e.g. the only agent was deleted)', async () => {
    mocks.txFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:agents' }]);
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; unlocked: boolean; claimable?: boolean; claimed?: boolean }>;
    };
    const agents = body.gears.find(g => g.key === 'agents')!;
    expect(agents.unlocked).toBe(false);
    expect(agents.claimed).toBe(true);
    expect(agents.claimable).toBeUndefined();
  });

  it('a locked gear is not claimable', async () => {
    const { res, promise } = run({ id: 'u1' });
    await promise;
    const body = res._getJSONData() as { gears: Array<{ claimable?: boolean }> };
    expect(body.gears.some(g => g.claimable)).toBe(false);
  });

  it('untrusted account sees an unlocked gear as rewardPending, not claimable', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.userFindById.mockReturnValue({
      lean: () => Promise.resolve({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), emailVerified: false }),
    });
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{
        key: string;
        unlocked: boolean;
        rewardPending?: boolean;
        pendingReason?: string;
        claimable?: boolean;
      }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.unlocked).toBe(true);
    expect(projects.rewardPending).toBe(true);
    expect(projects.pendingReason).toBe('unverified');
    expect(projects.claimable).toBeUndefined();
  });

  it('a verified account younger than 7 days sees pendingReason too_new', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.userFindById.mockReturnValue({
      lean: () => Promise.resolve({ createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000), emailVerified: true }),
    });
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{
        key: string;
        rewardPending?: boolean;
        pendingReason?: string;
        minAccountAgeDays?: number;
        claimable?: boolean;
      }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.rewardPending).toBe(true);
    expect(projects.pendingReason).toBe('too_new');
    expect(projects.minAccountAgeDays).toBe(7);
    expect(projects.claimable).toBeUndefined();
  });

  it.each([
    { setting: 10, ageInDays: 8, pendingReason: 'too_new', minAccountAgeDays: 10, claimable: undefined },
    { setting: 0, ageInDays: 0.1, pendingReason: undefined, minAccountAgeDays: undefined, claimable: true },
  ])(
    'gearRewardMinAccountAgeDays $setting decides too_new for a $ageInDays-day account',
    async ({ setting, ageInDays, pendingReason, minAccountAgeDays, claimable }) => {
      mocks.gearMinAgeSetting.mockResolvedValue(setting);
      mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
      mocks.userFindById.mockReturnValue({
        lean: () =>
          Promise.resolve({ createdAt: new Date(Date.now() - ageInDays * 24 * 60 * 60 * 1000), emailVerified: true }),
      });
      const { res, promise } = run({ id: 'u1' });
      await promise;

      const body = res._getJSONData() as {
        gears: Array<{ key: string; pendingReason?: string; minAccountAgeDays?: number; claimable?: boolean }>;
      };
      const projects = body.gears.find(g => g.key === 'projects')!;
      expect(mocks.gearMinAgeSetting).toHaveBeenCalledWith('gearRewardMinAccountAgeDays');
      expect(projects.pendingReason).toBe(pendingReason);
      expect(projects.minAccountAgeDays).toBe(minAccountAgeDays);
      expect(projects.claimable).toBe(claimable);
    }
  );

  it('a paid gear stays claimed with no pendingReason on an untrusted account', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.txFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects' }]);
    mocks.userFindById.mockReturnValue({
      lean: () => Promise.resolve({ createdAt: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000), emailVerified: false }),
    });
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; claimed?: boolean; rewardPending?: boolean; pendingReason?: string }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.claimed).toBe(true);
    expect(projects.rewardPending).toBeUndefined();
    expect(projects.pendingReason).toBeUndefined();
  });

  it('unlock by receipt: project membership (not just ownership) is queried', async () => {
    const { promise } = run({ id: 'u1' });
    await promise;
    // users.userId is the stored membership path (sharingService pushShareable
    // writes { userId, permissions }); users.id matches nothing in Mongo.
    expect(mocks.projectExists).toHaveBeenCalledWith({
      $or: [{ userId: 'u1' }, { 'users.userId': 'u1' }],
    });
  });
});

describe('GET /api/gears/status - skill gears', () => {
  it('derives image/voice/apicall from the usage ledger and model-explorer from distinct chat models', async () => {
    mocks.usageDistinct.mockImplementation((field: string) =>
      Promise.resolve(field === 'feature' ? ['chat', 'image_generation', 'voice'] : ['gpt-x', 'claude-y'])
    );
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string; kind: string; unlocked: boolean }> };
    const byKey = Object.fromEntries(body.gears.map(g => [g.key, g]));
    expect(byKey.image.unlocked).toBe(true);
    expect(byKey.voice.unlocked).toBe(true);
    expect(byKey.models.unlocked).toBe(true); // two distinct chat models
    expect(byKey.apicall.unlocked).toBe(false); // no completion_api events
    expect(byKey.image.kind).toBe('skill');
  });

  it('skill rewards use the skill credit amount, destinations the destination amount', async () => {
    mocks.apiKeyExists.mockResolvedValue({ _id: 'k1' });
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));

    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; claimable?: boolean; credits: number }>;
    };
    const byKey = Object.fromEntries(body.gears.map(g => [g.key, g]));
    expect(byKey.apikey.claimable).toBe(true);
    expect(byKey.projects.claimable).toBe(true);
    expect(byKey.projects.credits).toBe(1000);
    expect(byKey.apikey.credits).toBe(500);
  });
});

describe('GET /api/gears/status - hearth destination', () => {
  it('is derived from owning at least one channel, not from a stamp', async () => {
    mocks.hearthHasAnyChannel.mockResolvedValue(true);
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string; kind: string; unlocked: boolean }> };
    const hearth = body.gears.find(g => g.key === 'hearth')!;
    expect(hearth.unlocked).toBe(true);
    expect(hearth.kind).toBe('destination');
    expect(mocks.hearthHasAnyChannel).toHaveBeenCalledWith('u1');
  });

  it('stays locked with zero channels', async () => {
    const { res, promise } = run({ id: 'u1' });
    await promise;
    const body = res._getJSONData() as { gears: Array<{ key: string; unlocked: boolean }> };
    expect(body.gears.find(g => g.key === 'hearth')!.unlocked).toBe(false);
  });
});

describe('GET /api/gears/status - stamp-backed gears', () => {
  it('unlocks download/fork from first-use stamps', async () => {
    mocks.stampedKeys.mockResolvedValue(new Set(['forknotebook']));
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string; unlocked: boolean }> };
    const byKey = Object.fromEntries(body.gears.map(g => [g.key, g]));
    expect(byKey.forknotebook.unlocked).toBe(true);
    expect(byKey.downloadnotebook.unlocked).toBe(false);
  });
});

describe('GET /api/gears/status - first-seen unlocks', () => {
  const unlockProjects = () =>
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
  const stampedKeys = () => mocks.stamp.mock.calls.map(([userId, key]) => `${userId} ${key}`);

  it('records what a user already has on their first read, and sends nothing for it', async () => {
    unlockProjects();
    const { promise } = run({ id: 'u1' });
    await promise;
    expect(stampedKeys()).toEqual(['u1 unlocked:projects', 'u1 unlocked:baseline']);
    expect(mocks.emitGearUnlocked).not.toHaveBeenCalled();
  });

  it('writes the baseline for a user with nothing unlocked, so their first unlock counts', async () => {
    const { promise } = run({ id: 'u1' });
    await promise;
    expect(stampedKeys()).toEqual(['u1 unlocked:baseline']);
  });

  it('sends the unlock the first time it is seen after the baseline', async () => {
    unlockProjects();
    mocks.stampedKeys.mockResolvedValue(new Set(['unlocked:baseline']));
    const { res, promise } = run({ id: 'u1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(stampedKeys()).toEqual(['u1 unlocked:projects']);
    expect(mocks.emitGearUnlocked).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: { id: 'u1' } }),
      'projects',
      'destination'
    );
  });

  it('writes and sends nothing once the unlock is recorded', async () => {
    unlockProjects();
    mocks.stampedKeys.mockResolvedValue(new Set(['unlocked:baseline', 'unlocked:projects']));
    const { promise } = run({ id: 'u1' });
    await promise;
    expect(mocks.stamp).not.toHaveBeenCalled();
    expect(mocks.emitGearUnlocked).not.toHaveBeenCalled();
  });

  it('sends nothing when another read recorded the unlock first', async () => {
    unlockProjects();
    mocks.stampedKeys.mockResolvedValue(new Set(['unlocked:baseline']));
    mocks.stamp.mockResolvedValue(false);
    const { promise } = run({ id: 'u1' });
    await promise;
    expect(mocks.emitGearUnlocked).not.toHaveBeenCalled();
  });

  it('records a gear that is already claimed without an event', async () => {
    unlockProjects();
    mocks.stampedKeys.mockResolvedValue(new Set(['unlocked:baseline']));
    mocks.txFind.mockResolvedValue([{ transactionId: 'gear-unlock:u1:projects' }]);
    const { promise } = run({ id: 'u1' });
    await promise;
    expect(stampedKeys()).toEqual(['u1 unlocked:projects']);
    expect(mocks.emitGearUnlocked).not.toHaveBeenCalled();
  });

  it('records and sends nothing for a support session', async () => {
    unlockProjects();
    mocks.stampedKeys.mockResolvedValue(new Set(['unlocked:baseline']));
    const { res, promise } = run({ id: 'u1', impersonatedBy: 'admin1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(mocks.stamp).not.toHaveBeenCalled();
    expect(mocks.emitGearUnlocked).not.toHaveBeenCalled();
  });

  it('never reads its own rows as an unlock', async () => {
    mocks.stampedKeys.mockResolvedValue(new Set(['unlocked:baseline', 'unlocked:forknotebook']));
    const { res, promise } = run({ id: 'u1' });
    await promise;
    const body = res._getJSONData() as { gears: Array<{ key: string; unlocked: boolean }> };
    expect(body.gears.find(g => g.key === 'forknotebook')!.unlocked).toBe(false);
  });

  it('still answers when the rows cannot be written, and leaves the baseline for the next read', async () => {
    unlockProjects();
    mocks.stamp.mockRejectedValue(new Error('db down'));
    const { res, promise } = run({ id: 'u1' });
    await promise;
    expect(res._getStatusCode()).toBe(200);
    expect(stampedKeys()).toEqual(['u1 unlocked:projects']);
  });

  it('finishes the other writes before answering when one fails', async () => {
    unlockProjects();
    mocks.hearthHasAnyChannel.mockResolvedValue(true);
    let slowWriteDone = false;
    mocks.stamp.mockImplementation(async (_userId: string, key: string) => {
      if (key === 'unlocked:projects') throw new Error('db down');
      await new Promise(resolve => setTimeout(resolve, 20));
      slowWriteDone = true;
      return true;
    });
    const { promise } = run({ id: 'u1' });
    await promise;
    expect(slowWriteDone).toBe(true);
  });
});

describe('GET /api/gears/status - reward schedule', () => {
  it('social gears pay 5000; destinations 1000; skills scale 100-1000 by complexity', async () => {
    const { res, promise } = run({ id: 'u1' });
    await promise;
    const body = res._getJSONData() as { gears: Array<{ key: string; credits: number }> };
    const byKey = Object.fromEntries(body.gears.map(g => [g.key, g.credits]));
    expect(byKey.shareproject).toBe(5000); // social: pulls another person in
    expect(byKey.published).toBe(5000); // social: shares work with the world (lead-gen)
    expect(byKey.projects).toBe(1000);
    expect(byKey.agents).toBe(1000);
    expect(byKey.apicall).toBe(1000);
    expect(byKey.image).toBe(100);
    expect(byKey.forknotebook).toBe(100);
  });
});

describe('GET /api/gears/status - Team Up reward waits for a qualifying collaborator', () => {
  type Body = {
    gears: Array<{
      key: string;
      unlocked: boolean;
      rewardPending?: boolean;
      pendingReason?: string;
      claimable?: boolean;
    }>;
  };

  it('sharing unlocks the gear but the payout stays pending without a qualifying collaborator', async () => {
    mocks.projectExists.mockResolvedValue({ _id: 'p1' });
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const team = (res._getJSONData() as Body).gears.find(g => g.key === 'shareproject')!;
    expect(mocks.projectCollaboratorQualifies).toHaveBeenCalledWith('u1');
    expect(team.unlocked).toBe(true);
    expect(team.rewardPending).toBe(true);
    expect(team.pendingReason).toBe('reward_check');
    expect(team.claimable).toBeUndefined();
  });

  it('becomes claimable once a qualifying collaborator is on a project', async () => {
    mocks.projectExists.mockResolvedValue({ _id: 'p1' });
    mocks.projectCollaboratorQualifies.mockResolvedValue(true);
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const team = (res._getJSONData() as Body).gears.find(g => g.key === 'shareproject')!;
    expect(team.claimable).toBe(true);
    expect(team.rewardPending).toBeUndefined();
  });
});

describe('GET /api/gears/status - published reward waits for a non-owner view', () => {
  it('publishing unlocks the gear but the payout stays pending until an external view', async () => {
    mocks.publishedExists.mockImplementation((q: { verifiedExternalViewCount?: unknown }) =>
      Promise.resolve(q.verifiedExternalViewCount ? null : { _id: 'a1' })
    );
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; unlocked: boolean; rewardPending?: boolean; claimable?: boolean }>;
    };
    const published = body.gears.find(g => g.key === 'published')!;
    expect(published.unlocked).toBe(true);
    expect(published.rewardPending).toBe(true);
    expect(published.claimable).toBeUndefined();
  });

  it('becomes claimable for the 5000 once a non-owner view exists', async () => {
    mocks.publishedExists.mockResolvedValue({ _id: 'a1' });
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; credits: number; claimable?: boolean; rewardPending?: boolean }>;
    };
    const published = body.gears.find(g => g.key === 'published')!;
    expect(published.claimable).toBe(true);
    expect(published.rewardPending).toBeUndefined();
    expect(published.credits).toBe(5000);
  });
});

describe('GET /api/gears/status - imports are split per source', () => {
  it('unlocks ChatGPT and Claude imports independently, completed jobs only', async () => {
    mocks.importFindOne.mockImplementation((q: { source?: string; status?: string }) =>
      Promise.resolve(q.source === 'OpenAI' && q.status === 'completed' ? { _id: 'j1' } : null)
    );
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string; unlocked: boolean }> };
    const byKey = Object.fromEntries(body.gears.map(g => [g.key, g]));
    expect(byKey.importopenai.unlocked).toBe(true);
    expect(byKey.importclaude.unlocked).toBe(false);
  });
});

describe('GET /api/gears/status - Manage Gears admin overrides', () => {
  it('a disabled gear vanishes entirely (no card, no payout)', async () => {
    mocks.overridesByKey.mockResolvedValue(new Map([['image', { key: 'image', enabled: false }]]));
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as { gears: Array<{ key: string }> };
    expect(body.gears.some(g => g.key === 'image')).toBe(false);
    expect(body.gears).toHaveLength(GEAR_DEFAULTS.length - 1);
  });

  it('credits and copy overrides are ABSOLUTE and ride the response', async () => {
    mocks.projectExists.mockImplementation((q: { $or?: unknown }) => Promise.resolve(q.$or ? { _id: 'p1' } : null));
    mocks.overridesByKey.mockResolvedValue(
      new Map([['projects', { key: 'projects', credits: 1, title: 'Projects (nerfed)' }]])
    );
    const { res, promise } = run({ id: 'u1' });
    await promise;

    const body = res._getJSONData() as {
      gears: Array<{ key: string; credits: number; title: string; claimable?: boolean }>;
    };
    const projects = body.gears.find(g => g.key === 'projects')!;
    expect(projects.credits).toBe(1);
    expect(projects.title).toBe('Projects (nerfed)');
    expect(projects.claimable).toBe(true);
  });

  it('serves the code-default presentation when no override exists', async () => {
    const { res, promise } = run({ id: 'u1' });
    await promise;
    const body = res._getJSONData() as { gears: Array<{ key: string; title: string; ctaAction: string }> };
    const byKey = Object.fromEntries(body.gears.map(g => [g.key, g]));
    expect(byKey.projects.title).toBe('Projects');
    expect(byKey.clidocs.ctaAction).toContain('#stamp:clidocs');
  });
});

describe('Gears page placement of the real catalog', () => {
  // The drift guard for the page: a gear with a kind or key the tab rules do not expect
  // would otherwise vanish from the page, or show on two tabs.
  it('puts every gear on exactly one tab', () => {
    const tabs = groupGearsByTab(GEAR_DEFAULTS.map(g => ({ key: g.key, kind: g.kind })));
    const placed = Object.values(tabs)
      .flat()
      .map(g => g.key)
      .sort();
    expect(placed).toEqual(GEAR_DEFAULTS.map(g => g.key).sort());
  });

  it('keeps Hearth out of Getting Started', () => {
    const tabs = groupGearsByTab(GEAR_DEFAULTS.map(g => ({ key: g.key, kind: g.kind })));

    expect(tabs['getting-started'].map(g => g.key)).not.toContain('hearth');
    expect(tabs.features.map(g => g.key)).toContain('hearth');
  });
});

describe('gear catalog parity', () => {
  // GEAR_PRESENTATION is typed by GearKey, so missing copy fails to compile; this pins the
  // catalog itself to the key list, both ways, so neither can grow alone.
  it('defines every gear key exactly once, and nothing else', () => {
    const catalog = GEAR_DEFAULTS.map(g => g.key);
    expect(new Set(catalog).size).toBe(catalog.length);
    expect([...catalog].sort()).toEqual([...GEAR_KEYS].sort());
  });

  it('has presentation copy for exactly the catalog', () => {
    expect(Object.keys(GEAR_PRESENTATION).sort()).toEqual(GEAR_DEFAULTS.map(g => g.key).sort());
  });
});
