import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

const { post, get, toastError, sendComposerTurn } = vi.hoisted(() => ({
  post: vi.fn(),
  get: vi.fn(),
  toastError: vi.fn(),
  sendComposerTurn: vi.fn(),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post, get } }));
vi.mock('@client/app/utils/composerTurns', async importActual => ({
  ...(await importActual<typeof import('@client/app/utils/composerTurns')>()),
  sendComposerTurn,
}));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }));
vi.mock('@client/app/utils/llm', () => ({
  createOptimisticQuest: (_qc: unknown, _sid: unknown, _prompt: unknown, cb: () => unknown) => cb(),
  updateOptimisticQuest: (_qc: unknown, _q: unknown, _s: unknown, _d: unknown, cb: () => unknown) => cb(),
  createOptimisticSessionId: () => 'tmp-session-1',
}));

import { handleLLMCommand, isModelAccessRefusal } from './LLMCommand';

type HandlerArgs = Parameters<typeof handleLLMCommand>[0];

const refusal = (status: number, error: string) => {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
    status,
    statusText: '',
    headers: {},
    config,
    data: { error },
  });
};

const send = (invalidateQueries: ReturnType<typeof vi.fn>) =>
  handleLLMCommand({
    params: 'hello world',
    currentSession: { id: 'session-1' },
    model: 'model-turned-off',
    workBenchFiles: [],
    promptFileIds: [],
    queryClient: { invalidateQueries },
    tools: [],
    userId: 'user-1',
    modelConfigurations: [],
    sendJsonMessage: vi.fn(),
    skipRapidReply: true,
  } as unknown as HandlerArgs);

describe('handleLLMCommand - a model turned off after the picker loaded', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    toastError.mockReset();
  });

  it('refetches model access on the admission refusal, so the picker drops the model', async () => {
    sendComposerTurn.mockRejectedValue(
      refusal(403, 'Model "model-turned-off" is not accessible and no fallback available')
    );
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);

    await expect(send(invalidateQueries)).rejects.toBeInstanceOf(AxiosError);

    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['llm-model-configurations'] });
    expect(toastError).toHaveBeenCalledWith('session.errors.modelUnavailable');
  });

  it('leaves access alone for any other 403', async () => {
    sendComposerTurn.mockRejectedValue(refusal(403, 'Session belongs to another user'));
    const invalidateQueries = vi.fn();

    await expect(send(invalidateQueries)).rejects.toBeInstanceOf(AxiosError);

    expect(invalidateQueries).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith('session.errors.noPermission');
  });
});

describe('handleLLMCommand - request body', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    toastError.mockReset();
  });

  it('never forwards the retired QuestMaster flags, even from a caller that still passes them', async () => {
    sendComposerTurn.mockRejectedValue(refusal(403, 'Session belongs to another user'));

    await expect(
      handleLLMCommand({
        params: 'hello world',
        currentSession: { id: 'session-1' },
        model: 'model-1',
        workBenchFiles: [],
        promptFileIds: [],
        queryClient: { invalidateQueries: vi.fn() },
        tools: [],
        userId: 'user-1',
        modelConfigurations: [],
        sendJsonMessage: vi.fn(),
        skipRapidReply: true,
        enableQuestMaster: true,
        questMaster: { questMasterPlanId: 'plan-1', questId: 'q-1', subQuestId: 'sq-1' },
      } as unknown as HandlerArgs)
    ).rejects.toBeInstanceOf(AxiosError);

    expect(sendComposerTurn).toHaveBeenCalledTimes(1);
    const [body] = sendComposerTurn.mock.calls[0];
    expect(body.message).toContain('hello world');
    expect(Object.keys(body)).not.toContain('enableQuestMaster');
    expect(Object.keys(body)).not.toContain('questMaster');
  });
});

describe('isModelAccessRefusal', () => {
  it('recognizes only the admission refusal', () => {
    expect(isModelAccessRefusal({ error: 'Model "a/b:0" is not accessible and no fallback available' })).toBe(true);
    expect(isModelAccessRefusal({ error: 'Model "x" requires a paid plan.' })).toBe(false);
    expect(isModelAccessRefusal({ message: 'Model "x" is not accessible' })).toBe(false);
    expect(isModelAccessRefusal(undefined)).toBe(false);
  });
});

describe('handleLLMCommand - composer sending through the turns endpoint', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    post.mockReset();
    get.mockReset();
    toastError.mockReset();
    fetchMock.mockReset();
    get.mockResolvedValue({ data: { sseTurnsUrl: '' } });
    vi.stubGlobal('fetch', fetchMock);
    sendComposerTurn.mockImplementation(
      async (...args: Parameters<typeof import('@client/app/utils/composerTurns').sendComposerTurn>) =>
        (
          await vi.importActual<typeof import('@client/app/utils/composerTurns')>('@client/app/utils/composerTurns')
        ).sendComposerTurn(...args)
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('maps the turns model refusal to the same toast and model access refetch', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Model "model-turned-off" is not accessible and no fallback available' }), {
        status: 403,
      })
    );
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);

    await expect(send(invalidateQueries)).rejects.toBeInstanceOf(AxiosError);

    expect(post).not.toHaveBeenCalled();
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['llm-model-configurations'] });
    expect(toastError).toHaveBeenCalledWith('session.errors.modelUnavailable');
  });

  it('maps a turns 429 to the too-many-requests toast', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'slow down' }), { status: 429 }));

    await expect(send(vi.fn())).rejects.toBeInstanceOf(AxiosError);

    expect(toastError).toHaveBeenCalledWith('session.errors.tooManyRequests');
  });
});
