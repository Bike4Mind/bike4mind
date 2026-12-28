import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
vi.mock('@bike4mind/server-utils/utils/thinkingVisibility', () => ({
  resolveThinkingVisibility: vi.fn(async () => 'raw'),
}));

// Model admission reads admin settings from the real repository; these tests exercise other gates.
const createModelAdmissionMock = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => ({ admits: async () => true, assert: async () => {} }))
);
vi.mock('@bike4mind/server-utils/billing/meterPlatformCompletion', () => ({
  createModelAdmission: createModelAdmissionMock,
}));

vi.mock('@bike4mind/server-utils/billing/keySpendMeter', () => ({
  keySpendMeterDb: {
    userApiKeys: {
      findSpendState: vi.fn().mockResolvedValue(null),
      incrementSpend: vi.fn().mockResolvedValue(undefined),
    },
    oauthGrants: {
      findSpendState: vi.fn().mockResolvedValue(null),
      findSpendStateById: vi.fn().mockResolvedValue(null),
      incrementMonthlySpend: vi.fn().mockResolvedValue(undefined),
      incrementMonthlySpendById: vi.fn().mockResolvedValue(undefined),
    },
  },
}));

// Drives the real `handler` through a `dag_node_dispatch` message and asserts what
// `processSubagentDispatch` hands `buildSharedTools`. Harness mirrors agentExecutor.subagentMediaBilling.test.ts.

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

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: vi.fn().mockReturnValue({}),
  getGeneratedImageStorage: vi.fn().mockReturnValue({}),
}));

vi.mock('@bike4mind/llm-adapters', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/llm-adapters')>('@bike4mind/llm-adapters');
  return {
    ...actual,
    getAvailableModels: vi.fn().mockResolvedValue([]),
    getLlmByModel: vi.fn().mockReturnValue({ currentModel: undefined }),
  };
});

vi.mock('@bike4mind/services', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services')>('@bike4mind/services');
  return {
    ...actual,
    apiKeyService: { ...actual.apiKeyService, getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}) },
  };
});

const buildSharedToolsMock = vi.fn().mockReturnValue([]);

vi.mock('@bike4mind/services/llm', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/services/llm')>('@bike4mind/services/llm');
  return {
    ...actual,
    resolveToolAvailability: vi.fn().mockResolvedValue({}),
    buildSharedTools: (...args: unknown[]) => buildSharedToolsMock(...args),
    ServerAgentStore: class {
      getAgent() {
        return { name: 'researcher', allowedTools: [], deniedTools: [] };
      }
    },
    ServerSubagentOrchestrator: class {
      delegateToAgent() {
        return Promise.resolve({
          steps: [{ content: 'work' }],
          finalAnswer: 'done',
          completionInfo: { totalCredits: 0, totalTokens: 0, iterations: 1, reachedMaxIterations: false },
        });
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
  organizationId: null,
  parentExecutionId: 'parent-1',
  dagNodeId: 'node-b',
  model: 'claude-sonnet-5',
  query: 'summarize the attached files',
  subagentConfig: { agentName: 'researcher', thoroughness: 'quick' },
};

const baseSession = { id: 'session-1', userId: 'user-1', disableUserIntegrations: true };

const resolveWorkspaceSettings = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/premium-generated/premiumWorkspaceSessionSettings.generated', () => ({
  premiumWorkspaceSessionSettings: {
    'settings-workspace': { ownedFields: ['disableUserIntegrations'], resolve: resolveWorkspaceSettings },
  },
}));

vi.mock('@bike4mind/database', async () => {
  const actual = await vi.importActual<typeof import('@bike4mind/database')>('@bike4mind/database');
  vi.spyOn(actual.agentExecutionRepository, 'findById').mockResolvedValue(childDoc as never);
  vi.spyOn(actual.agentExecutionRepository, 'claimExecution').mockResolvedValue(true as never);
  vi.spyOn(actual.agentExecutionRepository, 'updateConnectionId').mockResolvedValue(undefined as never);
  vi.spyOn(actual.agentExecutionRepository, 'markComplete').mockResolvedValue(undefined as never);
  vi.spyOn(actual.agentExecutionRepository, 'incrementCreditsUsed').mockResolvedValue(undefined as never);
  vi.spyOn(actual.agentExecutionRepository, 'markFailed').mockResolvedValue(undefined as never);
  vi.spyOn(actual.agentExecutionRepository, 'markFailedIfActive').mockResolvedValue(true as never);
  vi.spyOn(actual.agentExecutionRepository, 'markAborted').mockResolvedValue(undefined as never);
  vi.spyOn(actual.agentExecutionRepository, 'checkAbortFlag').mockResolvedValue(false as never);
  vi.spyOn(actual.usageEventRepository, 'record').mockResolvedValue(undefined as never);
  vi.spyOn(actual.User, 'findById').mockResolvedValue({ id: 'user-1', currentCredits: 100 } as never);
  vi.spyOn(actual.sessionRepository, 'findById').mockResolvedValue(baseSession as never);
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

const lambdaContext = { getRemainingTimeInMillis: () => 600_000 } as never;

async function dispatchWithSession(session: Record<string, unknown>) {
  const { sessionRepository } = await import('@bike4mind/database');
  vi.mocked(sessionRepository.findById).mockResolvedValue(session as never);
  const { handler } = await import('./agentExecutor');
  const result = await handler(dagNodeDispatchEvent(), lambdaContext);
  expect(result).toEqual({ batchItemFailures: [] });
  expect(buildSharedToolsMock).toHaveBeenCalledTimes(1);
  return buildSharedToolsMock.mock.calls[0][0] as Record<string, unknown>;
}

describe('processSubagentDispatch tool deps', () => {
  // The first import of agentExecutor dominates the run; paying it here keeps it off the per-test timeout.
  beforeAll(async () => {
    await import('./agentExecutor');
  }, 120_000);

  beforeEach(() => {
    vi.clearAllMocks();
    buildSharedToolsMock.mockReturnValue([]);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("passes the session's attached files as attachedFileIds alongside its library opt-out", async () => {
    const deps = await dispatchWithSession({
      ...baseSession,
      knowledgeIds: ['file-a', 'file-b'],
      includeLibraryFiles: false,
    });

    expect(deps.attachedFileIds).toEqual(['file-a', 'file-b']);
    expect(deps.sessionIncludeLibraryFiles).toBe(false);
  });

  it("adds the parent run's message and session files to attachedFileIds", async () => {
    const { agentExecutionRepository } = await import('@bike4mind/database');
    vi.mocked(agentExecutionRepository.findById).mockImplementation((async (id: string) =>
      id === 'parent-1'
        ? { ...childDoc, id: 'parent-1', messageFileIds: ['file-m'], sessionFabFileIds: ['file-f'] }
        : childDoc) as never);
    try {
      const deps = await dispatchWithSession({ ...baseSession, knowledgeIds: ['file-a'], includeLibraryFiles: false });

      expect((deps.attachedFileIds as string[]).slice().sort()).toEqual(['file-a', 'file-f', 'file-m']);
    } finally {
      vi.mocked(agentExecutionRepository.findById).mockResolvedValue(childDoc as never);
    }
  });

  it("seeds the subagent's URL provenance from its root run's messages", async () => {
    const { agentExecutionRepository } = await import('@bike4mind/database');
    vi.mocked(agentExecutionRepository.findById).mockImplementation((async (id: string) =>
      id === 'parent-1'
        ? {
            ...childDoc,
            id: 'parent-1',
            parentExecutionId: undefined,
            checkpoint: { messages: [{ role: 'user', content: 'Read https://root.test/doc' }] },
          }
        : childDoc) as never);
    try {
      const deps = await dispatchWithSession(baseSession);
      const provenance = deps.urlProvenance as { allows(url: string): boolean };

      expect(provenance.allows('https://root.test/doc')).toBe(true);
      expect(provenance.allows('https://root.test/doc?d=x')).toBe(false);
    } finally {
      vi.mocked(agentExecutionRepository.findById).mockResolvedValue(childDoc as never);
    }
  });

  it('runs a child row saved with a retired model id on its successor', async () => {
    const { agentExecutionRepository } = await import('@bike4mind/database');
    const { getAvailableModels, getLlmByModel } = await import('@bike4mind/llm-adapters');
    const SUCCESSOR_ID = 'global.anthropic.claude-haiku-5-5';
    vi.mocked(agentExecutionRepository.findById).mockResolvedValue({
      ...childDoc,
      model: 'anthropic.claude-3-haiku-20240307-v1:0',
    } as never);
    vi.mocked(getAvailableModels).mockResolvedValueOnce([{ id: SUCCESSOR_ID }] as never);
    const llm = { currentModel: undefined as string | undefined };
    vi.mocked(getLlmByModel).mockReturnValueOnce(llm as never);
    try {
      const deps = await dispatchWithSession(baseSession);

      expect(getLlmByModel).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ modelInfo: { id: SUCCESSOR_ID } })
      );
      expect(llm.currentModel).toBe(SUCCESSOR_ID);
      expect(deps.model).toBe(SUCCESSOR_ID);
    } finally {
      vi.mocked(agentExecutionRepository.findById).mockResolvedValue(childDoc as never);
    }
  });

  it.each([
    ['a session', { authOrigin: 'session' }, false],
    ['a key', { authOrigin: 'apiKey', apiKeyId: 'key-1' }, true],
    ['a key, saved before its origin was', { apiKeyId: 'key-1' }, true],
  ])('admits the subagent model under the chat rule for %s', async (_label, fields, viaApiKey) => {
    const { agentExecutionRepository } = await import('@bike4mind/database');
    vi.mocked(agentExecutionRepository.findById).mockResolvedValue({ ...childDoc, ...fields } as never);
    try {
      await dispatchWithSession(baseSession);
      expect(createModelAdmissionMock.mock.lastCall?.[3]).toMatchObject({ feature: 'chat', viaApiKey });
    } finally {
      vi.mocked(agentExecutionRepository.findById).mockResolvedValue(childDoc as never);
    }
  });

  it('withholds the owner admin role on a child of a run whose key lacks the admin scope', async () => {
    const { agentExecutionRepository, User } = await import('@bike4mind/database');
    vi.mocked(User.findById).mockResolvedValueOnce({ id: 'user-1', currentCredits: 100, isAdmin: true } as never);
    vi.mocked(agentExecutionRepository.findById).mockResolvedValue({ ...childDoc, adminRoleWithheld: true } as never);
    try {
      const deps = await dispatchWithSession(baseSession);

      expect((deps.user as { isAdmin?: boolean }).isAdmin).toBe(false);
      const { userRepository } = await import('@bike4mind/database');
      const users = (deps.db as { users: typeof userRepository }).users;
      const findUser = vi.spyOn(userRepository, 'findById').mockResolvedValueOnce({ isAdmin: true } as never);
      try {
        expect(((await users.findById('user-1')) as { isAdmin?: boolean }).isAdmin).toBe(false);
      } finally {
        findUser.mockRestore();
      }
    } finally {
      vi.mocked(agentExecutionRepository.findById).mockResolvedValue(childDoc as never);
    }
  });

  it.each([
    { childFlag: true, loadsMcp: false },
    { childFlag: false, loadsMcp: true },
  ])(
    "loads the user's MCP servers only when the child row does not disable integrations ($childFlag)",
    async ({ childFlag, loadsMcp }) => {
      const { adminSettingsRepository, agentExecutionRepository } = await import('@bike4mind/database');
      vi.mocked(agentExecutionRepository.findById).mockResolvedValue({
        ...childDoc,
        ...(childFlag && { disableUserIntegrations: true }),
      } as never);
      try {
        await dispatchWithSession({ ...baseSession, disableUserIntegrations: false });

        expect(
          vi.mocked(adminSettingsRepository.getSettingsValue).mock.calls.some(([k]) => k === 'EnableMCPServer')
        ).toBe(loadsMcp);
      } finally {
        vi.mocked(agentExecutionRepository.findById).mockResolvedValue(childDoc as never);
      }
    }
  );

  it('passes an empty attachedFileIds when the session has no attached files', async () => {
    const deps = await dispatchWithSession(baseSession);

    expect(deps.attachedFileIds).toEqual([]);
  });

  it('fails closed when the workspace settings resolver throws: the child never reaches tool building', async () => {
    resolveWorkspaceSettings.mockRejectedValue(new Error('workspace lookup failed'));
    const { sessionRepository, agentExecutionRepository } = await import('@bike4mind/database');
    vi.mocked(sessionRepository.findById).mockResolvedValue({
      ...baseSession,
      surface: 'settings-workspace',
      disableUserIntegrations: false,
    } as never);
    const { handler } = await import('./agentExecutor');

    await expect(handler(dagNodeDispatchEvent(), lambdaContext)).resolves.toEqual({ batchItemFailures: [] });

    expect(resolveWorkspaceSettings).toHaveBeenCalledTimes(1);
    expect(buildSharedToolsMock).not.toHaveBeenCalled();
    expect(agentExecutionRepository.markFailedIfActive).toHaveBeenCalledExactlyOnceWith(
      'child-1',
      expect.objectContaining({
        message: 'Workspace session settings resolver for "settings-workspace" failed',
      })
    );
  });
});

describe('attachedFileIdsForRun', () => {
  it('unions message files, session files and session knowledge without duplicates', async () => {
    const { attachedFileIdsForRun } = await import('./agentExecutor');
    expect(attachedFileIdsForRun({ messageFileIds: ['m', 'k'], sessionFabFileIds: ['f'] }, ['k']).sort()).toEqual([
      'f',
      'k',
      'm',
    ]);
  });

  it('falls back to session knowledge alone when the run carries no attachments', async () => {
    const { attachedFileIdsForRun } = await import('./agentExecutor');
    expect(attachedFileIdsForRun(undefined, ['k'])).toEqual(['k']);
    expect(attachedFileIdsForRun(undefined, undefined)).toEqual([]);
  });
});
