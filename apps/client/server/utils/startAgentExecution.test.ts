import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockResource = vi.hoisted(() => ({ AgentExecutor: { name: 'agent-executor-fn' } }));
vi.mock('sst', () => ({ Resource: mockResource }));

const {
  mockSend,
  mockSessionFindById,
  mockOrgFindById,
  mockCleanupStaleActive,
  mockCountActive,
  mockCreateExecution,
  mockQuestCreate,
  mockQuestDeleteOne,
  mockSettleStrandedQuests,
  mockPersistLinkedQuestId,
  mockResolveExecutorName,
  mockFindRememberedApprovals,
  mockUserFindById,
  mockPinFiles,
  mockAdmitApiKeyCompletion,
  mockSessionUpdate,
  mockFindOwnedComposition,
  mockSetDirectSession,
  mockIsStudioFeatureEnabled,
} = vi.hoisted(() => ({
  mockSetDirectSession: vi.fn(),
  mockAdmitApiKeyCompletion: vi.fn(),
  mockSessionUpdate: vi.fn(),
  mockFindOwnedComposition: vi.fn(),
  mockIsStudioFeatureEnabled: vi.fn(),
  mockUserFindById: vi.fn(),
  mockPinFiles: vi.fn(),
  mockSend: vi.fn(),
  mockSessionFindById: vi.fn(),
  mockOrgFindById: vi.fn(),
  mockCleanupStaleActive: vi.fn(),
  mockCountActive: vi.fn(),
  mockCreateExecution: vi.fn(),
  mockQuestCreate: vi.fn(),
  mockQuestDeleteOne: vi.fn(),
  mockSettleStrandedQuests: vi.fn(),
  mockPersistLinkedQuestId: vi.fn(),
  mockResolveExecutorName: vi.fn(),
  mockFindRememberedApprovals: vi.fn(),
}));

vi.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class {
    send = mockSend;
  },
  InvokeCommand: class {
    constructor(public input: Record<string, unknown>) {}
  },
}));

vi.mock('@bike4mind/database', () => ({
  questRepository: { existsFileFromOtherSender: async () => false },
  sessionRepository: { findById: mockSessionFindById, update: mockSessionUpdate },
  studioCompositionRepository: { findOwned: mockFindOwnedComposition, setDirectSession: mockSetDirectSession },
  organizationRepository: { findById: mockOrgFindById },
  agentExecutionRepository: {
    cleanupStaleActive: mockCleanupStaleActive,
    countActiveByUserId: mockCountActive,
    create: mockCreateExecution,
    persistLinkedQuestId: mockPersistLinkedQuestId,
  },
  // The constructor's save() reports through mockQuestCreate too, so both insert paths are asserted alike.
  Quest: Object.assign(
    function Quest(doc: unknown) {
      return { save: () => mockQuestCreate(doc) };
    },
    { create: mockQuestCreate, deleteOne: mockQuestDeleteOne }
  ),
  sessionToolApprovalRepository: { findByUserAndSession: mockFindRememberedApprovals },
  userRepository: { findById: mockUserFindById },
}));

vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: mockOrgFindById },
}));

vi.mock('@bike4mind/server-utils/middlewares/studioFeatureFlag', () => ({
  isStudioFeatureEnabled: mockIsStudioFeatureEnabled,
}));

vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  admitApiKeyCompletion: mockAdmitApiKeyCompletion,
}));

vi.mock('@bike4mind/server-utils/managers/sessionCrud', () => ({ pinFilesToSessionKnowledge: mockPinFiles }));

vi.mock('@bike4mind/server-utils/utils/settleStrandedQuests', () => ({
  settleStrandedQuests: mockSettleStrandedQuests,
}));

vi.mock('@bike4mind/server-utils/utils/agentExecutorFunctionName', () => ({
  resolveAgentExecutorFunctionName: mockResolveExecutorName,
}));

const mockFeatureLimit = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/freeTierFeatureDailyLimit', () => ({
  checkFreeTierFeatureDailyLimit: mockFeatureLimit,
}));

import { ApiKeyScope, CreditHolderType, DATA_LAKE_TOOL_NAMES, FILE_READ_TOOL_NAMES } from '@bike4mind/common';
import { startAgentExecution, sweepMemoSize, type StartAgentExecutionInput } from './startAgentExecution';
import { HEADLESS_CONNECTION_ID } from '@bike4mind/server-utils/utils/headlessConnection';
import { MAX_CONCURRENT_EXECUTIONS_PER_USER } from './executionLimits';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;

/**
 * Every test uses a DISTINCT userId: the stale-active sweep is memoized per user in
 * module scope, so a shared id would silently skip `cleanupStaleActive` for every test
 * after the first. The session mock echoes whichever caller `input()` last built, so
 * the ownership check passes unless a test deliberately overrides it.
 */
let currentUserId = 'u1';

const input = (
  overrides: Partial<StartAgentExecutionInput> & Pick<StartAgentExecutionInput, 'userId'>
): StartAgentExecutionInput => {
  currentUserId = overrides.userId;
  return {
    sessionId: 's1',
    questId: 's1',
    query: 'optimize this',
    model: 'claude-opus-5',
    connectionId: HEADLESS_CONNECTION_ID,
    apiKeyInfo: undefined,
    ...overrides,
  };
};

/** The JSON payload handed to the executor Lambda on the most recent invoke. */
function dispatchedPayload(): Record<string, unknown> {
  const command = mockSend.mock.calls.at(-1)?.[0] as { input: { Payload: Buffer } };
  return JSON.parse(command.input.Payload.toString());
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSessionFindById.mockImplementation(async (id: string) => ({ id, userId: currentUserId }));
  mockCleanupStaleActive.mockResolvedValue([]);
  mockCountActive.mockResolvedValue(0);
  mockCreateExecution.mockResolvedValue({ id: 'exec1' });
  mockQuestCreate.mockResolvedValue({ id: 'quest1' });
  mockQuestDeleteOne.mockResolvedValue(undefined);
  mockSend.mockResolvedValue(undefined);
  mockPersistLinkedQuestId.mockResolvedValue(undefined);
  mockResolveExecutorName.mockReturnValue('agent-executor-fn');
  mockFindRememberedApprovals.mockResolvedValue(null);
  mockUserFindById.mockImplementation(async (id: string) => ({ id }));
  mockPinFiles.mockResolvedValue(undefined);
  mockAdmitApiKeyCompletion.mockResolvedValue({ release: vi.fn() });
  mockSessionUpdate.mockResolvedValue(null);
  mockFindOwnedComposition.mockImplementation(async (id: string, userId: string) => ({ id, userId }));
  mockIsStudioFeatureEnabled.mockResolvedValue(true);
  mockSetDirectSession.mockResolvedValue(undefined);
});

describe('startAgentExecution', () => {
  it.each([HEADLESS_CONNECTION_ID, 'websocket-connection'])(
    'refuses an over-quota key on %s before dispatch or persistence',
    async connectionId => {
      const error = new Error('Token rate limit exceeded');
      mockAdmitApiKeyCompletion.mockRejectedValueOnce(error);
      await expect(
        startAgentExecution(
          input({
            userId: 'quota-' + connectionId,
            connectionId,
            apiKeyInfo: {
              keyId: 'k1',
              scopes: [ApiKeyScope.AI_CHAT],
              ownerUntrusted: true,
              billingOwnerType: CreditHolderType.User,
            },
          }),
          logger
        )
      ).rejects.toBe(error);
      expect(mockAdmitApiKeyCompletion).toHaveBeenCalledWith({
        owner: 'quota-' + connectionId,
        ownerUntrusted: true,
        billingOwnerType: CreditHolderType.User,
        holdSlot: false,
      });
      expect(mockCreateExecution).not.toHaveBeenCalled();
      expect(mockQuestCreate).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    }
  );

  it('stamps the connected app on an exchange-key start and not on a personal-key start', async () => {
    const keyInfo = {
      keyId: 'k1',
      scopes: [ApiKeyScope.AI_CHAT],
      ownerUntrusted: false,
      billingOwnerType: CreditHolderType.User,
    } satisfies NonNullable<StartAgentExecutionInput['apiKeyInfo']>;
    await startAgentExecution(
      input({ userId: 'exchange-start', apiKeyInfo: { ...keyInfo, oauthExchangeClientId: 'app-a' } }),
      logger
    );
    expect(mockCreateExecution).toHaveBeenLastCalledWith(expect.objectContaining({ oauthClientId: 'app-a' }));

    await startAgentExecution(input({ userId: 'personal-start', apiKeyInfo: keyInfo }), logger);
    expect(mockCreateExecution.mock.calls.at(-1)?.[0]).not.toHaveProperty('oauthClientId');
  });

  it.each([
    ['defaults a key start to all', true, undefined, 'all'],
    ['persists a key start that asks for followed', true, 'followed', 'followed'],
    ['leaves a signed-in start unset', false, 'all', undefined],
  ] as const)('public lake scope: %s', async (name, viaKey, publicLakes, expected) => {
    const keyInfo = {
      keyId: 'k1',
      scopes: [ApiKeyScope.AI_CHAT],
      ownerUntrusted: false,
      billingOwnerType: CreditHolderType.User,
    } satisfies NonNullable<StartAgentExecutionInput['apiKeyInfo']>;
    await startAgentExecution(
      input({ userId: `lake-scope-${name}`, apiKeyInfo: viaKey ? keyInfo : undefined, publicLakes }),
      logger
    );
    expect(mockCreateExecution.mock.calls.at(-1)?.[0]?.publicLakeScope).toBe(expected);
  });

  it('stores the client and the impersonation mark, and leaves both absent when not given', async () => {
    await startAgentExecution(input({ userId: 'client-run', client: 'desktop', impersonated: true }), logger);
    expect(mockCreateExecution).toHaveBeenLastCalledWith(
      expect.objectContaining({ client: 'desktop', impersonated: true })
    );

    await startAgentExecution(input({ userId: 'clientless-run' }), logger);
    const created = mockCreateExecution.mock.calls.at(-1)?.[0];
    expect(created).not.toHaveProperty('client');
    expect(created).not.toHaveProperty('impersonated');
  });

  it('leaves signed-in starts outside the API-key quota', async () => {
    await startAgentExecution(input({ userId: 'signed-in-quota' }), logger);
    expect(mockAdmitApiKeyCompletion).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledOnce();
  });

  it('creates the execution, persists the prompt Quest, and dispatches the Lambda', async () => {
    const result = await startAgentExecution(input({ userId: 'happy-path' }), logger);

    expect(result).toEqual({ ok: true, executionId: 'exec1', questId: 'quest1' });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(dispatchedPayload()).toMatchObject({
      executionId: 'exec1',
      userId: 'happy-path',
      sessionId: 's1',
      // The REAL Quest id, never the sessionId back-reference: the executor keys the
      // client's optimistic-bubble swap off this field.
      questId: 'quest1',
      connectionId: HEADLESS_CONNECTION_ID,
    });
    // Also stamped on the execution doc, so a checkpointed continuation - which never
    // sees the start payload - can still key lake-access audit rows to the real Quest.
    expect(mockPersistLinkedQuestId).toHaveBeenCalledWith('exec1', 'quest1');
  });

  it('pins the in-app run message attachments to the session, minus message-only files', async () => {
    await startAgentExecution(
      input({
        userId: 'pins',
        messageFileIds: ['file-csv', 'file-note'],
        messageOnlyFileIds: ['file-note'],
        pinMessageFiles: true,
      }),
      logger
    );

    expect(mockPinFiles).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }), ['file-csv'], {
      user: { id: 'pins' },
      logger,
    });
  });

  it('still dispatches, and warns, when the user lookup for the pin fails', async () => {
    mockUserFindById.mockRejectedValueOnce(new Error('db'));
    const result = await startAgentExecution(
      input({ userId: 'pin-user-fails', messageFileIds: ['file-csv'], pinMessageFiles: true }),
      logger
    );

    expect(result.ok).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockPinFiles).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('session knowledge pin'),
      expect.objectContaining({ userId: 'pin-user-fails' })
    );
  });

  it('leaves a run message attachments unpinned when the door does not ask for it', async () => {
    await startAgentExecution(input({ userId: 'no-pins', messageFileIds: ['file-csv'] }), logger);
    expect(mockPinFiles).not.toHaveBeenCalled();
  });

  it('pins nothing when the start is refused', async () => {
    mockCountActive.mockResolvedValueOnce(MAX_CONCURRENT_EXECUTIONS_PER_USER);
    await startAgentExecution(
      input({ userId: 'refused-pins', messageFileIds: ['file-csv'], pinMessageFiles: true }),
      logger
    );
    expect(mockPinFiles).not.toHaveBeenCalled();
  });

  it('records the per-message attachments on the prompt Quest, as the chat path does', async () => {
    await startAgentExecution(
      input({ userId: 'attachments', messageFileIds: ['file-csv'], sessionFabFileIds: ['file-pinned'] }),
      logger
    );

    // Message files only: session files live on the session and would otherwise render as a
    // chip on every agent turn.
    expect(mockQuestCreate).toHaveBeenCalledWith(
      expect.objectContaining({ fabFileIds: ['file-csv'], attachmentsSentBy: 'attachments' })
    );
  });

  it('records an empty attachment list on the prompt Quest when the send has none', async () => {
    await startAgentExecution(input({ userId: 'no-attachments' }), logger);

    expect(mockQuestCreate).toHaveBeenCalledWith(expect.objectContaining({ fabFileIds: [] }));
  });

  it('rejects a session the caller does not own without creating anything', async () => {
    const cmd = input({ userId: 'not-owner' });
    mockSessionFindById.mockResolvedValue({ id: 's1', userId: 'someone-else' });

    const result = await startAgentExecution(cmd, logger);

    expect(result).toEqual({
      ok: false,
      reason: 'session_not_found',
      message: 'Session not found or unauthorized',
    });
    expect(mockCreateExecution).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses confidenceOverrides from a non-admin before creating anything', async () => {
    const result = await startAgentExecution(
      input({ userId: 'overrides-non-admin', confidenceOverrides: [0.1] }),
      logger
    );

    expect(result).toEqual({
      ok: false,
      reason: 'confidence_overrides_forbidden',
      message: 'Only an admin can set confidence overrides',
    });
    expect(mockCreateExecution).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses confidenceOverrides when the caller cannot be loaded', async () => {
    mockUserFindById.mockResolvedValueOnce(null);
    const result = await startAgentExecution(input({ userId: 'overrides-ghost', confidenceOverrides: [0.1] }), logger);

    expect(result).toMatchObject({ ok: false, reason: 'confidence_overrides_forbidden' });
    expect(mockCreateExecution).not.toHaveBeenCalled();
  });

  it('stores an admin caller confidenceOverrides on the execution', async () => {
    mockUserFindById.mockImplementation(async (id: string) => ({ id, isAdmin: true }));
    const result = await startAgentExecution(
      input({ userId: 'overrides-admin', confidenceOverrides: [0.9, 0.1] }),
      logger
    );

    expect(result.ok).toBe(true);
    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ confidenceOverrides: [0.9, 0.1] }));
  });

  it('refuses confidenceOverrides from an admin key without the admin scope', async () => {
    mockUserFindById.mockImplementation(async (id: string) => ({ id, isAdmin: true }));
    const result = await startAgentExecution(
      input({
        userId: 'overrides-admin-narrow-key',
        confidenceOverrides: [0.1],
        apiKeyInfo: {
          keyId: 'k1',
          scopes: [ApiKeyScope.AI_CHAT],
          ownerUntrusted: false,
          billingOwnerType: CreditHolderType.User,
        },
      }),
      logger
    );

    expect(result).toMatchObject({ ok: false, reason: 'confidence_overrides_forbidden' });
    expect(mockCreateExecution).not.toHaveBeenCalled();
  });

  it('stores confidenceOverrides from an admin key holding the admin scope', async () => {
    mockUserFindById.mockImplementation(async (id: string) => ({ id, isAdmin: true }));
    const result = await startAgentExecution(
      input({
        userId: 'overrides-admin-admin-key',
        confidenceOverrides: [0.1],
        apiKeyInfo: {
          keyId: 'k1',
          scopes: [ApiKeyScope.ADMIN, ApiKeyScope.AI_CHAT],
          ownerUntrusted: false,
          billingOwnerType: CreditHolderType.User,
        },
      }),
      logger
    );

    expect(result.ok).toBe(true);
    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ confidenceOverrides: [0.1] }));
    expect(mockCreateExecution.mock.calls[0][0]).not.toHaveProperty('adminRoleWithheld');
  });

  it('skips the admin lookup for a run without confidenceOverrides', async () => {
    await startAgentExecution(input({ userId: 'no-overrides' }), logger);

    expect(mockUserFindById).not.toHaveBeenCalled();
    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ confidenceOverrides: undefined }));
  });

  it('rejects a missing session', async () => {
    const cmd = input({ userId: 'no-session' });
    mockSessionFindById.mockResolvedValue(null);

    const result = await startAgentExecution(cmd, logger);

    expect(result).toMatchObject({ ok: false, reason: 'session_not_found' });
    expect(mockCreateExecution).not.toHaveBeenCalled();
  });

  it('rejects an organization the caller does not belong to', async () => {
    mockOrgFindById.mockResolvedValue({ userId: 'owner', adminUserIds: ['mgr'], users: [{ userId: 'other' }] });

    const result = await startAgentExecution(input({ userId: 'outsider', organizationId: 'org1' }), logger);

    expect(result).toMatchObject({ ok: false, reason: 'organization_not_found' });
    expect(mockCreateExecution).not.toHaveBeenCalled();
  });

  it('accepts an organization the caller is a plain member of', async () => {
    mockOrgFindById.mockResolvedValue({ userId: 'owner', users: [{ userId: 'member' }] });

    const result = await startAgentExecution(input({ userId: 'member', organizationId: 'org1' }), logger);

    expect(result).toMatchObject({ ok: true });
    expect(dispatchedPayload()).toMatchObject({ organizationId: 'org1' });
  });

  describe('billing under an org-billed API key', () => {
    const KEY_ORG = 'key-org';
    const orgKey = {
      keyId: 'k-org',
      scopes: [ApiKeyScope.AI_CHAT],
      ownerUntrusted: false,
      billingOwnerType: CreditHolderType.Organization,
      organizationId: KEY_ORG,
    } satisfies NonNullable<StartAgentExecutionInput['apiKeyInfo']>;

    beforeEach(() => {
      mockOrgFindById.mockResolvedValue({ id: KEY_ORG, userId: 'owner', users: [{ userId: 'holder' }] });
    });

    it("bills the key's org when the start names none", async () => {
      const result = await startAgentExecution(input({ userId: 'holder', apiKeyInfo: orgKey }), logger);

      expect(result).toMatchObject({ ok: true });
      expect(mockCreateExecution.mock.calls[0][0].organizationId).toBe(KEY_ORG);
      expect(dispatchedPayload()).toMatchObject({ organizationId: KEY_ORG });
    });

    it('refuses tools the billing org disallows with org_tool_not_allowed and creates nothing', async () => {
      mockOrgFindById.mockResolvedValue({
        id: KEY_ORG,
        userId: 'owner',
        users: [{ userId: 'holder' }],
        modelPolicy: { allowedTools: [] },
      });
      const result = await startAgentExecution(
        input({ userId: 'holder', apiKeyInfo: orgKey, enabledTools: ['web_search'] }),
        logger
      );

      expect(result).toMatchObject({ ok: false, reason: 'org_tool_not_allowed' });
      expect(result.ok ? '' : result.message).toContain('web_search');
      expect(mockCreateExecution).not.toHaveBeenCalled();
    });

    it('starts with tools the billing org allows', async () => {
      mockOrgFindById.mockResolvedValue({
        id: KEY_ORG,
        userId: 'owner',
        users: [{ userId: 'holder' }],
        modelPolicy: { allowedTools: ['web_search'] },
      });
      const result = await startAgentExecution(
        input({ userId: 'holder', apiKeyInfo: orgKey, enabledTools: ['web_search'] }),
        logger
      );

      expect(result).toMatchObject({ ok: true });
    });

    it("accepts the key's own org", async () => {
      const result = await startAgentExecution(
        input({ userId: 'holder', apiKeyInfo: orgKey, organizationId: KEY_ORG }),
        logger
      );

      expect(result).toMatchObject({ ok: true });
      expect(mockCreateExecution.mock.calls[0][0].organizationId).toBe(KEY_ORG);
      expect(dispatchedPayload()).toMatchObject({ organizationId: KEY_ORG });
    });

    it('refuses another org with billing_organization_mismatch and creates nothing', async () => {
      const result = await startAgentExecution(
        input({ userId: 'holder', apiKeyInfo: orgKey, organizationId: 'other-org' }),
        logger
      );

      expect(result).toMatchObject({ ok: false, reason: 'billing_organization_mismatch' });
      expect(mockCreateExecution).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('refuses an empty organization_id with billing_organization_mismatch', async () => {
      const result = await startAgentExecution(
        input({ userId: 'holder', apiKeyInfo: orgKey, organizationId: '' }),
        logger
      );

      expect(result).toMatchObject({ ok: false, reason: 'billing_organization_mismatch' });
      expect(mockCreateExecution).not.toHaveBeenCalled();
    });

    it('refuses with billing_key_stale when the holder has left the org', async () => {
      const result = await startAgentExecution(input({ userId: 'departed', apiKeyInfo: orgKey }), logger);

      expect(result).toMatchObject({ ok: false, reason: 'billing_key_stale' });
      expect(mockCreateExecution).not.toHaveBeenCalled();
    });

    it('refuses with billing_key_stale when the key org no longer exists', async () => {
      mockOrgFindById.mockResolvedValue(null);

      const result = await startAgentExecution(input({ userId: 'holder', apiKeyInfo: orgKey }), logger);

      expect(result).toMatchObject({ ok: false, reason: 'billing_key_stale' });
      expect(mockCreateExecution).not.toHaveBeenCalled();
    });

    it('admits an off-roster platform admin holder', async () => {
      mockUserFindById.mockImplementation(async (id: string) => ({ id, isAdmin: true }));

      const result = await startAgentExecution(input({ userId: 'admin-holder', apiKeyInfo: orgKey }), logger);

      expect(result).toMatchObject({ ok: true });
      expect(mockCreateExecution.mock.calls[0][0].organizationId).toBe(KEY_ORG);
      expect(dispatchedPayload()).toMatchObject({ organizationId: KEY_ORG });
    });

    it('leaves a user-billed key on the named-org membership rules', async () => {
      mockOrgFindById.mockResolvedValue({ userId: 'owner', users: [{ userId: 'member' }] });
      const userKey = {
        keyId: 'k-user',
        scopes: [ApiKeyScope.AI_CHAT],
        ownerUntrusted: false,
        billingOwnerType: CreditHolderType.User,
      } satisfies NonNullable<StartAgentExecutionInput['apiKeyInfo']>;

      const result = await startAgentExecution(
        input({ userId: 'member', apiKeyInfo: userKey, organizationId: 'org1' }),
        logger
      );

      expect(result).toMatchObject({ ok: true });
      expect(mockCreateExecution.mock.calls[0][0].organizationId).toBe('org1');
    });

    it('bills a session caller with no organization personally', async () => {
      const result = await startAgentExecution(input({ userId: 'session-caller', apiKeyInfo: undefined }), logger);

      expect(result).toMatchObject({ ok: true });
      expect(mockCreateExecution.mock.calls[0][0].organizationId).toBeUndefined();
      expect(mockOrgFindById).not.toHaveBeenCalled();
    });

    it('treats an empty organization_id from a session caller as personal', async () => {
      const result = await startAgentExecution(
        input({ userId: 'session-caller', apiKeyInfo: undefined, organizationId: '' }),
        logger
      );

      expect(result).toMatchObject({ ok: true });
      expect(mockCreateExecution.mock.calls[0][0].organizationId).toBeUndefined();
      expect(mockOrgFindById).not.toHaveBeenCalled();
    });
  });

  it('refuses to start past the concurrency cap without creating or dispatching anything', async () => {
    mockCountActive.mockResolvedValue(MAX_CONCURRENT_EXECUTIONS_PER_USER);

    const result = await startAgentExecution(input({ userId: 'at-cap' }), logger);

    expect(result).toMatchObject({ ok: false, reason: 'concurrent_limit' });
    expect(mockCreateExecution).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('records a cap refusal in chat history for an interactive run, which has a bubble to explain', async () => {
    mockCountActive.mockResolvedValue(MAX_CONCURRENT_EXECUTIONS_PER_USER);

    await startAgentExecution(input({ userId: 'at-cap-interactive', connectionId: 'real-ws-conn' }), logger);

    // The live UI showed a prompt bubble + toast; without this a reload shows an empty
    // notebook with no explanation.
    expect(mockQuestCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        status: 'done',
        replies: [expect.stringContaining('already running')],
      })
    );
  });

  it('does NOT touch chat history on a headless cap refusal - a rejected API call must not mutate it', async () => {
    // The REST caller gets the same text back in the 409 body, so there is no gap to
    // fill; writing one would leave a `done` Quest with a `System:` reply no model
    // produced, once per retry against a full cap.
    mockCountActive.mockResolvedValue(MAX_CONCURRENT_EXECUTIONS_PER_USER);

    await startAgentExecution(input({ userId: 'at-cap-headless' }), logger);

    expect(mockQuestCreate).not.toHaveBeenCalled();
  });

  it('sweeps stale executions and settles their stranded quests before counting', async () => {
    mockCleanupStaleActive.mockResolvedValue([{ id: 'stale1' }]);

    await startAgentExecution(input({ userId: 'has-stale' }), logger);

    expect(mockCleanupStaleActive).toHaveBeenCalledWith('has-stale', expect.any(Number));
    expect(mockSettleStrandedQuests).toHaveBeenCalledWith([{ id: 'stale1' }], logger, '[Start]');
  });

  it('skips the sweep for a repeat start by the same user inside the memo window', async () => {
    await startAgentExecution(input({ userId: 'repeat-caller' }), logger);
    await startAgentExecution(input({ userId: 'repeat-caller' }), logger);

    expect(mockCleanupStaleActive).toHaveBeenCalledTimes(1);
  });

  it('evicts memo entries past the TTL, so the map does not grow for the container lifetime', async () => {
    // The memo lives in module scope and now runs in the long-lived, higher-cardinality
    // frontend server as well as the WebSocket Lambda. An expired entry can no longer
    // suppress a sweep, so holding it buys nothing - and holding one per distinct caller
    // for the life of the container is the leak. Asserted on size because behaviour is
    // identical either way.
    vi.useFakeTimers();
    try {
      await startAgentExecution(input({ userId: 'memo-a' }), logger);
      await startAgentExecution(input({ userId: 'memo-b' }), logger);
      await startAgentExecution(input({ userId: 'memo-c' }), logger);
      expect(sweepMemoSize()).toBeGreaterThanOrEqual(3);

      // Past SWEEP_MEMO_TTL_MS (60s), so every entry above is prunable by the next write.
      vi.advanceTimersByTime(61_000);
      await startAgentExecution(input({ userId: 'memo-d' }), logger);

      // Only the newest survives. Without pruning this would be the running total of
      // every caller the container has ever served.
      expect(sweepMemoSize()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pre-approves the caller-named tools on a headless run, so the first gated tool does not kill it', async () => {
    await startAgentExecution(
      input({ userId: 'headless-approves', enabledTools: ['web_search', 'current_datetime'] }),
      logger
    );

    expect(mockCreateExecution).toHaveBeenCalledWith(
      expect.objectContaining({ approvedTools: ['web_search', 'current_datetime'] })
    );
  });

  it('forwards enabledToolsAreAmbient to the executor so the union survives the wire', async () => {
    // The whole refactor rests on this one field arriving. Drop it anywhere between the
    // composer and the Lambda and the executor reads the user's Smart Tools as a PINNED
    // selection, replacing the org's agent-mode toolbelt instead of unioning onto it - so
    // every agentless send would silently lose `web_search` / `recharts` / `mermaid_chart`.
    await startAgentExecution(
      input({
        userId: 'ambient-run',
        connectionId: 'real-ws-conn',
        enabledTools: ['deep_research'],
        enabledToolsAreAmbient: true,
      }),
      logger
    );

    expect(dispatchedPayload()).toMatchObject({
      enabledTools: ['deep_research'],
      enabledToolsAreAmbient: true,
    });
  });

  it('forwards per-send systemContext on the start payload only, never on the doc or the Quest', async () => {
    await startAgentExecution(
      input({ userId: 'system-context-run', systemContext: 'Extra instructions for this send.' }),
      logger
    );

    expect(dispatchedPayload()).toMatchObject({ systemContext: 'Extra instructions for this send.' });
    // Run-scoped: the executor bakes it into the checkpointed system message, so no
    // durable copy is kept on the execution doc or shown via the persisted prompt Quest.
    expect(mockCreateExecution.mock.calls[0][0]).not.toHaveProperty('systemContext');
    expect(mockQuestCreate.mock.calls[0][0]).not.toHaveProperty('systemContext');
    expect(mockQuestCreate.mock.calls[0][0].prompt).not.toContain('Extra instructions');
  });

  describe('productionCompositionId (a Studio Direct launch)', () => {
    const compositionId = '64b7f0c2a1b2c3d4e5f60718';

    it('marks the session before dispatch when Productions is open and the caller owns the composition', async () => {
      mockSend.mockImplementationOnce(async () => {
        // The executor's first run must already read the marker.
        expect(mockSessionUpdate).toHaveBeenCalledWith({ id: 's1', productionCompositionId: compositionId });
      });
      const result = await startAgentExecution(
        input({ userId: 'directed-run', productionCompositionId: compositionId }),
        logger
      );

      expect(result.ok).toBe(true);
      expect(mockIsStudioFeatureEnabled).toHaveBeenCalledWith('productions', { user: { id: 'directed-run' } });
      expect(mockFindOwnedComposition).toHaveBeenCalledWith(compositionId, 'directed-run');
      expect(mockSetDirectSession).toHaveBeenCalledWith(compositionId, 'directed-run', 's1');
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(dispatchedPayload()).not.toHaveProperty('productionCompositionId');
    });

    it('ignores the id, without refusing the run, when Productions is closed to the caller', async () => {
      mockIsStudioFeatureEnabled.mockResolvedValueOnce(false);
      const result = await startAgentExecution(
        input({ userId: 'directed-closed', productionCompositionId: compositionId }),
        logger
      );

      expect(result.ok).toBe(true);
      expect(mockFindOwnedComposition).not.toHaveBeenCalled();
      expect(mockSessionUpdate).not.toHaveBeenCalled();
    });

    it("ignores another user's composition", async () => {
      mockFindOwnedComposition.mockResolvedValueOnce(null);
      const result = await startAgentExecution(
        input({ userId: 'directed-foreign', productionCompositionId: compositionId }),
        logger
      );

      expect(result.ok).toBe(true);
      expect(mockSessionUpdate).not.toHaveBeenCalled();
      expect(mockSetDirectSession).not.toHaveBeenCalled();
    });

    it('never marks a session from an API-key run', async () => {
      await startAgentExecution(
        input({
          userId: 'directed-key',
          productionCompositionId: compositionId,
          apiKeyInfo: {
            keyId: 'k1',
            scopes: [ApiKeyScope.AI_CHAT],
            ownerUntrusted: false,
            billingOwnerType: CreditHolderType.User,
          },
        }),
        logger
      );

      expect(mockIsStudioFeatureEnabled).not.toHaveBeenCalled();
      expect(mockSessionUpdate).not.toHaveBeenCalled();
    });

    it('still dispatches when the mark fails', async () => {
      mockSessionUpdate.mockRejectedValueOnce(new Error('write failed'));
      const result = await startAgentExecution(
        input({ userId: 'directed-write-fails', productionCompositionId: compositionId }),
        logger
      );

      expect(result.ok).toBe(true);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  it('omits systemContext from the start payload when the caller sends none', async () => {
    await startAgentExecution(input({ userId: 'no-system-context-run' }), logger);

    expect(dispatchedPayload()).not.toHaveProperty('systemContext');
  });

  it('never lets the ambient marker widen approvedTools on a headless run', async () => {
    // A headless caller's explicit tool list IS its permission approval, so the public REST
    // contract has no ambient field at all. Belt: even if one were forged onto the input,
    // `approvedTools` stays keyed to the raw list and grants nothing extra.
    await startAgentExecution(
      input({
        userId: 'headless-ambient',
        enabledTools: ['web_search'],
        enabledToolsAreAmbient: true,
      }),
      logger
    );

    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ approvedTools: ['web_search'] }));
  });

  it('derives the scope denials from the key and persists them so every invocation re-applies them', async () => {
    await startAgentExecution(
      input({
        userId: 'scoped-key',
        apiKeyInfo: {
          keyId: 'k1',
          scopes: [ApiKeyScope.AI_CHAT],
          ownerUntrusted: false,
          billingOwnerType: CreditHolderType.User,
        },
      }),
      logger
    );
    await startAgentExecution(
      input({
        userId: 'writer',
        apiKeyInfo: {
          keyId: 'k2',
          scopes: [ApiKeyScope.DATALAKE_WRITE, ApiKeyScope.READ_FILES],
          ownerUntrusted: false,
          billingOwnerType: CreditHolderType.User,
        },
      }),
      logger
    );
    await startAgentExecution(input({ userId: 'session' }), logger);

    expect(mockCreateExecution.mock.calls[0][0].scopeDeniedTools).toEqual([
      ...DATA_LAKE_TOOL_NAMES,
      ...FILE_READ_TOOL_NAMES,
    ]);
    expect(mockCreateExecution.mock.calls[1][0]).not.toHaveProperty('scopeDeniedTools');
    expect(mockCreateExecution.mock.calls[2][0]).not.toHaveProperty('scopeDeniedTools');
    expect(mockCreateExecution.mock.calls[0][0].adminRoleWithheld).toBe(true);
    expect(mockCreateExecution.mock.calls[1][0].adminRoleWithheld).toBe(true);
    expect(mockCreateExecution.mock.calls[2][0]).not.toHaveProperty('adminRoleWithheld');
  });

  it('persists the authenticating key so the executor can attribute lake writes to it', async () => {
    await startAgentExecution(
      input({
        userId: 'keyed',
        apiKeyInfo: {
          keyId: 'key-1',
          scopes: [ApiKeyScope.DATALAKE_WRITE],
          ownerUntrusted: false,
          billingOwnerType: CreditHolderType.User,
        },
      }),
      logger
    );
    await startAgentExecution(input({ userId: 'session' }), logger);

    expect(mockCreateExecution.mock.calls[0][0].apiKeyId).toBe('key-1');
    expect(mockCreateExecution.mock.calls[1][0]).not.toHaveProperty('apiKeyId');
  });

  it('persists how the run was authenticated, so its tools and child runs see it', async () => {
    await startAgentExecution(
      input({
        userId: 'keyed',
        apiKeyInfo: {
          keyId: 'key-1',
          scopes: [ApiKeyScope.DATALAKE_WRITE],
          ownerUntrusted: false,
          billingOwnerType: CreditHolderType.User,
        },
      }),
      logger
    );
    await startAgentExecution(input({ userId: 'session', apiKeyInfo: undefined }), logger);

    expect(mockCreateExecution.mock.calls[0][0].authOrigin).toBe('apiKey');
    expect(mockCreateExecution.mock.calls[1][0].authOrigin).toBe('session');
  });

  it('ignores the dispatch payload on an interactive run, which can approve per-tool instead', async () => {
    await startAgentExecution(
      input({ userId: 'interactive-run', connectionId: 'real-ws-conn', enabledTools: ['web_search'] }),
      logger
    );

    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ approvedTools: [] }));
  });

  it('seeds an interactive run from the decisions the user asked this notebook to remember', async () => {
    // Without this, "Allow for Session" only survives the one execution and the same tool
    // re-prompts on the very next message.
    mockFindRememberedApprovals.mockResolvedValue({
      approvedTools: ['send_slack_message'],
      deniedTools: ['image_generation'],
    });

    await startAgentExecution(input({ userId: 'remembered-run', connectionId: 'real-ws-conn' }), logger);

    expect(mockFindRememberedApprovals).toHaveBeenCalledWith('remembered-run', 's1');
    expect(mockCreateExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        approvedTools: ['send_slack_message'],
        deniedTools: ['image_generation'],
      })
    );
  });

  it('still starts the run when the remembered-approvals lookup fails', async () => {
    mockFindRememberedApprovals.mockRejectedValue(new Error('mongo down'));

    const result = await startAgentExecution(input({ userId: 'approvals-unreadable' }), logger);

    expect(result).toMatchObject({ ok: true });
    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ deniedTools: [] }));
  });

  it('ignores a remembered session denial on a headless run, since there is no user present to ask', async () => {
    // A REST/API-key/scheduled run cannot answer a permission prompt, so a denial recorded
    // by an earlier interactive session must not carry over and fail the tool call here.
    mockFindRememberedApprovals.mockResolvedValue({
      approvedTools: [],
      deniedTools: ['image_generation'],
    });

    await startAgentExecution(input({ userId: 'headless-with-remembered-denial' }), logger);

    expect(mockCreateExecution).toHaveBeenCalledWith(expect.objectContaining({ deniedTools: [] }));
  });

  it("persists an MCP-key run's denied tools and isolation on a headless start", async () => {
    mockFindRememberedApprovals.mockResolvedValue({ approvedTools: [], deniedTools: ['image_generation'] });

    await startAgentExecution(
      input({ userId: 'mcp-key-run', deniedTools: ['web_search', 'web_fetch'], disableUserIntegrations: true }),
      logger
    );

    const doc = mockCreateExecution.mock.calls[0][0];
    expect(doc.deniedTools).toEqual(['web_search', 'web_fetch']);
    expect(doc.disableUserIntegrations).toBe(true);
  });

  it('keeps the input denials alongside the remembered ones on an interactive start', async () => {
    mockFindRememberedApprovals.mockResolvedValue({ approvedTools: [], deniedTools: ['image_generation'] });

    await startAgentExecution(
      input({ userId: 'mcp-key-interactive', connectionId: 'real-ws-conn', deniedTools: ['web_fetch'] }),
      logger
    );

    const doc = mockCreateExecution.mock.calls[0][0];
    expect(doc.deniedTools).toEqual(['web_fetch', 'image_generation']);
    expect(doc).not.toHaveProperty('disableUserIntegrations');
  });

  it('refuses before creating anything when the executor is not linked to this deployment', async () => {
    // The frontend server links the executor's NAME, not the function, so a
    // hard-coded `Resource.AgentExecutor` resolves in the WebSocket Lambda and throws
    // in the web one - a 502 in exactly one transport. Bail before any write so a
    // deployment gap cannot leave an orphan execution or a reply-less prompt bubble.
    mockResolveExecutorName.mockReturnValue(undefined);

    const result = await startAgentExecution(input({ userId: 'unlinked-deploy' }), logger);

    expect(result).toMatchObject({ ok: false, reason: 'dispatch_failed' });
    expect(mockCreateExecution).not.toHaveBeenCalled();
    expect(mockQuestCreate).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('not linked to this deployment'),
      expect.anything()
    );
  });

  it('dispatches to the resolved executor function name', async () => {
    mockResolveExecutorName.mockReturnValue('resolved-executor-name');

    await startAgentExecution(input({ userId: 'resolves-name' }), logger);

    const command = mockSend.mock.calls.at(-1)?.[0] as { input: { FunctionName: string } };
    expect(command.input.FunctionName).toBe('resolved-executor-name');
  });

  it('tears down the dispatch-time Quest when the Lambda invoke fails', async () => {
    mockSend.mockRejectedValue(new Error('throttled'));

    const result = await startAgentExecution(input({ userId: 'invoke-fails' }), logger);

    expect(result).toMatchObject({ ok: false, reason: 'dispatch_failed', executionId: 'exec1' });
    expect(result).not.toHaveProperty('dispatchUnconfirmed');
    expect(mockQuestDeleteOne).toHaveBeenCalledWith({ _id: 'quest1' });
  });

  it('still dispatches when the prompt Quest write fails, omitting questId', async () => {
    mockQuestCreate.mockRejectedValue(new Error('write concern'));

    const result = await startAgentExecution(input({ userId: 'quest-write-fails' }), logger);

    expect(result).toEqual({ ok: true, executionId: 'exec1', questId: undefined });
    expect(dispatchedPayload().questId).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to persist user prompt Quest'),
      expect.anything()
    );
  });
});

describe('container startup transport', () => {
  it('preserves the prompt and execution ID when a queued ACK is lost', async () => {
    vi.stubEnv('AGENT_EXECUTOR_SERVICE', 'http://agentexecutor:8080');
    vi.stubEnv('AGENT_EXECUTOR_INTERNAL_SECRET', 'test-secret');
    const accepted: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, request) => {
        accepted.push(JSON.parse(request.body));
        throw new TypeError('connection closed after enqueue');
      })
    );
    try {
      const result = await startAgentExecution(input({ userId: 'lost-ack' }), logger);
      expect(result).toMatchObject({
        ok: false,
        reason: 'dispatch_failed',
        executionId: 'exec1',
        dispatchUnconfirmed: true,
        message: expect.stringContaining('could not be confirmed'),
      });
      expect(result).toMatchObject({ message: expect.stringContaining('exec1') });
      expect(accepted).toHaveLength(1);
      expect(accepted[0].executionId).toBe('exec1');
      expect(mockQuestDeleteOne).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});

describe('startAgentExecution free-tier daily limit', () => {
  it('throws the refusal before the quota is admitted or anything is created', async () => {
    const refusal = new Error('Daily free-tier chat limit reached.');
    mockFeatureLimit.mockRejectedValueOnce(refusal);
    await expect(startAgentExecution(input({ userId: 'u-feature-limit' }), logger)).rejects.toBe(refusal);
    expect(mockFeatureLimit).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'u-feature-limit', feature: 'chat', billingOrganizationId: undefined })
    );
    expect(mockAdmitApiKeyCompletion).not.toHaveBeenCalled();
    expect(mockCreateExecution).not.toHaveBeenCalled();
    expect(mockQuestCreate).not.toHaveBeenCalled();
  });
});
