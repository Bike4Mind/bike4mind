import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
vi.mock('@bike4mind/server-utils/utils/thinkingVisibility', () => ({
  resolveThinkingVisibility: vi.fn(async () => 'raw'),
}));

// Model admission reads admin settings from the real repository; these tests exercise other gates.
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createModelAdmission: async () => ({ admits: async () => true, assert: async () => {} }),
}));
import { ImageModels } from '@bike4mind/common';

// Generated media a dispatched subagent produces is paid upstream whether or not the run
// finishes, so `processSubagentDispatch` folds it from the tool callbacks and settles it on
// every exit of `delegateToAgent` (the return and the catch), before the terminal writes and
// the DAG hook. These tests drive the real `handler` to the
// orchestrator, fire tool callbacks from a stubbed `delegateToAgent`, and assert the wallet
// deduction + audit counter. The estimator (`estimateGeneratedMediaUsd`) is real.

const benignStub: ProxyHandler<object> = {
  get(_, key) {
    if (key === 'then') return undefined;
    return `mock-${String(key)}`;
  },
};

vi.mock('sst', () => ({
  Resource: new Proxy({} as Record<string, unknown>, {
    get() {
      return new Proxy({}, benignStub);
    },
  }),
}));

vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => ({
  ApiGatewayManagementApiClient: class {
    send() {
      return Promise.resolve({});
    }
  },
  PostToConnectionCommand: class {
    constructor(public input: unknown) {}
  },
}));

vi.mock('./agentExecutorDag', async () => {
  const actual = await vi.importActual<typeof import('./agentExecutorDag')>('./agentExecutorDag');
  return { ...actual, onDagNodeTerminal: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('./agentExecutor.latticeTools', async () => {
  const actual = await vi.importActual<typeof import('./agentExecutor.latticeTools')>('./agentExecutor.latticeTools');
  return { ...actual, buildSubagentLatticeToolPool: vi.fn().mockReturnValue([]) };
});
vi.mock('./agentExecutor.subagentToolConfig', async () => {
  const actual = await vi.importActual<typeof import('./agentExecutor.subagentToolConfig')>(
    './agentExecutor.subagentToolConfig'
  );
  return { ...actual, buildSubagentToolConfig: vi.fn().mockReturnValue({}) };
});

vi.mock('./agentExecutor.audioToolConfig', () => ({
  buildAgentAudioToolJobs: vi.fn().mockResolvedValue({}),
  getAgentAudioToolJobsDeps: vi.fn().mockReturnValue({}),
}));
vi.mock('./agentExecutor.imageToolConfig', () => ({
  buildAgentImageToolConfig: vi.fn().mockResolvedValue(null),
  getAgentImageToolConfigDeps: vi.fn().mockReturnValue({}),
}));
vi.mock('./agentExecutor.videoToolConfig', () => ({
  buildAgentVideoToolConfig: vi.fn().mockResolvedValue(null),
  getAgentVideoToolConfigDeps: vi.fn().mockReturnValue({}),
}));
vi.mock('./agentExecutor.musicToolConfig', () => ({
  buildAgentMusicToolConfig: vi.fn().mockResolvedValue(null),
  getAgentMusicToolConfigDeps: vi.fn().mockReturnValue({}),
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn().mockReturnValue({}),
  getGeneratedImageStorage: vi.fn().mockReturnValue({}),
}));

const IMAGE_MODEL_ID = ImageModels.GROK_IMAGINE_IMAGE_QUALITY;

vi.mock('@bike4mind/llm-adapters', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/llm-adapters')>('@bike4mind/llm-adapters');
  return {
    ...actual,
    getAvailableModels: vi.fn().mockResolvedValue([{ id: ImageModels.GROK_IMAGINE_IMAGE_QUALITY }]),
    getLlmByModel: vi.fn().mockReturnValue({ currentModel: undefined }),
  };
});

// 1 credit per 0.001 USD, rounded up: Grok Imagine's flat 0.055 USD/image becomes exactly 55.
vi.mock('@bike4mind/utils', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/utils')>('@bike4mind/utils');
  return { ...actual, usdToCreditsStochastic: (usd: number) => Math.ceil(usd * 1000) };
});

const deductCreditsWithOrgSupportMock = vi.fn();
vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    ...actual,
    apiKeyService: { ...actual.apiKeyService, getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) },
    creditService: {
      ...actual.creditService,
      deductCreditsWithOrgSupport: (...args: unknown[]) => deductCreditsWithOrgSupportMock(...args),
    },
  };
});

type ToolCallbacks = {
  onStatusUpdate: (changes: { generationJobs: { id: string; kind: 'music' | 'video' | 'image' }[] }) => Promise<void>;
  onToolStart: (toolName: string, data: unknown) => Promise<void>;
  onToolFinish: (toolName: string, data: unknown) => Promise<void>;
};
type DelegateBehavior = (callbacks: ToolCallbacks) => Promise<unknown>;

let capturedCallbacks: ToolCallbacks | undefined;
let delegateBehavior: DelegateBehavior = async () => completedResult;

const completedResult = {
  steps: [{ content: 'work' }],
  finalAnswer: 'done',
  completionInfo: { totalCredits: 0, totalTokens: 0, iterations: 1, reachedMaxIterations: false },
};

vi.mock('@bike4mind/services/llm', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services/llm')>('@bike4mind/services/llm');
  return {
    ...actual,
    resolveToolAvailability: vi.fn().mockResolvedValue({}),
    buildSharedTools: vi.fn().mockImplementation((_deps: unknown, callbacks: ToolCallbacks) => {
      capturedCallbacks = callbacks;
      return [];
    }),
    ServerAgentStore: class {
      getAgent() {
        return { name: 'researcher', allowedTools: [], deniedTools: [] };
      }
    },
    ServerSubagentOrchestrator: class {
      delegateToAgent() {
        if (!capturedCallbacks) throw new Error('buildSharedTools was not called before delegateToAgent');
        return delegateBehavior(capturedCallbacks);
      }
    },
  };
});

const childDoc = {
  id: 'child-1',
  status: 'pending',
  abortedAt: null,
  userId: 'user-1',
  sessionId: 'session-1',
  questId: 'quest-1',
  linkedQuestId: 'parent-quest',
  resolvedEnabledTools: ['music_generation', 'video_generation', 'image_generation'],
  organizationId: null,
  parentExecutionId: 'parent-1',
  dagNodeId: 'node-b',
  model: 'claude-sonnet-5',
  query: 'summarize the corpus',
  subagentConfig: { agentName: 'researcher', thoroughness: 'very_thorough' },
};

const mockMarkFailed = vi.fn().mockResolvedValue(undefined);
const mockMarkComplete = vi.fn().mockResolvedValue(undefined);
const mockIncrementCreditsUsed = vi.fn().mockResolvedValue(undefined);
const mockMarkAborted = vi.fn().mockResolvedValue(undefined);
const mockCheckAbortFlag = vi.fn().mockResolvedValue(false);
const mockRecordUsageEvent = vi.fn().mockResolvedValue(undefined);
const mockAddGenerationJobs = vi.fn().mockResolvedValue(undefined);
const mockPublishJobs = vi.fn().mockResolvedValue(undefined);
let rootOverrides: Record<string, unknown> = {};
let childOverrides: Record<string, unknown> = {};

vi.mock('./agentExecutor.generationJobs', async () => {
  const actual = await vi.importActual<typeof import('./agentExecutor.generationJobs')>(
    './agentExecutor.generationJobs'
  );
  return {
    ...actual,
    publishRunGenerationJobs: (input: Parameters<typeof actual.publishRunGenerationJobs>[0]) =>
      actual.publishRunGenerationJobs({ ...input, sendWs: mockPublishJobs }),
  };
});

vi.mock('@bike4mind/database', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database');
  vi.spyOn(actual.agentExecutionRepository, 'findById').mockImplementation(
    async id =>
      (id === 'parent-1'
        ? { ...childDoc, id: 'parent-1', parentExecutionId: undefined, subagentConfig: undefined, ...rootOverrides }
        : { ...childDoc, ...childOverrides }) as never
  );
  vi.spyOn(actual.questRepository, 'addGenerationJobs').mockImplementation((...args) => mockAddGenerationJobs(...args));
  vi.spyOn(actual.agentExecutionRepository, 'claimExecution').mockResolvedValue(true as never);
  vi.spyOn(actual.agentExecutionRepository, 'updateConnectionId').mockResolvedValue(undefined as never);
  vi.spyOn(actual.agentExecutionRepository, 'markComplete').mockImplementation((...args) => mockMarkComplete(...args));
  vi.spyOn(actual.agentExecutionRepository, 'incrementCreditsUsed').mockImplementation((...args) =>
    mockIncrementCreditsUsed(...args)
  );
  vi.spyOn(actual.agentExecutionRepository, 'markFailed').mockImplementation((...args) => mockMarkFailed(...args));
  vi.spyOn(actual.agentExecutionRepository, 'markFailedIfActive').mockImplementation(async (...args) => {
    await mockMarkFailed(...args);
    return true;
  });
  vi.spyOn(actual.agentExecutionRepository, 'markAborted').mockImplementation((...args) => mockMarkAborted(...args));
  vi.spyOn(actual.agentExecutionRepository, 'checkAbortFlag').mockImplementation((...args) =>
    mockCheckAbortFlag(...args)
  );
  vi.spyOn(actual.usageEventRepository, 'record').mockImplementation((...args) => mockRecordUsageEvent(...args));
  vi.spyOn(actual.User, 'findById').mockResolvedValue({ id: 'user-1', currentCredits: 100 } as never);
  vi.spyOn(actual.sessionRepository, 'findById').mockResolvedValue({
    id: 'session-1',
    userId: 'user-1',
    disableUserIntegrations: true,
  } as never);
  vi.spyOn(actual.organizationRepository, 'findById').mockResolvedValue(null as never);
  vi.spyOn(actual.agentRepository, 'listForUser').mockResolvedValue([] as never);
  vi.spyOn(actual.agentRepository, 'listForOrganization').mockResolvedValue([] as never);
  vi.spyOn(actual.adminSettingsRepository, 'getSettingsValue').mockResolvedValue(false as never);
  // No model configurations; an unread one fails the run closed (see loadRunnableModels).
  vi.spyOn(actual.adminSettingsRepository, 'findOne').mockResolvedValue(null as never);
  vi.spyOn(actual.spendFreezeRepository, 'findActiveForSubject').mockResolvedValue(null);
  return { ...actual, connectDB: vi.fn().mockResolvedValue(undefined) };
});

function dagNodeDispatchEvent() {
  return {
    Records: [
      {
        messageId: 'msg-1',
        body: JSON.stringify({
          kind: 'dag_node_dispatch',
          childExecutionId: 'child-1',
          connectionId: 'conn-1',
          dagNodeId: 'node-b',
        }),
      },
    ],
  } as never;
}

// Mutable so a test can push the run past the dispatcher's deadline buffer mid-flight.
let remainingMs = 600_000;
const lambdaContext = { getRemainingTimeInMillis: () => remainingMs } as never;
const imagePayload = { model: IMAGE_MODEL_ID, n: 1, paths: ['generated/bicycle.png'] };
const EXPECTED_IMAGE_CREDITS = 55;
const audioPayload = { kind: 'sound_effect' };

async function dagHookMock() {
  const { onDagNodeTerminal } = await import('./agentExecutorDag');
  return vi.mocked(onDagNodeTerminal);
}
// Matches `SUBAGENT_ABORT_POLL_MS` in agentExecutor.ts.
const ABORT_POLL_MS = 5_000;

/** Fire one abort-poller tick and let its `checkAbortFlag` promise settle. */
async function tickAbortPoller() {
  await vi.advanceTimersByTimeAsync(ABORT_POLL_MS);
}

describe('processSubagentDispatch generated-media billing', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    capturedCallbacks = undefined;
    rootOverrides = {};
    childOverrides = {};
    delegateBehavior = async () => completedResult;
    remainingMs = 600_000;
    deductCreditsWithOrgSupportMock.mockResolvedValue(undefined);
    mockCheckAbortFlag.mockResolvedValue(false);
    // Only the abort poller's interval is faked; every other timer in the handler stays real.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const llmAdapters = await import('@bike4mind/llm-adapters');
    vi.mocked(llmAdapters.getAvailableModels).mockResolvedValue([{ id: IMAGE_MODEL_ID }] as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('persists dispatched child jobs on the root reply and sends the root progress frame', async () => {
    const jobs = [
      { id: 'song', kind: 'music' },
      { id: 'clip', kind: 'video' },
      { id: 'picture', kind: 'image' },
    ] as const;
    delegateBehavior = async callbacks => {
      await callbacks.onStatusUpdate({ generationJobs: [...jobs] });
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');
    await handler(dagNodeDispatchEvent(), lambdaContext);
    expect(mockAddGenerationJobs).toHaveBeenCalledWith('parent-quest', jobs);
    expect(mockPublishJobs).toHaveBeenCalledWith('progress', {
      executionId: 'parent-1',
      questId: 'parent-quest',
      generationJobs: jobs,
    });
    expect(mockAddGenerationJobs.mock.invocationCallOrder[0]).toBeLessThan(mockPublishJobs.mock.invocationCallOrder[0]);
    expect(deductCreditsWithOrgSupportMock).not.toHaveBeenCalled();
  });

  it('builds only root-enabled media against the shared quest cap', async () => {
    const { handler } = await import('./agentExecutor');
    const { buildAgentMusicToolConfig } = await import('./agentExecutor.musicToolConfig');
    const { buildAgentVideoToolConfig } = await import('./agentExecutor.videoToolConfig');
    const { buildAgentAudioToolJobs } = await import('./agentExecutor.audioToolConfig');
    const { buildSharedTools } = await import('@bike4mind/services/llm');
    await handler(dagNodeDispatchEvent(), lambdaContext);
    for (const builder of [buildAgentMusicToolConfig, buildAgentVideoToolConfig]) {
      expect(builder).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          questId: 'parent-quest',
          toolEnabled: true,
        }),
        expect.anything()
      );
    }
    expect(buildAgentAudioToolJobs).toHaveBeenCalledWith(
      expect.objectContaining({ toolEnabled: false }),
      expect.anything()
    );
    expect(buildSharedTools).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        enabledTools: ['music_generation', 'video_generation', 'image_generation'],
      })
    );
  });

  it('creates media jobs under the client and impersonation mark the child inherited', async () => {
    childOverrides = { client: 'desktop', impersonated: true };
    const { handler } = await import('./agentExecutor');
    const { getAgentMusicToolConfigDeps } = await import('./agentExecutor.musicToolConfig');
    const { getAgentVideoToolConfigDeps } = await import('./agentExecutor.videoToolConfig');
    const { getAgentAudioToolJobsDeps } = await import('./agentExecutor.audioToolConfig');
    const { getAgentImageToolConfigDeps } = await import('./agentExecutor.imageToolConfig');
    await handler(dagNodeDispatchEvent(), lambdaContext);
    for (const getDeps of [
      getAgentMusicToolConfigDeps,
      getAgentVideoToolConfigDeps,
      getAgentAudioToolJobsDeps,
      getAgentImageToolConfigDeps,
    ]) {
      expect(getDeps).toHaveBeenCalledExactlyOnceWith(expect.anything(), { client: 'desktop', impersonated: true });
    }
  });

  it('threads the root API key to the existing media exclusion builders', async () => {
    rootOverrides = { apiKeyId: 'root-key' };
    const { handler } = await import('./agentExecutor');
    const { buildAgentMusicToolConfig } = await import('./agentExecutor.musicToolConfig');
    const { buildAgentVideoToolConfig } = await import('./agentExecutor.videoToolConfig');
    await handler(dagNodeDispatchEvent(), lambdaContext);
    for (const builder of [buildAgentMusicToolConfig, buildAgentVideoToolConfig]) {
      expect(builder).toHaveBeenCalledWith(expect.objectContaining({ apiKeyId: 'root-key' }), expect.anything());
    }
  });

  it('does not restore root-profile denied media or add a content reader', async () => {
    rootOverrides = { profileDeniedTools: ['music_generation'], messageFileIds: ['file-1'] };
    const { handler } = await import('./agentExecutor');
    const { buildSharedTools } = await import('@bike4mind/services/llm');
    await handler(dagNodeDispatchEvent(), lambdaContext);
    expect(buildSharedTools).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        enabledTools: ['video_generation', 'image_generation'],
      })
    );
  });

  it('deducts the generated-image credits from the wallet and mirrors them onto the child audit counter', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    const result = await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(result).toEqual({ batchItemFailures: [] });
    expect(deductCreditsWithOrgSupportMock).toHaveBeenCalledTimes(1);
    expect(deductCreditsWithOrgSupportMock.mock.calls[0][0]).toMatchObject({
      type: 'text_generation_usage',
      credits: EXPECTED_IMAGE_CREDITS,
      sessionId: 'session-1',
      questId: 'quest-1',
      model: 'claude-sonnet-5',
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(mockIncrementCreditsUsed).toHaveBeenCalledWith('child-1', EXPECTED_IMAGE_CREDITS);
    // Settled before the terminal write, so a parent woken by the DAG hook rolls up the media too.
    expect(mockIncrementCreditsUsed.mock.invocationCallOrder[0]).toBeLessThan(
      mockMarkComplete.mock.invocationCallOrder[0]
    );
  });

  it('still deducts media generated before the run rejects, and marks the child failed', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      throw new Error('agent blew up');
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkFailed).toHaveBeenCalledTimes(1);
    expect(mockMarkFailed.mock.calls[0][0]).toBe('child-1');
    expect(deductCreditsWithOrgSupportMock).toHaveBeenCalledTimes(1);
    expect(deductCreditsWithOrgSupportMock.mock.calls[0][0]).toMatchObject({ credits: EXPECTED_IMAGE_CREDITS });
    expect(mockIncrementCreditsUsed).toHaveBeenCalledWith('child-1', EXPECTED_IMAGE_CREDITS);
    // Settled before the terminal write and the DAG hook, so a woken parent rolls up the media.
    const settledAt = mockIncrementCreditsUsed.mock.invocationCallOrder[0];
    expect(settledAt).toBeLessThan(mockMarkFailed.mock.invocationCallOrder[0]);
    expect(settledAt).toBeLessThan((await dagHookMock()).mock.invocationCallOrder[0]);
  });

  it('does not bill audio_generation on the dispatch rail: its generation job bills it', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolStart('audio_generation', audioPayload);
      await callbacks.onToolFinish('audio_generation', audioPayload);
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkComplete).toHaveBeenCalledTimes(1);
    expect(deductCreditsWithOrgSupportMock).not.toHaveBeenCalled();
    expect(mockIncrementCreditsUsed).not.toHaveBeenCalled();
  });

  it('does not bill an image call that started but never delivered', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolStart('image_generation', { model: IMAGE_MODEL_ID, n: 1, prompt: 'a bicycle' });
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkComplete).toHaveBeenCalledTimes(1);
    expect(deductCreditsWithOrgSupportMock).not.toHaveBeenCalled();
    expect(mockIncrementCreditsUsed).not.toHaveBeenCalled();
  });

  it('bills media on a user abort that returns a partial result, before the terminal writes', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      mockCheckAbortFlag.mockResolvedValue(true);
      await tickAbortPoller();
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkAborted).toHaveBeenCalledTimes(1);
    expect(mockMarkComplete).not.toHaveBeenCalled();
    expect(deductCreditsWithOrgSupportMock.mock.calls[0][0]).toMatchObject({ credits: EXPECTED_IMAGE_CREDITS });
    const settledAt = mockIncrementCreditsUsed.mock.invocationCallOrder[0];
    expect(settledAt).toBeLessThan(mockMarkAborted.mock.invocationCallOrder[0]);
    expect(settledAt).toBeLessThan((await dagHookMock()).mock.invocationCallOrder[0]);
  });

  it('bills media on a deadline timeout that returns a partial result', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      remainingMs = 1_000;
      await tickAbortPoller();
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkFailed).toHaveBeenCalledWith('child-1', expect.objectContaining({ timedOut: true }));
    expect(deductCreditsWithOrgSupportMock.mock.calls[0][0]).toMatchObject({ credits: EXPECTED_IMAGE_CREDITS });
    expect(mockIncrementCreditsUsed.mock.invocationCallOrder[0]).toBeLessThan(
      mockMarkFailed.mock.invocationCallOrder[0]
    );
  });

  it('keeps a completed run completed when the deadline trips during settlement', async () => {
    deductCreditsWithOrgSupportMock.mockImplementation(async () => {
      remainingMs = 1_000;
      await tickAbortPoller();
    });
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkComplete).toHaveBeenCalledTimes(1);
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(mockMarkAborted).not.toHaveBeenCalled();
  });

  it('records a usage event for the media charge when the child model resolves', async () => {
    const llmAdapters = await import('@bike4mind/llm-adapters');
    vi.mocked(llmAdapters.getAvailableModels).mockResolvedValue([
      { id: IMAGE_MODEL_ID },
      { id: 'claude-sonnet-5', backend: 'anthropic' },
    ] as never);
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockRecordUsageEvent).toHaveBeenCalledTimes(1);
    expect(mockRecordUsageEvent.mock.calls[0][0]).toMatchObject({
      requestId: 'quest-1',
      userId: 'user-1',
      feature: 'agent_execution',
      provider: 'anthropic',
      model: 'claude-sonnet-5',
      creditsCharged: EXPECTED_IMAGE_CREDITS,
      costUsd: EXPECTED_IMAGE_CREDITS / 1000,
    });
  });

  it('does not deduct anything when only a non-media tool fires', async () => {
    delegateBehavior = async callbacks => {
      await callbacks.onToolStart('web_search', { query: 'bicycles' });
      await callbacks.onToolFinish('web_search', { query: 'bicycles' });
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    const result = await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(result).toEqual({ batchItemFailures: [] });
    expect(mockMarkComplete).toHaveBeenCalledTimes(1);
    expect(deductCreditsWithOrgSupportMock).not.toHaveBeenCalled();
    expect(mockIncrementCreditsUsed).not.toHaveBeenCalled();
  });

  it('keeps the terminal status when the media deduction itself fails', async () => {
    deductCreditsWithOrgSupportMock.mockRejectedValue(new Error('wallet unavailable'));
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      return completedResult;
    };
    const { handler } = await import('./agentExecutor');

    const result = await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(result).toEqual({ batchItemFailures: [] });
    expect(deductCreditsWithOrgSupportMock).toHaveBeenCalledTimes(1);
    expect(mockMarkComplete).toHaveBeenCalledTimes(1);
    expect(mockMarkFailed).not.toHaveBeenCalled();
  });

  it('keeps the original failure when the media deduction fails on the throw path', async () => {
    deductCreditsWithOrgSupportMock.mockRejectedValue(new Error('wallet unavailable'));
    delegateBehavior = async callbacks => {
      await callbacks.onToolFinish('image_generation', imagePayload);
      throw new Error('agent blew up');
    };
    const { handler } = await import('./agentExecutor');

    await handler(dagNodeDispatchEvent(), lambdaContext);

    expect(mockMarkFailed).toHaveBeenCalledTimes(1);
    expect(mockMarkFailed).toHaveBeenCalledWith('child-1', { message: 'agent blew up', timedOut: false });
    expect(await dagHookMock()).toHaveBeenCalledTimes(1);
    expect(mockIncrementCreditsUsed).not.toHaveBeenCalled();
  });
});
