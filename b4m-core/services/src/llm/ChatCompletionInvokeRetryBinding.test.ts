import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BadRequestError, NotFoundError } from '@bike4mind/utils';

// Only the two collaborators that reach out of process need mocking; the error classes and
// helpers from @bike4mind/utils stay real so the code under test behaves normally.
// The free-tier gate reads settings these fixtures do not model; llm/modelAdmission.test.ts covers it.
vi.mock('./modelAdmission', async importOriginal => ({
  ...(await importOriginal<typeof import('./modelAdmission')>()),
  loadFreeTierAllowedModels: async () => undefined,
}));

vi.mock('../apiKeyService', () => ({
  getEffectiveLLMApiKeys: vi.fn().mockResolvedValue({}),
}));
vi.mock('@bike4mind/llm-adapters', () => ({
  getAvailableModels: vi.fn().mockResolvedValue([{ id: 'test-model', disabled: false }]),
}));
vi.mock('@bike4mind/llm-adapters/resolveDeprecatedModel', () => ({
  resolveSuccessorChain: (id: string) => id,
}));

import { ChatCompletionInvoke } from './ChatCompletionInvoke';

const SESSION = 'session-owned';

const makeHarness = (questDoc: Record<string, unknown> | null) => {
  const questsUpdate = vi.fn().mockResolvedValue(undefined);
  const invokeLambda = vi.fn().mockResolvedValue(undefined);

  const db = {
    sessions: {
      findById: vi.fn().mockResolvedValue({ id: SESSION, userId: 'user-A', agentIds: [] }),
      update: vi.fn().mockResolvedValue(undefined),
    },
    quests: {
      findById: vi.fn().mockResolvedValue(questDoc),
      update: questsUpdate,
      create: vi.fn(),
    },
    organizations: { findById: vi.fn().mockResolvedValue(null) },
    projects: { findAccessibleReferencing: vi.fn().mockResolvedValue([]) },
    adminSettings: {
      getSettingsValue: vi.fn().mockResolvedValue('text-embedding-3-small'),
      findOne: vi.fn().mockResolvedValue({ settingValue: [] }),
    },
  };

  const options = {
    db,
    logger: { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    user: { id: 'user-A', isAdmin: false, tags: [] },
    invokeLambda,
  };

  const invoke = new ChatCompletionInvoke(options as unknown as ConstructorParameters<typeof ChatCompletionInvoke>[0]);
  return { invoke, questsUpdate, invokeLambda };
};

const body = {
  sessionId: SESSION,
  historyCount: 0,
  fabFileIds: [],
  message: 'retry this',
  questId: 'quest-1',
  params: { model: 'test-model' },
};

describe('ChatCompletionInvoke retry path session binding', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses to overwrite a quest that belongs to a different session', async () => {
    const { invoke, questsUpdate } = makeHarness({ id: 'quest-1', sessionId: 'someone-elses-session' });

    // Guard throws (not a silent no-op) before the retry overwrite; the foreign quest is untouched.
    // A generic NotFound keeps the refusal from leaking that the quest exists.
    await expect(
      invoke.invoke({ body: body as never, userId: 'user-A', authOrigin: 'session' })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(questsUpdate).not.toHaveBeenCalled();
  });

  it('surfaces a NotFound when the retried quest no longer exists (same error, no enumeration)', async () => {
    const { invoke, questsUpdate } = makeHarness(null);

    await expect(
      invoke.invoke({ body: body as never, userId: 'user-A', authOrigin: 'session' })
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(questsUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '  \n\t '],
  ])('rejects an edited prompt that is %s before touching the quest', async (_label, message) => {
    const { invoke, questsUpdate, invokeLambda } = makeHarness({
      id: 'quest-1',
      sessionId: SESSION,
      prompt: 'original',
    });

    await expect(
      invoke.invoke({ body: { ...body, message } as never, userId: 'user-A', authOrigin: 'session' })
    ).rejects.toBeInstanceOf(BadRequestError);
    expect(questsUpdate).not.toHaveBeenCalled();
    expect(invokeLambda).not.toHaveBeenCalled();
  });

  it('proceeds with a legitimate same-session retry', async () => {
    const { invoke, questsUpdate } = makeHarness({ id: 'quest-1', sessionId: SESSION });

    const result = await invoke.invoke({ body: body as never, userId: 'user-A', authOrigin: 'session' });

    expect(result).toBeDefined();
    // guard let it through: the retry overwrite ran (status flipped to running)
    expect(questsUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'running' }), expect.anything());
  });

  it('clears a stale errorCode from a prior failed attempt on retry', async () => {
    const { invoke, questsUpdate } = makeHarness({
      id: 'quest-1',
      sessionId: SESSION,
      type: 'error',
      prompt: body.message,
      errorCode: 'insufficient_credits',
      attachmentsSentBy: 'user-A',
      turnTiming: {
        queueMs: 120,
        semaphoreWaitMs: 0,
        retries: [],
        fallbackHops: 0,
        totalMs: 99_000,
      },
    });

    const quest = await invoke.invoke({ body: body as never, userId: 'user-A', authOrigin: 'session' });

    // Without this, a retry that succeeds (or fails for an unrelated, uncoded reason) would
    // still report the credit-exhaustion code from the attempt being retried.
    //
    // Both halves are asserted because they clear different copies and neither implies the other:
    // the in-memory assignment is what the returned quest carries, and the `unset` option is what
    // reaches the database - a plain object's `errorCode: undefined` lands in the `$set` as an
    // absence and leaves the stored value intact. This mock cannot see that second half actually
    // work; apps/client/server/chatCompletion/questRetryErrorCodeClear.e2e.test.ts re-reads a real
    // document to prove it.
    expect(quest?.errorCode).toBeUndefined();
    // Same reset for the previous attempt's timing: the new attempt measures its own turn from
    // the retry's timestamp, so a carried-over record would report the wrong total.
    expect(quest?.turnTiming).toBeUndefined();
    expect(questsUpdate).toHaveBeenCalledWith(expect.objectContaining({ id: 'quest-1', status: 'running' }), {
      unset: ['errorCode', 'turnTiming', 'turnStop', 'turnDiagnostics', 'retryRequestedAt', 'questMasterPlanId'],
    });
    // Pins the full reset: a key dropped from this partial is a retry field that silently stops
    // reaching the database.
    expect(Object.keys(questsUpdate.mock.calls[0][0]).sort()).toEqual(
      [
        'agentIds',
        'attachmentsSentBy',
        'fabFileIds',
        'fallbackInfo',
        'id',
        'images',
        'prompt',
        'promptMeta',
        'questMasterReply',
        'replies',
        'reply',
        'status',
        'timestamp',
        'type',
      ].sort()
    );
  });

  it('clears a stale fallbackInfo from a prior attempt on retry', async () => {
    const { invoke, questsUpdate } = makeHarness({
      id: 'quest-1',
      sessionId: SESSION,
      fallbackInfo: {
        primaryModel: 'test-model',
        primaryModelName: 'Test Model',
        fallbackModel: 'other-model',
        fallbackModelName: 'Other Model',
        timestamp: Date.now(),
      },
    });

    await invoke.invoke({ body: body as never, userId: 'user-A', authOrigin: 'session' });

    // Without this, a retry that answers with the same model it originally requested would
    // still show the prior attempt's "answered by <fallback>" note.
    expect(questsUpdate).toHaveBeenCalledWith(expect.objectContaining({ fallbackInfo: null }), expect.anything());
  });
});
