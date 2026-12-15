import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { post, get, del } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), del: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post, get, delete: del } }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: { getState: () => ({ accessToken: 'jwt-1' }) },
}));

import { AxiosError } from 'axios';
import type { LLMApiRequestBody } from '@bike4mind/common';
import {
  COMPOSER_VIA_TURNS_STORAGE_KEY,
  buildComposerTurnBody,
  isComposerViaTurnsEnabled,
  sendComposerTurn,
} from './composerTurns';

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

describe('isComposerViaTurnsEnabled', () => {
  afterEach(() => localStorage.clear());

  it('is off unless the switch is set to true', () => {
    expect(isComposerViaTurnsEnabled()).toBe(false);
    localStorage.setItem(COMPOSER_VIA_TURNS_STORAGE_KEY, 'true');
    expect(isComposerViaTurnsEnabled()).toBe(true);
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
    get.mockImplementation(async (url: string) =>
      url.includes('serverConfig') ? { data: { sseTurnsUrl: '' } } : { data: { id: 'q-9' } }
    );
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
    expect(result).toEqual({ session: { id: 's-new' }, quest: { id: 'q-9' } });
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
});
