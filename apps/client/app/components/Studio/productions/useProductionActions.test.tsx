import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError, AxiosHeaders } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: mocks.post } }));
vi.mock('@client/app/hooks/data/videoGenerations', () => ({ useVideoModels: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/musicGenerations', () => ({ useMusicModels: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/studioImageJobs', () => ({ useImageModels: () => ({ data: [] }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { MAX_ACTION_CALLS, useProductionActions } = await import('./useProductionActions');

const ID = 'c'.repeat(24);
const MUSIC = { kind: 'change_music' } as const;

const httpError = (status: number) =>
  new AxiosError('failed', String(status), undefined, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: { error: 'nope' },
  });

const renderActions = () => {
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(() => useProductionActions(ID, undefined), { wrapper });
};

const runIds = () => mocks.post.mock.calls.map(([, body]) => (body as { runId: string }).runId);

describe('useProductionActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  const runToEnd = async (run: () => Promise<void>) => {
    await act(async () => {
      const done = run();
      await vi.runAllTimersAsync();
      await done;
    });
  };

  it('keeps the run id of an action that ran out of calls, so the next click resumes it', async () => {
    mocks.post.mockResolvedValue({ data: { status: 'pending' } });
    const { result } = renderActions();
    await runToEnd(() => result.current.run(MUSIC));
    expect(mocks.post).toHaveBeenCalledTimes(MAX_ACTION_CALLS);
    expect(result.current.running).toBeNull();

    mocks.post.mockResolvedValue({ data: { status: 'done' } });
    await runToEnd(() => result.current.run(MUSIC));
    expect(new Set(runIds()).size).toBe(1);

    await runToEnd(() => result.current.run(MUSIC));
    expect(runIds().at(-1)).not.toBe(runIds()[0]);
  });

  it('keeps the lock and the run id through a transport error, and calls again', async () => {
    mocks.post
      .mockRejectedValueOnce(httpError(502))
      .mockRejectedValueOnce(new AxiosError('Network Error'))
      .mockResolvedValueOnce({ data: { status: 'done' } });
    const { result } = renderActions();
    let done!: Promise<void>;
    act(() => {
      done = result.current.run(MUSIC);
    });
    expect(result.current.running).toEqual(MUSIC);
    await act(async () => {
      await vi.runAllTimersAsync();
      await done;
    });
    expect(mocks.post).toHaveBeenCalledTimes(3);
    expect(new Set(runIds()).size).toBe(1);
    expect(result.current.running).toBeNull();
  });

  it('stops and forgets the run on a refusal', async () => {
    mocks.post.mockRejectedValueOnce(httpError(422));
    const { result } = renderActions();
    await runToEnd(() => result.current.run(MUSIC));
    expect(mocks.post).toHaveBeenCalledTimes(1);

    mocks.post.mockResolvedValue({ data: { status: 'done' } });
    await runToEnd(() => result.current.run(MUSIC));
    expect(runIds()[1]).not.toBe(runIds()[0]);
  });

  it('gives each item its own run', async () => {
    mocks.post.mockResolvedValue({ data: { status: 'pending' } });
    const { result } = renderActions();
    await runToEnd(() => result.current.run({ kind: 'animate_shot', shotId: 'shot-1' }));
    await runToEnd(() => result.current.run({ kind: 'animate_shot', shotId: 'shot-2' }));
    expect(new Set(runIds()).size).toBe(2);
  });
});
