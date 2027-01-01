import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';

const { sendComposerTurn } = vi.hoisted(() => ({ sendComposerTurn: vi.fn() }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn(), get: vi.fn() } }));
vi.mock('@client/app/utils/composerTurns', async importActual => ({
  ...(await importActual<typeof import('@client/app/utils/composerTurns')>()),
  sendComposerTurn,
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('i18next', () => ({ default: { t: (key: string) => key } }));
vi.mock('@client/app/utils/llm', () => ({
  createOptimisticQuest: (_qc: unknown, _sid: unknown, _prompt: unknown, cb: () => unknown) => cb(),
  updateOptimisticQuest: (_qc: unknown, _q: unknown, _s: unknown, _d: unknown, cb: () => unknown) => cb(),
  createOptimisticSessionId: () => 'tmp-session-1',
}));

import { useDailyAllowance } from '@client/app/stores/useDailyAllowance';
import { handleLLMCommand } from './LLMCommand';

type HandlerArgs = Parameters<typeof handleLLMCommand>[0];

const send = () =>
  handleLLMCommand({
    params: 'hello world',
    currentSession: { id: 'session-1' },
    model: 'frontier',
    workBenchFiles: [],
    promptFileIds: [],
    queryClient: { invalidateQueries: vi.fn() },
    tools: [],
    userId: 'user-1',
    modelConfigurations: [],
    sendJsonMessage: vi.fn(),
    skipRapidReply: true,
  } as unknown as HandlerArgs);

const turn = { session: { id: 'session-1' }, quest: { id: 'q-1' }, streamingStarted: true };
const dailyAllowance = { remainingCredits: 64, resetAt: 1_795_564_800_000 };

describe('handleLLMCommand - daily allowance', () => {
  beforeEach(() => {
    sendComposerTurn.mockReset();
    useDailyAllowance.getState().clear();
  });

  it('records the allowance for the user and the model the turn billed', async () => {
    sendComposerTurn.mockResolvedValue({ ...turn, dailyAllowance });
    await send();
    expect(useDailyAllowance.getState().current).toEqual({ ...dailyAllowance, userId: 'user-1', modelId: 'frontier' });

    sendComposerTurn.mockResolvedValue({
      ...turn,
      dailyAllowance,
      modelSwitch: { from: 'frontier', to: 'cheap', reason: 'daily_limit' },
    });
    await send();
    expect(useDailyAllowance.getState().current?.modelId).toBe('cheap');
  });

  it('forgets it when a turn reports no daily cap', async () => {
    useDailyAllowance.getState().record({ ...dailyAllowance, userId: 'user-1', modelId: 'frontier' });
    sendComposerTurn.mockResolvedValue(turn);
    await send();
    expect(useDailyAllowance.getState().current).toBeNull();
  });

  it('forgets it when the daily limit refuses the turn', async () => {
    useDailyAllowance.getState().record({ ...dailyAllowance, userId: 'user-1', modelId: 'frontier' });
    const config = { headers: new AxiosHeaders() };
    sendComposerTurn.mockRejectedValue(
      new AxiosError('Request failed', 'ERR_BAD_REQUEST', config, null, {
        status: 429,
        statusText: '',
        headers: {},
        config,
        data: { errorCode: 'daily_free_limit_reached' },
      })
    );
    await expect(send()).rejects.toBeInstanceOf(AxiosError);
    expect(useDailyAllowance.getState().current).toBeNull();
  });
});
