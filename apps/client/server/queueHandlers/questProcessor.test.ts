import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { hasAdminPermission, spaceReachOf } from '@bike4mind/common';
// The same module instance the handler imports, so the assertion below pins identity, not a copy.
import { premiumWorkspaceDeniedTools } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceDeniedTools.generated';
import { premiumWorkspaceSessionSettings } from '@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated';

const mockProcess = vi.hoisted(() => vi.fn());
const processOptions = vi.hoisted(() => vi.fn());
const mockCapCheck = vi.hoisted(() => vi.fn());
const mockAdmitCheapLaneTurn = vi.hoisted(() => vi.fn());
const mockFindActiveFreeze = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
const mockRecordFirstChatValue = vi.hoisted(() => vi.fn(async () => false));
const mockLiveActivityEnd = vi.hoisted(() => vi.fn(async () => undefined));
const mockSettleFeatureOperation = vi.hoisted(() => vi.fn(async () => undefined));
const mockResolveCallableFunctions = vi.hoisted(() => vi.fn(async (_user: unknown) => true));

// This exercises only the db-adapter assembly in getStaticOptions: the surface
// save_content_to_data_lake (-> saveContentAdapters in adapters.ts) reads from. Mocks mirror
// apps/workers/src/queueHandlers/slackQuestProcessor.failureNotice.test.ts, which already proves this
// import chain resolves with this mock set - only the thin edges (config, event bus, DB models, storage) are stubbed.

const benignStub: ProxyHandler<object> = {
  get(_, key) {
    if (key === 'then') return undefined;
    return `mock-${String(key)}`;
  },
};

const turnFeatures = vi.hoisted(() => {
  const reporter = { onFeatureUsed: vi.fn(), flush: vi.fn(async () => undefined) };
  return { ...reporter, create: vi.fn((_turn: unknown, _logger: unknown) => reporter) };
});
const SPACE_REACH = { spaceIds: ['space-1'], organizationIds: [] as string[] };
vi.mock('@bike4mind/server-utils/auth/spaceReach', async () => {
  const { attachSpaceReach } = await import('@bike4mind/common');
  return { withSpaceReach: async <T extends object>(user: T) => attachSpaceReach(user, SPACE_REACH) };
});
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({
  settleFeatureOperationFromQuest: mockSettleFeatureOperation,
  createTurnFeatureReporter: turnFeatures.create,
}));
vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get() {
      return new Proxy({}, benignStub);
    },
  }),
}));

vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: new Proxy({} as Record<string, unknown>, {
    get: (_, key) => `mock-${String(key)}`,
  }),
}));

vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  LLMEvents: { CompletionCompleted: { publish: vi.fn() } },
  SessionEvents: { AutoName: { publish: vi.fn() } },
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({}),
  getGeneratedImageStorage: () => ({ download: vi.fn() }),
}));

vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getSharedTokenizer: () => ({}),
  publishTelemetryAlertCallback: vi.fn(),
  publishModerationEscalation: vi.fn(),
  runDecideToolSeam: vi.fn(),
}));

vi.mock('@bike4mind/services/llm', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services/llm')>('@bike4mind/services/llm');
  return {
    ...actual,
    ChatCompletionProcess: class {
      constructor(options: unknown) {
        processOptions(options);
      }
      process = mockProcess;
    },
  };
});

vi.mock('@bike4mind/database', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database');
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    Quest: { findOne: vi.fn(() => ({ sort: () => null })) },
    Session: { findById: vi.fn(async () => ({ userId: 'user-1' })) },
    User: { findById: vi.fn(async () => ({ _id: 'user-1' })) },
    sessionRepository: { findById: vi.fn(async () => ({ id: 'session-1' })) },
    spendFreezeRepository: { findActiveForSubject: mockFindActiveFreeze },
  };
});

vi.mock('@casl/mongoose', () => ({ accessibleBy: () => ({ ofType: () => ({}) }) }));

vi.mock('./questProcessor.push', async importOriginal => ({
  ...(await importOriginal<typeof import('./questProcessor.push')>()),
  createChatLiveActivity: () => ({ end: mockLiveActivityEnd }),
}));

vi.mock('@server/analytics/funnel', () => ({ recordFirstChatValue: mockRecordFirstChatValue }));

vi.mock('@bike4mind/server-utils/callableFunctions/access', () => ({
  resolveCallableFunctionsEnabled: mockResolveCallableFunctions,
}));

vi.mock('@bike4mind/server-utils/billing/cheapLane', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/billing/cheapLane')>()),
  admitCheapLaneTurn: mockAdmitCheapLaneTurn,
}));

vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/billing/freeTierDailyCapGate')>()),
  checkFreeTierDailySpendCap: mockCapCheck,
}));
const mockFeatureLimit = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit')>()),
  checkFreeTierFeatureDailyLimit: mockFeatureLimit,
}));

vi.mock('@bike4mind/server-utils/videoGenerations/buildVideoToolConfig', () => ({
  buildVideoToolConfig: vi.fn(async () => ({ usableModels: ['test-video'], createJob: vi.fn() })),
}));

vi.mock('@bike4mind/server-utils/callableFunctions/functionToolHost', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/callableFunctions/functionToolHost')>();
  return { ...actual, functionAndConnectorToolHost: vi.fn(actual.functionAndConnectorToolHost) };
});
vi.mock('@bike4mind/server-utils/generationJobs/audioJobWiring', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/server-utils/generationJobs/audioJobWiring')>();
  return { ...actual, buildAudioToolJobs: vi.fn(actual.buildAudioToolJobs) };
});

describe('questProcessor getVideoToolConfigResolver', () => {
  it('offers no video resolver on an API-key turn', async () => {
    const { getVideoToolConfigResolver } = await import('./questProcessor');
    expect(getVideoToolConfigResolver('key-1', 'u1')).toBeUndefined();
  }, 120_000);

  it('offers a video resolver on a session turn', async () => {
    const { getVideoToolConfigResolver } = await import('./questProcessor');
    const { buildVideoToolConfig } = await import('@bike4mind/server-utils/videoGenerations/buildVideoToolConfig');
    const resolver = getVideoToolConfigResolver(undefined, 'u1');
    expect(resolver).toBeTypeOf('function');
    await resolver?.();
    expect(buildVideoToolConfig).toHaveBeenCalledWith('u1', expect.anything());
  }, 120_000);
});

vi.mock('@bike4mind/server-utils/musicGenerations/buildMusicToolConfig', () => ({
  buildMusicToolConfig: vi.fn(async () => ({ usableModels: ['test-music'], createJob: vi.fn() })),
}));

describe('questProcessor getMusicToolConfigResolver', () => {
  it('offers no music resolver on an API-key turn', async () => {
    const { getMusicToolConfigResolver } = await import('./questProcessor');
    expect(getMusicToolConfigResolver('key-1', 'u1')).toBeUndefined();
  }, 120_000);

  it('offers a music resolver on a session turn', async () => {
    const { getMusicToolConfigResolver } = await import('./questProcessor');
    const { buildMusicToolConfig } = await import('@bike4mind/server-utils/musicGenerations/buildMusicToolConfig');
    const resolver = getMusicToolConfigResolver(undefined, 'u1');
    expect(resolver).toBeTypeOf('function');
    await resolver?.();
    expect(buildMusicToolConfig).toHaveBeenCalledWith('u1', expect.anything());
  }, 120_000);
});

vi.mock('@bike4mind/services/imageJobs', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/imageJobs')>()),
  createImageJobs: vi.fn(async () => ({ ok: true, groupId: 'g1', jobs: [], created: true })),
}));

vi.mock('@bike4mind/server-utils/generationJobs/wiring', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/generationJobs/wiring')>()),
  getCreateImageJobsDeps: vi.fn(() => ({ marker: 'image-deps' })),
}));

describe('questProcessor getImageJobsResolver', () => {
  it('keeps an API-key turn on the in-process image tools', async () => {
    const { getImageJobsResolver } = await import('./questProcessor');
    expect(getImageJobsResolver('key-1')).toBeUndefined();
  }, 120_000);

  it('gives a session turn a createJobs bound to the image job deps', async () => {
    const { getImageJobsResolver } = await import('./questProcessor');
    const { createImageJobs } = await import('@bike4mind/services/imageJobs');
    const createJobs = await getImageJobsResolver(undefined)?.();
    const input = { user: { id: 'u1', organizationId: null }, request: {}, count: 1, source: 'agent' as const };
    await createJobs?.(input);
    expect(createImageJobs).toHaveBeenCalledWith(input, { marker: 'image-deps' });
  }, 120_000);
});

describe('questProcessor job origin', () => {
  it.each(['video', 'music', 'image'] as const)(
    'stores the turn origin on a %s job',
    async kind => {
      const quest = await import('./questProcessor');
      const { generationJobRepository } = await import('@bike4mind/database');
      const { createImageJobs } = await import('@bike4mind/services/imageJobs');
      const { buildVideoToolConfig } = await import('@bike4mind/server-utils/videoGenerations/buildVideoToolConfig');
      const { buildMusicToolConfig } = await import('@bike4mind/server-utils/musicGenerations/buildMusicToolConfig');
      const origin = { client: 'desktop' as const, impersonated: true };
      const repositoryFor = {
        video: async () => {
          await quest.getVideoToolConfigResolver(undefined, 'u1', origin)?.();
          return vi.mocked(buildVideoToolConfig).mock.lastCall![1].createDeps.repository;
        },
        music: async () => {
          await quest.getMusicToolConfigResolver(undefined, 'u1', origin)?.();
          return vi.mocked(buildMusicToolConfig).mock.lastCall![1].createDeps.repository;
        },
        image: async () => {
          const createJobs = await quest.getImageJobsResolver(undefined, origin)?.();
          await createJobs?.({} as never);
          return vi.mocked(createImageJobs).mock.lastCall![1].repository;
        },
      };
      const createJob = vi.spyOn(generationJobRepository, 'createJob').mockResolvedValue({} as never);
      try {
        await (await repositoryFor[kind]()).createJob({ kind } as never);
        expect(createJob).toHaveBeenCalledExactlyOnceWith({ kind, ...origin });
      } finally {
        createJob.mockRestore();
      }
    },
    120_000
  );
});

describe('questProcessor getStaticOptions', () => {
  it('wires the shared operational billing adapter into tool execution', async () => {
    const { getStaticOptions } = await import('./questProcessor');
    const { operationalBillingAdapters } = await import('@bike4mind/server-utils/billing/operationalBilling');

    expect(getStaticOptions().db.operationalBilling).toBe(operationalBillingAdapters);
  }, 120_000);

  it('wires Space membership so Space lake grants resolve in chat turns', async () => {
    const { getStaticOptions } = await import('./questProcessor');
    const { lakeSpaceMembership } = await import('@bike4mind/server-utils/dataLakes/lakeSpaceMembership');

    expect(getStaticOptions().db.spaceMembership).toBe(lakeSpaceMembership);
  }, 120_000);

  it('wires the save_content_to_data_lake audit adapters', async () => {
    // The handler's transitive import graph (services + database + slack) is heavy enough
    // that resolving it inside a test can exceed the default timeout.
    const { getStaticOptions } = await import('./questProcessor');

    const { db } = getStaticOptions();

    // Without any one of these, saveContentAdapters() in
    // b4m-core/services/src/llm/tools/implementation/dataLakeContent/adapters.ts returns null and
    // the tool answers NOT_AVAILABLE instead of saving.
    expect(db.lakeMembershipRemovals).toBeDefined();
    expect(db.lakeConfigChangeEvents).toBeDefined();
    expect(db.lakeMembershipChangeEvents).toBeDefined();
  }, 120_000);

  // This factory is hand-maintained (unlike the shared defaults), so losing the table here
  // silently re-opens every surface denial on this route only.
  it('carries the contributed surface denials into the options', async () => {
    const { getStaticOptions } = await import('./questProcessor');

    // The queue processor is the web chat turn that renders the confirm card.
    expect(getStaticOptions().customMcp?.listConnections).toBeTypeOf('function');
    expect(getStaticOptions().workspaceDeniedTools).toBe(premiumWorkspaceDeniedTools);
    expect(getStaticOptions().workspaceSessionSettings).toBe(premiumWorkspaceSessionSettings);
  }, 120_000);

  it('wires the decide tool seam, so web chat can offer decide', async () => {
    const { getStaticOptions } = await import('./questProcessor');
    const { runDecideToolSeam } = await import('@bike4mind/server-utils/utils/chatCompletionDefaults');

    expect(getStaticOptions().decide).toBe(runDecideToolSeam);
  }, 120_000);
});

describe('processQuest', () => {
  it('forwards the queued authOrigin and apiKeyId to process() unchanged', async () => {
    const { processQuest } = await import('./questProcessor');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
    const params = {
      userId: 'user-1',
      sessionId: 'session-1',
      questId: 'quest-1',
      params: {},
      authOrigin: 'apiKey',
      apiKeyId: 'k1',
    };

    await processQuest(params as never, logger as never);

    expect(mockProcess).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ authOrigin: 'apiKey', apiKeyId: 'k1' }) })
    );
  }, 120_000);

  it('hands the turn the requester Space reach, without widening the user object', async () => {
    const { processQuest } = await import('./questProcessor');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
    processOptions.mockClear();

    await processQuest(
      { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, authOrigin: 'session' } as never,
      logger as never
    );

    const options = processOptions.mock.lastCall?.[0] as { spaceReach?: unknown; user: object };
    expect(options.spaceReach).toEqual(SPACE_REACH);
    expect(spaceReachOf(options.user)).toBeUndefined();
  }, 120_000);

  describe('cheap-lane admission', () => {
    const model = 'fixture-cheap';
    const params = {
      userId: 'user-1',
      sessionId: 'session-1',
      questId: 'quest-1',
      params: { model },
      authOrigin: 'session',
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };

    beforeEach(() => {
      mockAdmitCheapLaneTurn.mockReset();
      mockCapCheck.mockClear();
      processOptions.mockClear();
    });

    it.each([undefined, { model: 'different-model', requestsPerMinute: 10 }])(
      'keeps ordinary caps without matching admission %j',
      async cheapLaneAdmission => {
        const { processQuest } = await import('./questProcessor');
        await processQuest({ ...params, cheapLaneAdmission } as never, logger as never);

        expect(mockAdmitCheapLaneTurn).not.toHaveBeenCalled();
        expect(mockCapCheck.mock.lastCall?.[0]).not.toHaveProperty('cheapLane');
        expect(mockFeatureLimit.mock.lastCall?.[0]).not.toHaveProperty('cheapLane');
        expect(processOptions.mock.lastCall?.[0]).not.toHaveProperty('cheapLane');
      }
    );

    it('takes a free try from the in-process argument only, never from the quest body', async () => {
      const { processQuest } = await import('./questProcessor');
      const modelTrial = {
        grantedModelId: model,
        cheapLane: { turn: { model, webSession: true, laneModels: [model] } },
      };

      await processQuest({ ...params, modelTrial, grantedModelId: model } as never, logger as never);
      expect(processOptions.mock.lastCall?.[0]).not.toHaveProperty('grantedModelId');
      expect(processOptions.mock.lastCall?.[0]).not.toHaveProperty('cheapLane');

      await processQuest(params as never, logger as never, { modelTrial: modelTrial as never });
      expect(processOptions).toHaveBeenLastCalledWith(expect.objectContaining(modelTrial));
      expect(mockCapCheck.mock.lastCall?.[0]).not.toHaveProperty('cheapLane');
    });

    it('rechecks the matching door admission and passes its limits to the completion', async () => {
      const { processQuest } = await import('./questProcessor');
      const previousAdmission = { model, requestsPerMinute: 10 };
      const turn = { model, webSession: true, laneModels: [model] };
      mockAdmitCheapLaneTurn.mockResolvedValue({ turn, capped: true, inLane: true, maxPromptTokens: 100_000 });

      await processQuest({ ...params, cheapLaneAdmission: previousAdmission } as never, logger as never);

      expect(mockAdmitCheapLaneTurn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ previousAdmission, request: { model, webSession: true } })
      );
      expect(mockCapCheck).toHaveBeenLastCalledWith(expect.objectContaining({ cheapLane: turn }));
      expect(mockFeatureLimit).toHaveBeenLastCalledWith(expect.objectContaining({ feature: 'chat', cheapLane: turn }));
      expect(processOptions).toHaveBeenLastCalledWith(
        expect.objectContaining({ cheapLane: expect.objectContaining({ turn, maxPromptTokens: 100_000 }) })
      );
    });
  });

  it('passes an injected frame sender to the process', async () => {
    const { processQuest } = await import('./questProcessor');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
    const params = { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {} };
    const clientMessageSender = { sendToClient: vi.fn() };

    await processQuest(params as never, logger as never, { clientMessageSender });

    expect(processOptions.mock.lastCall?.[0]).toEqual(expect.objectContaining({ clientMessageSender }));
  }, 120_000);

  it('hands process() a resolver that asks whether callable functions are on for the turn owner', async () => {
    const { processQuest } = await import('./questProcessor');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
    const params = { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {} };

    await processQuest(params as never, logger as never);
    const { callableFunctionsResolver } = mockProcess.mock.lastCall?.[0] as {
      callableFunctionsResolver: () => Promise<boolean>;
    };
    const { user } = processOptions.mock.lastCall?.[0] as { user: unknown };

    await expect(callableFunctionsResolver()).resolves.toBe(true);
    expect(mockResolveCallableFunctions).toHaveBeenCalledWith(user);
  }, 120_000);

  it('wires the moderation escalation notifier', async () => {
    const { processQuest } = await import('./questProcessor');
    const { publishModerationEscalation } = await import('@bike4mind/server-utils/utils/chatCompletionDefaults');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };

    await processQuest(
      { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {} } as never,
      logger as never
    );

    expect(processOptions.mock.calls.at(-1)?.[0].notifyModerationEscalation).toBe(publishModerationEscalation);
  }, 120_000);

  it.each([
    ['withholds the admin role when the payload says so', true, false],
    ['keeps the stored role for a payload without the field', undefined, true],
  ])(
    '%s',
    async (_, adminRoleWithheld, expected) => {
      const { User } = await import('@bike4mind/database');
      vi.mocked(User.findById).mockResolvedValueOnce({ _id: 'user-1', isAdmin: true } as never);
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      processOptions.mockClear();
      mockCapCheck.mockImplementationOnce(({ user }: { user: { isAdmin?: boolean } }) => {
        expect(user.isAdmin).toBe(true);
      });

      await processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, adminRoleWithheld } as never,
        logger as never
      );

      expect(processOptions.mock.calls[0][0].user.isAdmin).toBe(expected);
      expect(mockCapCheck).toHaveBeenCalled();
    },
    120_000
  );

  it.each([
    ['withholds the admin role from a tool that re-reads the owner', true, false],
    ['hands tools the stored role for a payload without the field', undefined, true],
  ])(
    '%s',
    async (_, adminRoleWithheld, expected) => {
      const { userRepository } = await import('@bike4mind/database');
      const { getStaticOptions, processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      processOptions.mockClear();

      await processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, adminRoleWithheld } as never,
        logger as never
      );

      const { users } = processOptions.mock.calls[0][0].db;
      if (!adminRoleWithheld) expect(users).toBe(getStaticOptions().db.users);
      const findUser = vi.spyOn(userRepository, 'findById').mockResolvedValueOnce({ isAdmin: true } as never);
      try {
        expect((await users.findById('user-1')).isAdmin).toBe(expected);
      } finally {
        findUser.mockRestore();
      }
    },
    120_000
  );

  it.each([
    ['withholds every admin_ tool when the admin role is withheld', true, false],
    ['injects the admin tools for an admin without the withheld flag', undefined, true],
  ])(
    '%s',
    async (_, adminRoleWithheld, expectsAdminTools) => {
      const { User } = await import('@bike4mind/database');
      vi.mocked(User.findById).mockResolvedValueOnce({ _id: 'user-1', isAdmin: true } as never);
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      mockProcess.mockClear();

      await processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, adminRoleWithheld } as never,
        logger as never
      );

      expect(mockProcess).toHaveBeenCalledTimes(1);
      const externalToolNames = Object.keys(mockProcess.mock.lastCall?.[0].externalTools ?? {});
      const adminToolNames = externalToolNames.filter(name => name.startsWith('admin_'));
      if (expectsAdminTools) {
        expect(adminToolNames).toContain('admin_get_usage_signals');
      } else {
        expect(adminToolNames).toEqual([]);
      }
    },
    120_000
  );

  it.each([undefined, 'team-org'])(
    'forwards the quest billing organization %s to the daily cap',
    async organizationId => {
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };

      await processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, organizationId } as never,
        logger as never
      );

      expect(mockCapCheck).toHaveBeenLastCalledWith(expect.objectContaining({ billingOrganizationId: organizationId }));
      expect(mockFeatureLimit).toHaveBeenLastCalledWith(
        expect.objectContaining({ feature: 'chat', billingOrganizationId: organizationId })
      );
      expect(mockProcess).toHaveBeenLastCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ organizationId }) })
      );
    },
    120_000
  );

  it.each([
    ['overall', mockCapCheck],
    ['chat', mockFeatureLimit],
  ])(
    'settles a quest over the %s daily limit with the message instead of throwing or calling the model',
    async (_name, check) => {
      const { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError } = await import('@bike4mind/common');
      const { questRepository } = await import('@bike4mind/database');
      const settle = vi.spyOn(questRepository, 'settleIfUnfinished').mockResolvedValue(true);
      const capError = new TooManyRequestsError('Daily free-tier credit limit reached. Try again tomorrow.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
      });
      check.mockRejectedValueOnce(capError);
      mockProcess.mockClear();
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };

      await expect(
        processQuest(
          { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {} } as never,
          logger as never
        )
      ).resolves.toBeUndefined();

      expect(settle).toHaveBeenCalledWith('quest-1', {
        status: 'stopped',
        type: 'error',
        reply: capError.message,
        replies: [capError.message],
        turnStop: { cause: 'refused', at: expect.any(Date) },
      });
      expect(mockProcess).not.toHaveBeenCalled();
      settle.mockRestore();
    },
    120_000
  );

  describe('spend freeze', () => {
    const frozenRecord = { scopeType: 'User', frozenAt: new Date('2026-11-16T00:00:00.000Z'), reason: 'internal' };
    const run = async (extra: Record<string, unknown> = {}) => {
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      return processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, ...extra } as never,
        logger as never
      );
    };

    it('settles a frozen quest as spend_frozen and acks, with no cap check and no model call', async () => {
      const { questRepository } = await import('@bike4mind/database');
      const settle = vi.spyOn(questRepository, 'settleIfUnfinished').mockResolvedValue(true);
      mockFindActiveFreeze.mockResolvedValueOnce(frozenRecord);
      mockProcess.mockClear();
      mockCapCheck.mockClear();
      mockLiveActivityEnd.mockClear();
      mockSettleFeatureOperation.mockClear();

      await expect(run()).resolves.toBeUndefined();

      expect(settle).toHaveBeenCalledWith(
        'quest-1',
        expect.objectContaining({ status: 'stopped', type: 'error', errorCode: 'spend_frozen' })
      );
      const settled = settle.mock.calls[0][1] as { reply: string };
      expect(settled.reply).not.toContain('internal');
      expect(mockCapCheck).not.toHaveBeenCalled();
      expect(mockProcess).not.toHaveBeenCalled();
      expect(mockLiveActivityEnd.mock.calls).toEqual([['failed']]);
      expect(mockSettleFeatureOperation).toHaveBeenCalledWith('quest-1', expect.anything());
      settle.mockRestore();
    }, 120_000);

    it('leaves the creating user out of an org-billed key turn and carries the billing org', async () => {
      mockFindActiveFreeze.mockClear();
      await run({ apiKeyId: 'key-1', apiKeyBillingOwnerType: 'Organization', organizationId: 'org-1' });
      expect(mockFindActiveFreeze).toHaveBeenCalledWith({
        userId: 'user-1',
        organizationId: 'org-1',
        apiKeyId: 'key-1',
      });
    }, 120_000);

    it('checks the user on a session turn', async () => {
      mockFindActiveFreeze.mockClear();
      await run();
      expect(mockFindActiveFreeze).toHaveBeenCalledWith({ userId: 'user-1', organizationId: null, apiKeyId: null });
    }, 120_000);

    it('propagates a freeze lookup failure so the queue retries', async () => {
      mockFindActiveFreeze.mockRejectedValueOnce(new Error('mongo down'));
      await expect(run()).rejects.toThrow('mongo down');
    }, 120_000);
  });

  describe('first_value', () => {
    const visitId = 'a'.repeat(32);
    const run = async (extra: Record<string, unknown>) => {
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      await processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, ...extra } as never,
        logger as never
      );
    };
    const recordedVisits = () =>
      mockRecordFirstChatValue.mock.calls
        .map(call => (call as unknown[])[0] as { visitId?: string })
        .map(o => o.visitId);

    it('names the visit the queued turn carries', async () => {
      mockRecordFirstChatValue.mockClear();
      await run({ visitId });
      expect(recordedVisits()).toEqual([visitId]);
    }, 120_000);

    it('names no visit for a turn queued without one', async () => {
      mockRecordFirstChatValue.mockClear();
      await run({});
      expect(recordedVisits()).toEqual([undefined]);
    }, 120_000);
  });

  describe('features used by the turn', () => {
    const run = async () => {
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      return processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, client: 'desktop' } as never,
        logger as never
      );
    };

    it('reports them under the client the queued turn carries', async () => {
      turnFeatures.create.mockClear();
      turnFeatures.flush.mockClear();
      processOptions.mockClear();
      await run();
      expect(turnFeatures.create.mock.calls[0][0]).toMatchObject({ userId: 'user-1', client: 'desktop' });
      expect(processOptions).toHaveBeenCalledWith(
        expect.objectContaining({ onFeatureUsed: turnFeatures.onFeatureUsed })
      );
      expect(turnFeatures.flush).toHaveBeenCalledTimes(1);
      const { functionAndConnectorToolHost } =
        await import('@bike4mind/server-utils/callableFunctions/functionToolHost');
      const { buildAudioToolJobs } = await import('@bike4mind/server-utils/generationJobs/audioJobWiring');
      expect(functionAndConnectorToolHost).toHaveBeenLastCalledWith('chat', { client: 'desktop' });
      expect(buildAudioToolJobs).toHaveBeenLastCalledWith(undefined, { client: 'desktop' });
    }, 120_000);

    it('waits for pending reports when the turn fails', async () => {
      turnFeatures.flush.mockClear();
      mockProcess.mockRejectedValueOnce(new Error('model down'));
      await expect(run()).rejects.toThrow('model down');
      expect(turnFeatures.flush).toHaveBeenCalledTimes(1);
    }, 120_000);
  });

  it('still throws an unrelated error from the cap check', async () => {
    mockCapCheck.mockRejectedValueOnce(new Error('boom'));
    const { processQuest } = await import('./questProcessor');
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };

    await expect(
      processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {} } as never,
        logger as never
      )
    ).rejects.toThrow('boom');
  }, 120_000);

  describe('live activity end', () => {
    const run = async () => {
      const { processQuest } = await import('./questProcessor');
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
      return processQuest(
        { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {} } as never,
        logger as never
      );
    };

    it('ends once with no outcome when the turn completes', async () => {
      mockLiveActivityEnd.mockClear();
      await run();
      expect(mockLiveActivityEnd.mock.calls).toEqual([[]]);
    }, 120_000);

    it('ends once as failed on the free-tier cap path', async () => {
      const { DAILY_FREE_LIMIT_REACHED_ERROR_CODE, TooManyRequestsError } = await import('@bike4mind/common');
      const { questRepository } = await import('@bike4mind/database');
      const settle = vi.spyOn(questRepository, 'settleIfUnfinished').mockResolvedValue(true);
      mockCapCheck.mockRejectedValueOnce(
        new TooManyRequestsError('limit', { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE })
      );
      mockLiveActivityEnd.mockClear();
      await run();
      expect(mockLiveActivityEnd.mock.calls).toEqual([['failed']]);
      settle.mockRestore();
    }, 120_000);

    it('ends once as failed when the cap check throws something else', async () => {
      mockCapCheck.mockRejectedValueOnce(new Error('boom'));
      mockLiveActivityEnd.mockClear();
      await expect(run()).rejects.toThrow('boom');
      expect(mockLiveActivityEnd.mock.calls).toEqual([['failed']]);
    }, 120_000);

    it('ends once as failed when process() throws', async () => {
      mockProcess.mockRejectedValueOnce(new Error('model down'));
      mockLiveActivityEnd.mockClear();
      await expect(run()).rejects.toThrow('model down');
      expect(mockLiveActivityEnd.mock.calls).toEqual([['failed']]);
    }, 120_000);
  });
});

describe('processQuest role-held admin permissions', () => {
  const ROLE_ID = 'a'.repeat(24);
  const DELETED_ROLE_ID = 'c'.repeat(24);
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), updateMetadata: vi.fn() };
  let findRoles: {
    mockRestore: () => void;
    mockResolvedValue: (value: never) => unknown;
    mockRejectedValue: (e: Error) => unknown;
  };

  beforeEach(async () => {
    processOptions.mockClear();
    mockProcess.mockClear();
    const { adminRoleRepository } = await import('@bike4mind/database');
    findRoles = vi
      .spyOn(adminRoleRepository, 'findByIds')
      .mockResolvedValue([{ permissions: ['settings:manage'] }] as never) as unknown as typeof findRoles;
  });

  afterEach(() => findRoles.mockRestore());

  async function run(fields: Record<string, unknown>, adminRoleWithheld?: boolean) {
    const { User } = await import('@bike4mind/database');
    vi.mocked(User.findById).mockResolvedValueOnce({ _id: 'user-1', id: 'user-1', ...fields } as never);
    const { processQuest } = await import('./questProcessor');
    await processQuest(
      { userId: 'user-1', sessionId: 'session-1', questId: 'quest-1', params: {}, adminRoleWithheld } as never,
      logger as never
    );
    return processOptions.mock.calls.at(-1)?.[0].user as Parameters<typeof hasAdminPermission>[0];
  }

  it('hands the completion a user whose only grant comes from a role', async () => {
    expect(hasAdminPermission(await run({ adminRoleIds: [ROLE_ID] }), 'settings:manage')).toBe(true);
  }, 120_000);

  it('refuses the permission on the next call once the role is removed', async () => {
    expect(hasAdminPermission(await run({ adminRoleIds: [ROLE_ID] }), 'settings:manage')).toBe(true);
    expect(hasAdminPermission(await run({ adminRoleIds: [] }), 'settings:manage')).toBe(false);
  }, 120_000);

  it('grants nothing for a deleted or malformed role id', async () => {
    findRoles.mockResolvedValue([] as never);

    const user = await run({ adminRoleIds: [DELETED_ROLE_ID, 'not-an-id'] });

    expect(findRoles).toHaveBeenCalledWith([DELETED_ROLE_ID]);
    expect(hasAdminPermission(user, 'settings:manage')).toBe(false);
  }, 120_000);

  it('does not start the completion when the role lookup throws', async () => {
    findRoles.mockRejectedValue(new Error('db down'));

    await expect(run({ adminRoleIds: [ROLE_ID] })).rejects.toThrow('db down');

    expect(processOptions).not.toHaveBeenCalled();
    expect(mockProcess).not.toHaveBeenCalled();
  }, 120_000);

  it('keeps the withheld admin role withheld for a role-only delegate', async () => {
    const user = await run({ adminRoleIds: [ROLE_ID] }, true);

    expect(findRoles).toHaveBeenCalledWith([ROLE_ID]);
    expect(hasAdminPermission(user, 'settings:manage')).toBe(false);
  }, 120_000);
});
