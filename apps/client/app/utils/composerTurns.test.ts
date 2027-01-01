import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { post, get, del } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), del: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post, get, delete: del } }));
const { token } = vi.hoisted(() => ({ token: { value: 'jwt-1' } }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: { getState: () => ({ accessToken: token.value }) },
}));

import { AxiosError } from 'axios';
import { useStreamingState } from '@client/app/hooks/useStreamingState';
import type { LLMApiRequestBody } from '@bike4mind/common';
import { buildComposerTurnBody, sendComposerTurn } from './composerTurns';

const payload = {
  questId: 'q-1',
  sessionId: 's-1',
  agentIds: ['a-1'],
  historyCount: 14,
  clientSubmittedAt: 123,
  fabFileIds: ['f-1'],
  message: 'hello',
  messageFileIds: ['m-1'],
  enableMementos: true,
  params: { model: 'gpt-x', max_tokens: 2048, temperature: 0.2 },
  tools: [],
  projectId: 'p-1',
  organizationId: null,
  timezone: 'UTC',
} as unknown as LLMApiRequestBody;

const sse = (...frames: string[]) =>
  new Response(
    new ReadableStream({
      start: c => {
        frames.forEach(f => c.enqueue(new TextEncoder().encode(f)));
        c.close();
      },
    }),
    {
      status: 200,
    }
  );

describe('buildComposerTurnBody', () => {
  it('asks for a free try only when told to', () => {
    expect(buildComposerTurnBody(payload, 's-1').composer).not.toHaveProperty('modelTrial');
    expect(buildComposerTurnBody(payload, 's-1', { modelTrial: true }).composer).toMatchObject({ modelTrial: true });
  });

  it('moves the public fields to the top level and the rest under composer', () => {
    const body = buildComposerTurnBody(payload, 's-1');
    expect(body).toMatchObject({
      session_id: 's-1',
      message: 'hello',
      model: 'gpt-x',
      organization_id: null,
      client_submitted_at: 123,
    });
    expect(body.composer).toMatchObject({
      questId: 'q-1',
      historyCount: 14,
      fabFileIds: ['f-1'],
      messageFileIds: ['m-1'],
      projectId: 'p-1',
      timezone: 'UTC',
      params: { max_tokens: 2048, temperature: 0.2 },
    });
    expect(body.composer).not.toHaveProperty('agentIds');
    expect(body.composer.params).not.toHaveProperty('model');
  });
});

describe('sendComposerTurn', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    post.mockReset();
    get.mockReset();
    del.mockReset();
    del.mockResolvedValue({});
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    token.value = 'jwt-1';
    get.mockResolvedValue({ data: { id: 'q-9' } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('creates the session first on a new chat, then reads the stream only to the turn event', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(
      sse(
        'data: {"type":"meta","requestId":"r"}\n\n',
        'data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n'
      )
    );

    const result = await sendComposerTurn({ ...payload, sessionId: undefined }, null, 1000);

    expect(post).toHaveBeenCalledWith(
      '/api/sessions/create',
      expect.objectContaining({ agentIds: ['a-1'], projectId: 'p-1' }),
      expect.anything()
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/turns');
    expect(init.headers.Authorization).toBe('Bearer jwt-1');
    expect(JSON.parse(init.body).session_id).toBe('s-new');
    expect(result).toEqual({
      session: { id: 's-new' },
      quest: { id: 'q-9' },
      streamingStarted: true,
    });
  });

  it('opts in to a model switch and returns the one the server reports', async () => {
    fetchMock.mockResolvedValue(
      sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-1","model_switch":{"from":"gpt-x","to":"cheap"}}\n\n')
    );

    const result = await sendComposerTurn(payload, { id: 's-1' } as never, 1000);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body).composer.allowModelSwitch).toBe(true);
    expect(result.modelSwitch).toEqual({ from: 'gpt-x', to: 'cheap' });
  });

  it('returns the free-tier daily allowance from the response headers, with the reset in ms', async () => {
    const response = sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-1"}\n\n');
    response.headers.set('X-Daily-Credits-Remaining', '64');
    response.headers.set('X-Daily-Credits-Reset', '1795564800');
    fetchMock.mockResolvedValue(response);

    const result = await sendComposerTurn(payload, { id: 's-1' } as never, 1000);

    expect(result.dailyAllowance).toEqual({ remainingCredits: 64, resetAt: 1_795_564_800_000 });
  });

  it('falls back to a running quest stub when the quest read fails', async () => {
    get.mockRejectedValue(new Error('read failed'));
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-1"}\n\n'));

    const result = await sendComposerTurn(payload, { id: 's-1' } as never, 1000);

    expect(result.quest).toMatchObject({ id: 'q-9', sessionId: 's-1', status: 'running' });
    expect(result.streamingStarted).toBe(true);
  });

  it('returns the quest it reads, so a turn that already ended carries its finished state', async () => {
    get.mockResolvedValue({ data: { id: 'q-9', status: 'done', replies: ['ok'] } });
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-1"}\n\n'));

    const result = await sendComposerTurn(payload, { id: 's-1' } as never, 1000);

    expect(result.quest).toMatchObject({ id: 'q-9', status: 'done', replies: ['ok'] });
  });

  it('marks the session streaming before the turn is posted', async () => {
    useStreamingState.getState().resetStreaming('s-new');
    post.mockResolvedValue({ data: { id: 's-new' } });
    let streamingAtPost: boolean | undefined;
    fetchMock.mockImplementation(async () => {
      streamingAtPost = useStreamingState.getState().isStreamingSession('s-new');
      return sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n');
    });

    await sendComposerTurn({ ...payload, sessionId: undefined }, null, 1000);

    expect(streamingAtPost).toBe(true);
  });

  it('creates a new chat holding the workbench files, so they stay in it after the first turn', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n'));

    await sendComposerTurn({ ...payload, sessionId: undefined, fabFileIds: ['f-1', 'f-2', 'f-1'] }, null, 1000);

    expect(post.mock.calls[0][1].knowledgeIds).toEqual(['f-1', 'f-2']);
  });

  it('sends no knowledgeIds on a new chat without workbench files', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n'));

    await sendComposerTurn({ ...payload, sessionId: undefined, fabFileIds: [] }, null, 1000);

    expect(post.mock.calls[0][1]).not.toHaveProperty('knowledgeIds');
  });

  it('reuses an existing session without creating one', async () => {
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-1"}\n\n'));
    await sendComposerTurn(payload, { id: 's-1' } as never, 1000);
    expect(post).not.toHaveBeenCalled();
  });

  it('raises a pre-stream refusal as an AxiosError carrying its status and body', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ errorCode: 'DAILY_FREE_LIMIT_REACHED' }), { status: 429 })
    );
    const error = await sendComposerTurn(payload, { id: 's-1' } as never, 1000).catch(e => e);
    expect(error).toBeInstanceOf(AxiosError);
    expect(error.response.status).toBe(429);
    expect(error.response.data.errorCode).toBe('DAILY_FREE_LIMIT_REACHED');
  });

  it('does not stamp the organization on the created session', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n'));

    await sendComposerTurn({ ...payload, organizationId: 'org-1' }, null, 1000);

    expect(post.mock.calls[0][1]).not.toHaveProperty('organizationId');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).organization_id).toBe('org-1');
  });

  it('deletes the session it created when the turn is refused', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'no' }), { status: 429 }));

    await expect(sendComposerTurn(payload, null, 1000)).rejects.toBeInstanceOf(AxiosError);

    expect(del).toHaveBeenCalledWith('/api/sessions/s-new');
  });

  it('keeps a created session when the failure has no status, since the turn may have started', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(sendComposerTurn(payload, null, 1000)).rejects.toBeInstanceOf(AxiosError);

    expect(del).not.toHaveBeenCalled();
  });

  it('never deletes an existing session on a refusal', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 403 }));

    await expect(sendComposerTurn(payload, { id: 's-1' } as never, 1000)).rejects.toBeInstanceOf(AxiosError);

    expect(del).not.toHaveBeenCalled();
  });

  it('keeps a created session when the refusal is a 5xx, since a quest may already exist', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(new Response('{}', { status: 500 }));

    await expect(sendComposerTurn(payload, null, 1000)).rejects.toBeInstanceOf(AxiosError);

    expect(del).not.toHaveBeenCalled();
  });

  it('retries once with the refreshed token after a 401', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-1"}\n\n'));
    get.mockImplementation(async (url: string) => {
      if (url === '/api/v1/client-config') token.value = 'jwt-2';
      return { data: { id: 'q-9' } };
    });

    await sendComposerTurn(payload, { id: 's-1' } as never, 1000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer jwt-1');
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer jwt-2');
  });

  it('ties the 401 refresh call to the turn deadline', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return new Response('{}', { status: 401 });
      });
      const probe = new Promise<{ signal?: AbortSignal }>(resolve => {
        get.mockImplementation((_url: string, config: { signal?: AbortSignal }) => {
          resolve(config);
          return new Promise((_ok, fail) => config.signal?.addEventListener('abort', () => fail(new Error('aborted'))));
        });
      });

      const result = sendComposerTurn(payload, { id: 's-1' } as never, 1000).catch(e => e);
      const config = await probe;
      expect(config.signal).toBeInstanceOf(AbortSignal);
      await vi.advanceTimersByTimeAsync(1000);
      const error = await result;

      expect(error.code).toBe(AxiosError.ECONNABORTED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a second 401 without retrying again', async () => {
    fetchMock.mockImplementation(async () => new Response('{}', { status: 401 }));

    const error = await sendComposerTurn(payload, { id: 's-1' } as never, 1000).catch(e => e);

    expect(error.response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('spends one budget across session creation, the turn and the quest read', async () => {
    post.mockResolvedValue({ data: { id: 's-new' } });
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n'));

    await sendComposerTurn(payload, null, 1000);

    expect(post.mock.calls[0][2].timeout).toBeLessThanOrEqual(1000);
    expect(get.mock.calls[0][1].timeout).toBeLessThanOrEqual(1000);
  });

  it('gives the quest read only what is left of the budget after session creation', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    post.mockImplementation(async () => {
      now += 400;
      return { data: { id: 's-new' } };
    });
    fetchMock.mockResolvedValue(sse('data: {"type":"turn","quest_id":"q-9","session_id":"s-new"}\n\n'));

    await sendComposerTurn(payload, null, 1000);
    vi.mocked(Date.now).mockRestore();

    expect(get.mock.calls[0][1].timeout).toBeLessThanOrEqual(600);
  });
});
