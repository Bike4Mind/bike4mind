import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { B4mApiError } from '@bike4mind/sdk';

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPut = vi.fn();
const mockDelete = vi.fn();
// The SDK calls go through ApiClient.fetch.
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();
vi.mock('../auth/ApiClient', () => ({
  ApiClient: class {
    get = mockGet;
    post = mockPost;
    put = mockPut;
    delete = mockDelete;
    fetch = mockFetch;
  },
  // Mirrors the real class identity mapApiError keys on: the mocked module and the
  // code under test must share the same class, or `instanceof` would never match.
  NotAuthenticatedError: class NotAuthenticatedError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'NotAuthenticatedError';
    }
  },
}));

import { B4mApiClient, mapApiError, mapBobApiError } from './b4mApiClient';
import { NotAuthenticatedError } from '../auth/ApiClient';

const axiosError = (status: number, opts: { headers?: Record<string, string>; data?: unknown; code?: string } = {}) =>
  new AxiosError('request failed', opts.code, {} as InternalAxiosRequestConfig, {}, {
    status,
    statusText: '',
    data: opts.data ?? {},
    headers: opts.headers ?? {},
    config: {} as InternalAxiosRequestConfig,
  } as AxiosResponse);

const jsonResponse = (body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });

/** The last request the SDK sent through ApiClient.fetch. */
function sent() {
  const [url, init] = mockFetch.mock.calls[mockFetch.mock.calls.length - 1] ?? [];
  return {
    url: String(url),
    method: init?.method,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
    redirect: init?.redirect,
  };
}

describe('B4mApiClient', () => {
  let client: B4mApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_key');
  });

  it('lists notebooks with search + pagination and normalizes the envelope', async () => {
    mockGet.mockResolvedValue({ data: [{ id: 'n1' }], hasMore: true });

    const result = await client.listNotebooks({ search: 'foo', limit: 10 });

    expect(mockGet).toHaveBeenCalledWith('/api/sessions', {
      params: { search: 'foo', pagination: { page: 1, limit: 10 } },
    });
    expect(result).toEqual({ data: [{ id: 'n1' }], hasMore: true });
  });

  it('threads an explicit page through session pagination so hasMore is reachable', async () => {
    mockGet.mockResolvedValue({ data: [{ id: 'n3' }], hasMore: false });

    await client.listNotebooks({ limit: 10, page: 2 });

    expect(mockGet).toHaveBeenCalledWith('/api/sessions', {
      params: { pagination: { page: 2, limit: 10 } },
    });
  });

  it('normalizes a bare-array session response to { data, hasMore:false }', async () => {
    mockGet.mockResolvedValue([{ id: 'n1' }, { id: 'n2' }]);

    const result = await client.listNotebooks({ limit: 25 });

    expect(result).toEqual({ data: [{ id: 'n1' }, { id: 'n2' }], hasMore: false });
  });

  it('gets a notebook by id (url-encoded)', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'n 1' }));
    await expect(client.getNotebook('n 1')).resolves.toEqual({ id: 'n 1' });
    expect(sent()).toMatchObject({ url: 'http://localhost:3000/api/sessions/n%201', method: 'GET' });
  });

  it('posts the briefcase catalog queries and unwraps the catalog map', async () => {
    const catalog = { general: [{ id: 'p1', name: 'Summarize' }] };
    mockPost.mockResolvedValue({ catalog });
    const queries = [{ key: 'general', type: 'general' }];
    await expect(client.getBriefcaseCatalog(queries)).resolves.toEqual(catalog);
    // Origin satisfies the route's csrfProtection for a login (JWT) caller.
    expect(mockPost).toHaveBeenCalledWith(
      '/api/briefcase/catalog',
      { queries },
      { headers: { Origin: 'http://localhost:3000' } }
    );
  });

  it('gets a briefcase prompt by id (url-encoded) and unwraps it', async () => {
    const prompt = { id: 'p 1', name: 'Summarize', promptText: 'Hi' };
    mockGet.mockResolvedValue({ prompt });
    await expect(client.getBriefcasePrompt('p 1')).resolves.toEqual(prompt);
    expect(mockGet).toHaveBeenCalledWith('/api/briefcase/prompts/p%201');
  });

  it('bounds the startup solver catalog fetch well below the default request timeout', async () => {
    mockGet.mockResolvedValue({});
    await client.getSolverCatalog();
    expect(mockGet).toHaveBeenCalledWith('/api/premium-optihashi/quantum/solve', { timeout: 5000 });
  });

  it('reads the scopes of its own active key by stored prefix, and none when it cannot be found', async () => {
    mockGet.mockResolvedValue([
      { keyPrefix: 'b4m_live_aaaaaaaa', status: 'active', scopes: ['notebooks:read'] },
      { keyPrefix: 'b4m_live_bbbbbbbb', status: 'revoked', scopes: ['optihashi:read'] },
      { keyPrefix: 'b4m_live_cccccccc', status: 'active', scopes: ['optihashi:read', 'optihashi:compute'] },
    ]);
    const own = (key: string) => new B4mApiClient('http://localhost:3000', undefined, key).getOwnKeyScopes();

    await expect(own('b4m_live_cccccccc0123')).resolves.toEqual(['optihashi:read', 'optihashi:compute']);
    await expect(own('b4m_live_bbbbbbbb0123')).resolves.toEqual([]);
    await expect(own('b4m_live_zzzzzzzz0123')).resolves.toEqual([]);
    expect(mockGet).toHaveBeenCalledWith('/api/user-api-keys', { timeout: 5000 });
  });

  it('prefers the longest matching stored prefix over a shorter legacy one', async () => {
    mockGet.mockResolvedValue([
      { keyPrefix: 'b4m_live_abc', status: 'active', scopes: ['notebooks:read'] },
      { keyPrefix: 'b4m_live_abcdef01', status: 'active', scopes: ['optihashi:read', 'optihashi:compute'] },
    ]);
    const own = new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_abcdef012345');

    await expect(own.getOwnKeyScopes()).resolves.toEqual(['optihashi:read', 'optihashi:compute']);
  });

  it('refuses to guess between two active keys with equally long matching prefixes', async () => {
    mockGet.mockResolvedValue([
      { keyPrefix: 'b4m_live_abc', status: 'active', scopes: ['optihashi:read', 'optihashi:compute'] },
      { keyPrefix: 'b4m_live_abc', status: 'active', scopes: ['notebooks:read'] },
    ]);
    const own = new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_abc999999999');

    await expect(own.getOwnKeyScopes()).resolves.toEqual([]);
  });

  it('has no key scopes to read for a login caller and makes no request', async () => {
    mockGet.mockClear();
    await expect(new B4mApiClient('http://localhost:3000').getOwnKeyScopes()).resolves.toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('cannot tell the scopes of a key that may not list keys, so leaves them to the route', async () => {
    mockGet.mockRejectedValueOnce(
      new AxiosError('Forbidden', '403', undefined, undefined, {
        status: 403,
        data: { error: 'Insufficient API key permissions', required_scopes: ['api-keys:manage', 'admin:*'] },
      } as AxiosResponse)
    );
    await expect(client.getOwnKeyScopes()).resolves.toBeUndefined();
  });

  it('reads the scopes of a key that may not list keys from the header on its refusal', async () => {
    const refusal = (scopes: string) =>
      new AxiosError('Forbidden', '403', undefined, undefined, {
        status: 403,
        headers: { 'x-api-key-scopes': scopes },
        data: { error: 'Insufficient API key permissions', required_scopes: ['api-keys:manage', 'admin:*'] },
      } as unknown as AxiosResponse);
    const own = () => new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_key').getOwnKeyScopes();

    mockGet.mockRejectedValueOnce(refusal('functions:invoke'));
    await expect(own()).resolves.toEqual(['functions:invoke']);
    mockGet.mockRejectedValueOnce(refusal('functions:invoke,notebooks:read'));
    await expect(own()).resolves.toEqual(['functions:invoke', 'notebooks:read']);
    mockGet.mockRejectedValueOnce(refusal(''));
    await expect(own()).resolves.toEqual([]);
  });

  it('still fails on an error other than 403', async () => {
    mockGet.mockRejectedValueOnce(
      new AxiosError('Server error', '500', undefined, undefined, { status: 500, data: {} } as AxiosResponse)
    );
    await expect(client.getOwnKeyScopes()).rejects.toThrow('Server error');
  });

  it.each([
    ['a non-array response', {}],
    ['a null row', [null]],
    ['a non-string prefix', [{ status: 'active', keyPrefix: 42, scopes: [] }]],
    [
      'a scope string instead of a list',
      [{ status: 'active', keyPrefix: 'b4m_live_', scopes: 'optihashi:read optihashi:compute' }],
    ],
    ['a non-string scope', [{ status: 'active', keyPrefix: 'b4m_live_', scopes: [42] }]],
  ])('rejects malformed key metadata: %s', async (_label, response) => {
    mockGet.mockResolvedValue(response);
    await expect(client.getOwnKeyScopes()).rejects.toThrow();
  });

  it('ignores missing and empty prefixes even on active scoped keys', async () => {
    mockGet.mockResolvedValue([
      { status: 'active', scopes: ['optihashi:read', 'optihashi:compute'] },
      { status: 'active', keyPrefix: '', scopes: ['optihashi:read', 'optihashi:compute'] },
    ]);
    await expect(client.getOwnKeyScopes()).resolves.toEqual([]);
  });

  it('forwards solver race arguments to the solver route', async () => {
    const body = { problem: {}, solverIds: ['greedy'], timeoutMs: 100, includeTrace: true };
    mockPost.mockResolvedValue({ winner: { solverId: 'greedy' } });
    await expect(client.runSolverRace(body)).resolves.toEqual({ winner: { solverId: 'greedy' } });
    expect(mockPost).toHaveBeenCalledWith('/api/premium-optihashi/quantum/solve', body);
  });

  it('creates a notebook with only the provided fields', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'n1' }));
    await client.createNotebook({ name: 'My NB' });
    expect(sent()).toEqual({
      url: 'http://localhost:3000/api/v1/sessions',
      method: 'POST',
      body: { name: 'My NB' },
      redirect: undefined,
    });
  });

  it('creates one image job with an idempotency key and returns it', async () => {
    const job = {
      id: 'j1',
      object: 'image_generation',
      state: 'pending',
      model: 'gpt-image-1',
      mode: 'generate',
      prompt: 'a lighthouse',
      group_id: 'g1',
      source: 'api',
      error: null,
      output: null,
      credits: { reserved: null, settled: null },
      created_at: 'x',
      updated_at: 'x',
    };
    mockFetch.mockResolvedValue(jsonResponse({ group_id: 'g1', data: [job] }, { status: 202 }));

    const created = await client.createImageJob({ prompt: 'a lighthouse', model: 'gpt-image-1' }, 'key-1');

    expect(created.id).toBe('j1');
    expect(sent()).toMatchObject({
      url: 'http://localhost:3000/api/v1/image-jobs',
      method: 'POST',
      body: { model: 'gpt-image-1', mode: 'generate', prompt: 'a lighthouse', count: 1 },
    });
    expect(new Headers(mockFetch.mock.calls[0][1]?.headers).get('idempotency-key')).toBe('key-1');
  });

  it('forwards size on an image job only when set', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ group_id: 'g1', data: [] }, { status: 202 }));

    await client.createImageJob({ prompt: 'p', model: 'gpt-image-1', size: '1024x1024' }, 'k').catch(() => undefined);

    expect(sent().body).toEqual({
      model: 'gpt-image-1',
      mode: 'generate',
      prompt: 'p',
      count: 1,
      size: '1024x1024',
    });
  });

  it('reads an image job by id', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'x' }));

    await expect(client.getImageJob('j1')).rejects.toThrow();
    expect(sent()).toMatchObject({ url: 'http://localhost:3000/api/v1/image-jobs/j1', method: 'GET' });
  });

  it('cancels an image job by POSTing to its cancel path', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'x' }));

    await expect(client.cancelImageJob('j1')).rejects.toThrow();
    expect(sent()).toMatchObject({ url: 'http://localhost:3000/api/v1/image-jobs/j1/cancel', method: 'POST' });
  });

  it('forwards dataLakeId on create only when set', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'n1' }));
    await client.createNotebook({ name: 'My NB', dataLakeId: 'lake-1' });
    expect(sent().body).toEqual({ name: 'My NB', dataLakeId: 'lake-1' });
  });

  const NB_ID = '64b7f0c2a1e4d5f6a7b8c9d0';

  it('renames a notebook via PUT with only the name', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: NB_ID }));
    await client.renameNotebook(NB_ID, 'Renamed');
    expect(sent()).toMatchObject({
      url: `http://localhost:3000/api/sessions/${NB_ID}`,
      method: 'PUT',
      body: { name: 'Renamed' },
    });
  });

  it('clones a notebook via POST .../clone', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'n2' }));
    await client.cloneNotebook(NB_ID);
    expect(sent()).toMatchObject({
      url: `http://localhost:3000/api/v1/sessions/${NB_ID}/clone`,
      method: 'POST',
      body: {},
    });
  });

  it('stops one turn via POST .../chat/stop-reply with its quest id and a short timeout', async () => {
    mockPost.mockResolvedValue({ status: 'cancelled' });
    await client.stopReply(NB_ID, 'q1');
    expect(mockPost).toHaveBeenCalledWith(
      `/api/sessions/${NB_ID}/chat/stop-reply`,
      { questId: 'q1' },
      { timeout: 10_000 }
    );
  });

  it('deletes a notebook via DELETE without following redirects', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ newLastNotebookId: null }));
    await expect(client.deleteNotebook(NB_ID)).resolves.toEqual({ newLastNotebookId: null });
    expect(sent()).toMatchObject({
      url: `http://localhost:3000/api/sessions/${NB_ID}`,
      method: 'DELETE',
      redirect: 'manual',
    });
  });

  it('reports a notebook delete held for the owner approval instead of returning it as done', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        {
          status: 'needs_confirmation',
          confirmation_id: 'c1',
          confirm_url: 'https://app.example.com/confirm-agent-action/c1',
          expires_at: '2026-12-15T00:00:00.000Z',
        },
        { status: 202 }
      )
    );
    await expect(client.deleteNotebook(NB_ID)).rejects.toThrow(
      "Deleting this notebook needs the owner's approval first: https://app.example.com/confirm-agent-action/c1"
    );
  });

  // '' or '.' would reach DELETE /api/sessions (delete-all) after the trailing-slash redirect.
  it.each(['', '.', '..', 'n 1', `${NB_ID}/..`])(
    'refuses notebook id %j on every write without a request',
    async id => {
      await expect(client.renameNotebook(id, 'x')).rejects.toThrow('Invalid notebook id');
      await expect(client.cloneNotebook(id)).rejects.toThrow('Invalid notebook id');
      await expect(client.deleteNotebook(id)).rejects.toThrow('Invalid notebook id');
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it('lists data lakes with flat limit/cursor params and maps next_cursor', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'l1', name: 'Lake', slug: 'lake' }], next_cursor: 'c2' }));
    const result = await client.listDataLakes({ limit: 10, cursor: 'c1' });
    expect(sent().url).toBe('http://localhost:3000/api/v1/data-lakes?limit=10&cursor=c1');
    expect(result).toEqual({ data: [{ id: 'l1', name: 'Lake', slug: 'lake' }], nextCursor: 'c2' });
  });

  it('sends public_lakes when listing data lakes with it', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: [], next_cursor: null }));
    await client.listDataLakes({ limit: 25, public_lakes: 'followed' });
    expect(sent().url).toBe('http://localhost:3000/api/v1/data-lakes?limit=25&public_lakes=followed');
  });

  it('omits cursor when listing the first page of data lakes', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: [], next_cursor: null }));
    const result = await client.listDataLakes({ limit: 25 });
    expect(sent().url).toBe('http://localhost:3000/api/v1/data-lakes?limit=25');
    expect(result).toEqual({ data: [], nextCursor: null });
  });

  it('sends a chat message with wait:false and maps notebookId to sessionId', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'q1', status: 'queued' }));
    await client.sendChat({ notebookId: 'nb1', message: 'hi', model: 'gpt' });
    expect(sent()).toMatchObject({ url: 'http://localhost:3000/api/chat', method: 'POST' });
    expect(sent().body).toEqual({
      sessionId: 'nb1',
      message: 'hi',
      model: 'gpt',
      wait: false,
    });
  });

  it('starts a new conversation when no notebookId is supplied', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'q1', status: 'queued', sessionId: 'fresh-nb' }));
    await client.sendChat({ message: 'hi' });
    expect(sent().body).toEqual({
      newConversation: true,
      message: 'hi',
      wait: false,
    });
  });

  it('forwards a supplied systemPrompt in the chat body', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'q1', status: 'queued' }));
    await client.sendChat({ notebookId: 'nb1', message: 'hi', systemPrompt: 'Reply only in haiku.' });
    expect(sent().body).toEqual({
      sessionId: 'nb1',
      message: 'hi',
      systemPrompt: 'Reply only in haiku.',
      wait: false,
    });
  });
  it('omits systemPrompt entirely from the body when not supplied', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'q1', status: 'queued' }));
    await client.sendChat({ notebookId: 'nb1', message: 'hi' });
    expect(sent().body).toEqual({ sessionId: 'nb1', message: 'hi', wait: false });
  });

  it('polls the v1 quest route', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ id: 'q 1', status: 'done', sessionId: 's1' }));
    await expect(client.getQuest('q 1')).resolves.toMatchObject({ status: 'done' });
    expect(sent()).toMatchObject({ url: 'http://localhost:3000/api/v1/quests/q%201', method: 'GET' });
  });

  it('searches the knowledge base via semantic-search and returns scores', async () => {
    mockPost.mockResolvedValue({
      sessionIds: ['s1'],
      count: 1,
      scores: [{ sessionId: 's1', maxSimilarity: 0.9, matchingMessages: 2 }],
    });

    const result = await client.searchKnowledgeBase({ query: 'q', limit: 5, minSimilarity: 0.4 });

    expect(mockPost).toHaveBeenCalledWith('/api/sessions/semantic-search', {
      query: 'q',
      topK: 5,
      minSimilarity: 0.4,
    });
    expect(result).toEqual([{ sessionId: 's1', maxSimilarity: 0.9, matchingMessages: 2 }]);
  });

  it('lists files via /api/files/search', async () => {
    mockGet.mockResolvedValue({ data: [{ id: 'f1' }], hasMore: false });
    await client.listFiles({ search: 'doc', limit: 25 });
    expect(mockGet).toHaveBeenCalledWith('/api/files/search', {
      params: { search: 'doc', pagination: { page: 1, limit: 25 } },
    });
  });

  it('threads an explicit page through file pagination so hasMore is reachable', async () => {
    mockGet.mockResolvedValue({ data: [{ id: 'f2' }], hasMore: false });

    await client.listFiles({ search: 'doc', limit: 25, page: 3 });

    expect(mockGet).toHaveBeenCalledWith('/api/files/search', {
      params: { search: 'doc', pagination: { page: 3, limit: 25 } },
    });
  });

  it('gets a file by id', async () => {
    mockGet.mockResolvedValue({ id: 'f1' });
    await client.getFile('f1');
    expect(mockGet).toHaveBeenCalledWith('/api/files/f1');
  });

  it('generates a sound effect with base64 encoding and parses the JSON body', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        delivery: 'inline',
        audio: 'YXVkaW8tYnl0ZXM=',
        contentType: 'audio/mpeg',
        saved: true,
        fabFileId: 'fab1',
        fileName: 'sound-effect-thunderclap.mp3',
        fileUrl: 'https://signed.example/audio.mp3',
      })
    );

    const result = await client.generateSoundEffect({
      provider: 'elevenlabs',
      text: 'thunderclap',
      durationSeconds: 3,
      promptInfluence: 0.5,
      format: 'mp3_44100_128',
    });

    expect(sent()).toMatchObject({
      url: 'http://localhost:3000/api/ai/sound-effects',
      method: 'POST',
      body: {
        provider: 'elevenlabs',
        text: 'thunderclap',
        durationSeconds: 3,
        promptInfluence: 0.5,
        format: 'mp3_44100_128',
        encoding: 'base64',
      },
    });
    expect(result).toEqual({
      delivery: 'inline',
      audio: 'YXVkaW8tYnl0ZXM=',
      contentType: 'audio/mpeg',
      saved: true,
      fabFileId: 'fab1',
      fileName: 'sound-effect-thunderclap.mp3',
      fileUrl: 'https://signed.example/audio.mp3',
    });
  });

  it('returns the url variant for an oversized sound effect', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        delivery: 'url',
        url: 'https://signed.example/big.mp3',
        bytes: 9_000_000,
        contentType: 'audio/mpeg',
      })
    );

    await expect(client.generateSoundEffect({ provider: 'elevenlabs', text: 'long' })).resolves.toEqual({
      delivery: 'url',
      url: 'https://signed.example/big.mp3',
      bytes: 9_000_000,
      contentType: 'audio/mpeg',
    });
  });

  it('normalizes an old server raw-bytes answer into the inline variant using the X-B4M-Audio headers', async () => {
    mockFetch.mockResolvedValue(
      new Response(Buffer.from('audio-bytes'), {
        headers: {
          'content-type': 'audio/mpeg',
          'x-b4m-audio-saved': 'true',
          'x-b4m-audio-fab-file-id': 'fab1',
          'x-b4m-audio-file-name': 'sound-effect-thunderclap.mp3',
          'x-b4m-audio-file-url': 'https://signed.example/audio.mp3',
        },
      })
    );

    const result = await client.generateSoundEffect({ provider: 'elevenlabs', text: 'thunderclap' });

    expect(result).toEqual({
      delivery: 'inline',
      audio: Buffer.from('audio-bytes').toString('base64'),
      contentType: 'audio/mpeg',
      saved: true,
      fabFileId: 'fab1',
      fileName: 'sound-effect-thunderclap.mp3',
      fileUrl: 'https://signed.example/audio.mp3',
    });
  });

  it('drops the old-server file headers when the save header is not "true"', async () => {
    mockFetch.mockResolvedValue(
      new Response(Buffer.from('audio-bytes'), {
        headers: {
          'content-type': 'audio/mpeg',
          'x-b4m-audio-saved': 'false',
          'x-b4m-audio-fab-file-id': 'fab1',
          'x-b4m-audio-file-url': 'https://signed.example/audio.mp3',
        },
      })
    );

    const result = await client.generateSoundEffect({ provider: 'elevenlabs', text: 'wind' });

    expect(result).toMatchObject({ saved: false, audio: Buffer.from('audio-bytes').toString('base64') });
    expect((result as Record<string, unknown>).fabFileId).toBeUndefined();
    expect((result as Record<string, unknown>).fileName).toBeUndefined();
    expect((result as Record<string, unknown>).fileUrl).toBeUndefined();
  });

  it('reports not-saved for an old-server answer with no audio headers beyond the content type', async () => {
    mockFetch.mockResolvedValue(new Response(Buffer.from('bytes'), { headers: { 'content-type': 'audio/mpeg' } }));

    const result = await client.generateSoundEffect({ provider: 'elevenlabs', text: 'wind' });

    expect(result).toMatchObject({ delivery: 'inline', saved: false });
    expect((result as Record<string, unknown>).fabFileId).toBeUndefined();
  });

  it('surfaces an audio failure as a B4mApiError mapApiError can read', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'Sound generation failed' }, { status: 502 }));

    const error = await client.generateSoundEffect({ provider: 'elevenlabs', text: 'x' }).catch(e => e);
    expect(error).toBeInstanceOf(B4mApiError);
    expect(mapApiError(error, 'http://x')).toBe('Sound generation failed');
  });

  it('synthesizes speech through the TTS route with base64 encoding', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ audio: 'YWJj', format: 'mp3', contentType: 'audio/mpeg', saved: true }));

    const result = await client.synthesizeSpeech({ text: 'Hello', provider: 'openai', voice: 'alloy' });

    expect(sent()).toMatchObject({
      url: 'http://localhost:3000/api/ai/tts',
      body: { text: 'Hello', provider: 'openai', voice: 'alloy', encoding: 'base64' },
    });
    expect(result).toMatchObject({ kind: 'audio', data: { audio: 'YWJj' } });
  });

  it('returns the url variant for oversized TTS audio', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        delivery: 'url',
        url: 'https://signed.example/offload.mp3',
        bytes: 5_000_000,
        format: 'mp3',
        contentType: 'audio/mpeg',
      })
    );

    await expect(client.synthesizeSpeech({ text: 'Hello' })).resolves.toMatchObject({
      kind: 'audio',
      data: { delivery: 'url', url: 'https://signed.example/offload.mp3', bytes: 5_000_000 },
    });
  });

  it('returns a saved file from an oversized billed TTS response', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        {
          error: 'Response too large',
          provider: 'elevenlabs',
          saved: true,
          fabFileId: 'fab1',
          fileUrl: 'https://signed.example/audio.mp3',
        },
        { status: 413 }
      )
    );

    await expect(client.synthesizeSpeech({ text: 'Hello' })).resolves.toMatchObject({
      kind: 'saved-too-large',
      data: { fabFileId: 'fab1', fileUrl: 'https://signed.example/audio.mp3' },
    });
  });

  it('preserves an oversized TTS error when no saved file can be retrieved', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'Response too large', provider: 'openai' }, { status: 413 }));

    await expect(client.synthesizeSpeech({ text: 'Hello' })).rejects.toMatchObject({ status: 413 });
  });

  it('keeps the saved file id and fallback provider from an oversized TTS response without a URL', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        { error: 'Response too large', provider: 'elevenlabs', saved: true, fabFileId: 'fab1' },
        { status: 413, headers: { 'x-b4m-tts-provider-fallback-from': 'openai' } }
      )
    );

    await expect(client.synthesizeSpeech({ text: 'Hello' })).resolves.toEqual({
      kind: 'saved-too-large',
      data: { error: 'Response too large', provider: 'elevenlabs', saved: true, fabFileId: 'fab1' },
      fallbackFrom: 'openai',
    });
  });

  it('drops a fallback provider header that names no known vendor', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        { error: 'Response too large', provider: 'elevenlabs', saved: true, fabFileId: 'fab1' },
        { status: 413, headers: { 'x-b4m-tts-provider-fallback-from': 'nobody' } }
      )
    );

    expect(await client.synthesizeSpeech({ text: 'Hello' })).not.toHaveProperty('fallbackFrom');
  });

  it('rethrows an oversized TTS error whose body does not match the 413 schema', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({ error: 'Response too large', saved: true, fabFileId: 'fab1' }, { status: 413 })
    );

    await expect(client.synthesizeSpeech({ text: 'Hello' })).rejects.toMatchObject({ status: 413 });
  });

  it('rethrows a non-413 TTS failure', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ error: 'Failed to generate speech' }, { status: 500 }));

    await expect(client.synthesizeSpeech({ text: 'Hello' })).rejects.toMatchObject({
      status: 500,
      message: 'Failed to generate speech',
    });
  });

  it('lists projects with nested pagination and normalizes the envelope', async () => {
    mockGet.mockResolvedValue({ data: [{ id: 'p1', name: 'Proj' }], hasMore: true, total: 5 });

    const result = await client.listProjects({ limit: 100 });

    expect(mockGet).toHaveBeenCalledWith('/api/projects', {
      params: { pagination: { page: 1, limit: 100 } },
    });
    expect(result).toEqual({ data: [{ id: 'p1', name: 'Proj' }], hasMore: true });
  });

  it('threads search and an explicit page through project pagination', async () => {
    mockGet.mockResolvedValue({ data: [], hasMore: false });

    await client.listProjects({ search: 'apollo', limit: 10, page: 3 });

    expect(mockGet).toHaveBeenCalledWith('/api/projects', {
      params: { search: 'apollo', pagination: { page: 3, limit: 10 } },
    });
  });

  it('normalizes a bare-array project response to { data, hasMore:false }', async () => {
    mockGet.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }]);

    expect(await client.listProjects({ limit: 100 })).toEqual({
      data: [{ id: 'p1' }, { id: 'p2' }],
      hasMore: false,
    });
  });

  it('gets a project by id (url-encoded)', async () => {
    mockGet.mockResolvedValue({ id: 'p 1' });
    await client.getProject('p 1');
    expect(mockGet).toHaveBeenCalledWith('/api/projects/p%201');
  });

  const v1Project = {
    id: 'p1',
    name: 'Apollo',
    description: 'Moon',
    session_ids: ['s1'],
    file_ids: ['f1'],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  it('creates a project via v1, mapping the id lists and the snake_case resource', async () => {
    mockFetch.mockResolvedValue(jsonResponse(v1Project, { status: 201 }));
    const project = await client.createProject({
      name: 'Apollo',
      description: 'Moon',
      sessionIds: ['s1'],
      fileIds: ['f1'],
    });
    expect(sent()).toMatchObject({
      url: 'http://localhost:3000/api/v1/projects',
      method: 'POST',
      body: { name: 'Apollo', description: 'Moon', session_ids: ['s1'], file_ids: ['f1'] },
    });
    expect(project).toEqual({
      id: 'p1',
      name: 'Apollo',
      description: 'Moon',
      sessionIds: ['s1'],
      fileIds: ['f1'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it('omits empty id lists when creating a project', async () => {
    mockFetch.mockResolvedValue(jsonResponse(v1Project, { status: 201 }));
    await client.createProject({ name: 'Apollo', description: 'Moon', sessionIds: [], fileIds: [] });
    expect(sent().body).toEqual({ name: 'Apollo', description: 'Moon' });
  });

  const v1Artifact = {
    id: 'a1',
    type: 'html',
    title: 'Spec',
    description: null,
    version: 1,
    version_tag: null,
    status: 'draft',
    tags: ['docs'],
    session_id: 's1',
    project_id: null,
    visibility: 'private',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    content: '<h1>Spec</h1>',
  };

  it('creates an artifact via v1, sending snake_case ids and mapping the resource', async () => {
    mockFetch.mockResolvedValue(jsonResponse(v1Artifact, { status: 201 }));
    const artifact = await client.createArtifact({
      type: 'html',
      title: 'Spec',
      content: '<h1>Spec</h1>',
      description: 'A spec',
      notebookId: 's1',
      projectId: 'p1',
      tags: ['docs'],
    });
    expect(sent()).toMatchObject({ url: 'http://localhost:3000/api/v1/artifacts', method: 'POST' });
    expect(sent().body).toStrictEqual({
      type: 'html',
      title: 'Spec',
      content: '<h1>Spec</h1>',
      description: 'A spec',
      session_id: 's1',
      project_id: 'p1',
      tags: ['docs'],
    });
    expect(artifact).toEqual({
      id: 'a1',
      type: 'html',
      title: 'Spec',
      version: 1,
      notebookId: 's1',
      projectId: undefined,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('sends only the required artifact fields when the optional ones are omitted', async () => {
    mockFetch.mockResolvedValue(jsonResponse(v1Artifact, { status: 201 }));
    await client.createArtifact({ type: 'mermaid', title: 'Flow', content: 'graph TD; A-->B', tags: [] });
    expect(sent().body).toStrictEqual({ type: 'mermaid', title: 'Flow', content: 'graph TD; A-->B' });
  });

  it('lists artifacts with flat limit/offset params and normalizes the envelope', async () => {
    mockGet.mockResolvedValue({
      artifacts: [{ id: 'artifact_a_1', title: 'A' }],
      pagination: { total: 3, limit: 100, offset: 0, hasMore: true },
    });

    const result = await client.listArtifacts({ limit: 100 });

    expect(mockGet).toHaveBeenCalledWith('/api/artifacts', {
      params: { limit: 100, offset: 0 },
    });
    expect(result).toEqual({ data: [{ id: 'artifact_a_1', title: 'A' }], hasMore: true });
  });

  it('threads search and an explicit offset through the artifact list', async () => {
    mockGet.mockResolvedValue({ artifacts: [], pagination: { total: 0, limit: 10, offset: 20, hasMore: false } });

    await client.listArtifacts({ search: 'chart', limit: 10, offset: 20 });

    expect(mockGet).toHaveBeenCalledWith('/api/artifacts', {
      params: { search: 'chart', limit: 10, offset: 20 },
    });
  });

  it('defaults artifact hasMore to false when the envelope omits pagination', async () => {
    mockGet.mockResolvedValue({ artifacts: [{ id: 'artifact_a_1' }] });

    expect(await client.listArtifacts({ limit: 100 })).toEqual({
      data: [{ id: 'artifact_a_1' }],
      hasMore: false,
    });
  });

  it('gets an artifact with content, url-encoding the id', async () => {
    mockGet.mockResolvedValue({ artifact: { id: 'a 1' }, content: { content: 'hello' } });

    const result = await client.getArtifact('a 1');

    expect(mockGet).toHaveBeenCalledWith('/api/artifacts/a%201', {
      params: { includeContent: 'true' },
    });
    expect(result).toEqual({ artifact: { id: 'a 1' }, content: { content: 'hello' } });
  });
});

describe('mapApiError', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const sdkError = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new B4mApiError(status, body, new Headers(headers));

  it('maps an SDK B4mApiError like the axios error it replaced', () => {
    expect(mapApiError(sdkError(401, { error: 'x' }), 'http://x')).toContain('authentication failed');
    expect(mapApiError(sdkError(401, { error: 'No key', errorCode: 'provider_not_configured' }), 'http://x')).toContain(
      'provider API key'
    );
    expect(mapApiError(sdkError(403, {}), 'http://x', 'ai:chat')).toContain('recommended scope: ai:chat');
    expect(mapApiError(sdkError(429, { error: 'Slow down' }, { 'retry-after': '12' }), 'http://x')).toBe(
      'Slow down (retry after 12s)'
    );
    expect(mapApiError(sdkError(400, { error: 'Query is required' }), 'http://x')).toBe('Query is required');
  });

  it('maps an SDK 404 without the JSON envelope (route missing) to a server-too-old hint', () => {
    const msg = mapApiError(sdkError(404, '<!DOCTYPE html><title>404</title>'), 'http://x');
    expect(msg).toContain('predates this CLI');
    expect(msg).toContain('http://x');
  });

  it('keeps the server message for an SDK 404 that carries the JSON envelope (resource missing)', () => {
    expect(mapApiError(sdkError(404, { error: 'Session not found' }), 'http://x')).toBe('Session not found');
  });

  it('maps 401 to a re-auth hint', () => {
    expect(mapApiError(axiosError(401), 'http://x')).toContain('authentication failed');
  });

  it.each([
    ['provider_not_configured', 'No TTS provider is configured'],
    ['provider_rejected', 'TTS request rejected by the openai provider'],
  ])('maps a 401 %s to the server message with a provider-key hint, not a re-auth hint', (errorCode, error) => {
    const msg = mapApiError(axiosError(401, { data: { error, errorCode } }), 'http://x');
    expect(msg).toContain(error);
    expect(msg).toContain('provider API key');
    expect(msg).not.toContain('b4m login');
  });

  it('falls back to generic provider text when a provider-key 401 carries no message', () => {
    const msg = mapApiError(axiosError(401, { data: { errorCode: 'provider_rejected' } }), 'http://x');
    expect(msg).toContain('the AI provider could not be used');
    expect(msg).not.toContain('b4m login');
  });

  it('keeps the re-auth hint for a 401 with an unrelated errorCode', () => {
    const msg = mapApiError(axiosError(401, { data: { error: 'nope', errorCode: 'unauthorized' } }), 'http://x');
    expect(msg).toBe('authentication failed (run `b4m login` or set B4M_API_KEY)');
  });

  it('maps NotAuthenticatedError to a no-credential message naming both fixes', () => {
    const msg = mapApiError(new NotAuthenticatedError('Authentication failed'), 'http://x');
    expect(msg).toBe('not authenticated: no credential configured (set B4M_API_KEY or run `b4m login`)');
  });

  it('gives a broad forbidden message on 403 with the recommended scope', () => {
    expect(mapApiError(axiosError(403), 'http://x', 'files:read')).toBe(
      "API key forbidden: check the key's scopes and account access (recommended scope: files:read)"
    );
  });

  it('surfaces the CSRF origin message on a 403 instead of the API-key fallback', () => {
    const msg = mapApiError(
      axiosError(403, {
        data: { error: 'Invalid request origin. CSRF protection triggered (expected https://app.example.com).' },
      }),
      'http://x',
      'files:read'
    );
    expect(msg).toContain('CSRF protection triggered');
    expect(msg).not.toContain('API key forbidden');
  });

  it('surfaces the user-scope ownership message on a 403 instead of the key-scope hint', () => {
    const msg = mapApiError(
      axiosError(403, { data: { error: 'You can only publish to your own user scope' } }),
      'http://x',
      'files:write'
    );
    expect(msg).toContain('You can only publish to your own user scope');
    expect(msg).not.toContain('recommended scope');
  });

  it.each([
    ['public_sharing_blocked', 'Your organization does not allow public links for this content.'],
    ['external_sharing_blocked', 'Your organization only allows sharing with members and approved email domains.'],
  ])(
    'surfaces an organization sharing policy refusal (%s) on a publish 403, not the key-scope hint',
    (errorCode, error) => {
      const msg = mapApiError(axiosError(403, { data: { error, errorCode } }), 'http://x', 'artifacts:publish');
      expect(msg).toBe(error);
    }
  );

  it('keeps the API-key scope fallback for a non-CSRF 403 that carries a server body', () => {
    expect(mapApiError(axiosError(403, { data: { error: 'Insufficient scope' } }), 'http://x', 'files:read')).toBe(
      "API key forbidden: check the key's scopes and account access (recommended scope: files:read)"
    );
  });

  it.each([
    'CSRF: APP_URL is not configured on this deployment.',
    'CSRF: APP_URL is not a valid absolute URL on this deployment.',
    'CSRF: APP_URL does not resolve to a usable origin on this deployment.',
    'Invalid request origin. CSRF protection triggered (expected https://app.example.com).',
  ])('passes a csrfProtection 403 message through unchanged: %s', message => {
    expect(mapApiError(axiosError(403, { data: { error: message } }), 'http://x', 'files:read')).toBe(message);
  });

  it('surfaces a numeric retry-after on 429', () => {
    const msg = mapApiError(axiosError(429, { headers: { 'retry-after': '30' } }), 'http://x');
    expect(msg).toContain('rate limit');
    expect(msg).toContain('30s');
  });

  it('converts an HTTP-date retry-after into a non-negative seconds delay', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2015-10-21T07:28:00Z'));
    const msg = mapApiError(
      axiosError(429, { headers: { 'retry-after': 'Wed, 21 Oct 2015 07:28:30 GMT' } }),
      'http://x'
    );
    expect(msg).toContain('retry after 30s');
    expect(msg).not.toContain('GMT');
  });

  it('clamps a past HTTP-date retry-after to 0 seconds', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2015-10-21T07:28:00Z'));
    const msg = mapApiError(
      axiosError(429, { headers: { 'retry-after': 'Wed, 21 Oct 2015 07:27:00 GMT' } }),
      'http://x'
    );
    expect(msg).toContain('retry after 0s');
  });

  it('omits the retry hint when retry-after is unparseable', () => {
    const msg = mapApiError(axiosError(429, { headers: { 'retry-after': 'soon' } }), 'http://x');
    expect(msg).toBe('rate limit exceeded');
  });

  it('maps an axios request timeout (ECONNABORTED) to a friendly timed-out message', () => {
    expect(mapApiError(axiosError(0, { code: 'ECONNABORTED' }), 'http://localhost:3000')).toBe(
      'request to Bike4Mind at http://localhost:3000 timed out'
    );
  });

  it('maps a connect timeout (ETIMEDOUT) to the same timed-out message', () => {
    expect(mapApiError(axiosError(0, { code: 'ETIMEDOUT' }), 'http://localhost:3000')).toBe(
      'request to Bike4Mind at http://localhost:3000 timed out'
    );
  });

  it('maps ECONNREFUSED to an unreachable-endpoint message with the base URL', () => {
    expect(mapApiError(axiosError(0, { code: 'ECONNREFUSED' }), 'http://localhost:9')).toBe(
      'cannot reach Bike4Mind at http://localhost:9'
    );
  });

  it('surfaces a server error body message when present', () => {
    expect(mapApiError(axiosError(400, { data: { error: 'Query is required' } }), 'http://x')).toBe(
      'Query is required'
    );
  });

  it('falls back to the message for a non-axios error', () => {
    expect(mapApiError(new Error('boom'), 'http://x')).toBe('boom');
  });
});

describe('B4mApiClient publish', () => {
  let client: B4mApiClient;
  const globalFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', globalFetch);
    client = new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_key');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens a draft and finalizes it through the authenticated client', async () => {
    mockPost.mockResolvedValueOnce({ draftId: 'd1', uploadUrls: [] }).mockResolvedValueOnce({ publicId: 'p1' });
    const request = {
      tier: 'user' as const,
      scopeId: 'u1',
      slug: 'chart-abc',
      title: 'Chart',
      files: [{ path: 'index.html', size: 3, mimeType: 'text/html' }],
    };

    await client.requestPublishUpload(request);
    await client.finalizePublish('d1');

    expect(mockPost).toHaveBeenNthCalledWith(1, '/api/publish/artifact/upload-url', request);
    expect(mockPost).toHaveBeenNthCalledWith(2, '/api/publish/artifact/finalize', { draftId: 'd1' });
  });

  it('looks up an existing publication by the caller of an artifact', async () => {
    const page = { publicId: 'p1', tier: 'user', scopeId: 'u1', slug: 'chart-1', visibility: 'public' };
    mockGet.mockResolvedValueOnce({ artifacts: [page] }).mockResolvedValueOnce({ artifacts: [] });

    await expect(client.findPublishedArtifact('artifact_1')).resolves.toEqual(page);
    await expect(client.findPublishedArtifact('artifact_2')).resolves.toBeNull();

    expect(mockGet).toHaveBeenNthCalledWith(1, '/api/publish/artifacts', {
      params: { sourceArtifactId: 'artifact_1', limit: 1 },
    });
  });

  it('PUTs draft bytes with plain fetch so no auth header breaks a presigned signature', async () => {
    globalFetch.mockResolvedValue(new Response(null, { status: 200 }));

    await client.uploadPublishDraftFile(
      { url: 'https://bucket.s3.amazonaws.com/drafts/d1/index.html?X-Amz=1' },
      '<p/>',
      'text/html'
    );

    expect(mockPut).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    const [url, init] = globalFetch.mock.calls[0];
    expect(String(url)).toBe('https://bucket.s3.amazonaws.com/drafts/d1/index.html?X-Amz=1');
    expect(init).toEqual({ method: 'PUT', headers: { 'Content-Type': 'text/html' }, body: '<p/>' });
  });

  it('presigns a single file through the batch endpoint and PUTs hosted bytes without credentials', async () => {
    mockPost.mockResolvedValue({ files: [{ fileId: 'f1', url: 'https://s3.example/put' }] });
    globalFetch.mockResolvedValue(new Response(null, { status: 200 }));
    const file = { fileName: 'note.txt', fileSize: 3, mimeType: 'text/plain' };
    await client.requestFileUpload(file);
    await client.uploadFileBytes('https://s3.example/put', Buffer.from('abc'), 'text/plain');
    expect(mockPost).toHaveBeenCalledWith('/api/files/generate-presigned-urls-batch', { files: [file] });
    expect(mockPut).not.toHaveBeenCalled();
    expect(globalFetch.mock.calls[0][1]).toEqual({
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'If-None-Match': '*' },
      body: Buffer.from('abc'),
    });
  });

  it('uses authenticated client for same-origin self-host proxy and refuses unexpected proxy paths', async () => {
    mockPut.mockResolvedValue({ ok: true });
    await client.uploadFileBytes('/api/files/f1/upload', Buffer.from('abc'), 'text/plain');
    expect(mockPut).toHaveBeenCalledWith('/api/files/f1/upload', Buffer.from('abc'), {
      headers: { 'Content-Type': 'text/plain', 'If-None-Match': '*' },
    });
    await expect(client.uploadFileBytes('//evil.example/steal', Buffer.from('abc'), 'text/plain')).rejects.toThrow(
      'Unexpected'
    );
    await expect(client.uploadFileBytes('/api/other', Buffer.from('abc'), 'text/plain')).rejects.toThrow('Unexpected');
  });

  it('throws when the hosted upload PUT is not OK', async () => {
    globalFetch.mockResolvedValue(new Response(null, { status: 403 }));
    await expect(client.uploadFileBytes('https://s3.example/put', Buffer.from('abc'), 'text/plain')).rejects.toThrow(
      'file upload failed (403)'
    );
  });

  it('refuses an upload URL with a non-http protocol', async () => {
    await expect(client.uploadFileBytes('ftp://x/y', Buffer.from('abc'), 'text/plain')).rejects.toThrow('Unexpected');
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('deletes a file through the files route', async () => {
    await client.deleteFile('f1');
    expect(mockDelete).toHaveBeenCalledWith('/api/files/f1');
  });

  it('attaches an uploaded file through the project write route', async () => {
    await client.attachFileToProject('f1', 'p1');
    expect(mockPost).toHaveBeenCalledWith('/api/projects/p1/files', { fileIds: ['f1'] });
  });

  it('resolves a self-host relative proxy URL against the base URL and sends its token header', async () => {
    globalFetch.mockResolvedValue(new Response(null, { status: 200 }));

    await client.uploadPublishDraftFile(
      { url: '/api/publish/artifact/draft-upload?draftId=d1&path=index.html', headers: { 'x-upload-token': 't' } },
      '<p/>',
      'text/html'
    );

    const [url, init] = globalFetch.mock.calls[0];
    expect(String(url)).toBe('http://localhost:3000/api/publish/artifact/draft-upload?draftId=d1&path=index.html');
    expect(init).toEqual({
      method: 'PUT',
      headers: { 'x-upload-token': 't', 'Content-Type': 'text/html' },
      body: '<p/>',
    });
  });

  it('fails loudly when the upload is rejected', async () => {
    globalFetch.mockResolvedValue(new Response(null, { status: 403 }));

    await expect(client.uploadPublishDraftFile({ url: 'https://s3/x' }, '<p/>', 'text/html')).rejects.toThrow(
      'publish upload failed (403)'
    );
  });
});

describe('mapApiError publish slug collisions', () => {
  it('surfaces the server message instead of a key-scope hint', () => {
    const err = axiosError(403, {
      data: { error: 'Only the owner can republish this slug', code: 'slug_owned_by_other' },
    });

    expect(mapApiError(err, 'http://x', 'files:write')).toBe('Only the owner can republish this slug');
  });

  it('surfaces the server message for a 403 that carries an errorCode', () => {
    const err = axiosError(403, { data: { error: 'Spending is paused for this account', errorCode: 'spend_frozen' } });
    expect(mapApiError(err, 'http://x', 'files:write')).toBe('Spending is paused for this account');
  });

  it('says the key owner needs manage rights for a research manage refusal', () => {
    const err = axiosError(403, { data: { error: 'You do not have permission to manage this lake' } });
    const message = mapApiError(err, 'http://x', 'datalake:write');
    expect(message).toContain('manage rights');
    expect(message).not.toContain('recommended scope');
  });

  it.each(['You do not have permission to review proposals for this data lake'])(
    'gives the manage-rights hint for: %s',
    error => {
      const message = mapApiError(axiosError(403, { data: { error } }), 'http://x', 'datalake:read');
      expect(message).toContain(error);
      expect(message).toContain('manage rights');
    }
  );

  it('passes a blocked-owner 403 through without a scope hint', () => {
    const error = "This data lake's owner account cannot run research. Please contact support.";
    expect(mapApiError(axiosError(403, { data: { error } }), 'http://x', 'datalake:write')).toBe(error);
  });

  it('keeps the scope hint when the 403 names required_scopes', () => {
    const data = { error: 'Insufficient API key permissions', required_scopes: ['datalake:write'] };
    expect(mapApiError(axiosError(403, { data }), 'http://x', 'datalake:write')).toContain('recommended scope');
  });

  it('keeps the key-scope hint for any other 403', () => {
    expect(mapApiError(axiosError(403, { data: { error: 'nope' } }), 'http://x', 'files:write')).toContain(
      'recommended scope: files:write'
    );
  });
});

describe('B4mApiClient Bob routes', () => {
  const RUN_ID = '0b9b6c3e-6a4f-4d0e-9f1a-2c3d4e5f6a7b';
  let client: B4mApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_key');
  });

  it.each([
    [undefined, { url: 'acme.io', runId: RUN_ID }],
    [null, { url: 'acme.io', runId: RUN_ID, organizationId: null }],
    ['org1', { url: 'acme.io', runId: RUN_ID, organizationId: 'org1' }],
  ])('starts a run billed to %s with the body %o', async (organizationId, body) => {
    mockPost.mockResolvedValue({ ok: true, runId: RUN_ID });

    await client.startBobRun({ url: 'acme.io', runId: RUN_ID, organizationId });

    expect(mockPost).toHaveBeenCalledWith('/api/premium-bob/bob-run', body);
  });

  it("throws a start's 200 refusal in Bob's words", async () => {
    mockPost.mockResolvedValue({ ok: false, error: 'Daily run limit reached.', reason: 'credits' });

    await expect(client.startBobRun({ url: 'acme.io', runId: RUN_ID })).rejects.toThrow(/^Daily run limit reached\.$/);
  });

  it('starts a comparison with both sides and leaves an omitted organizationId out', async () => {
    mockPost.mockResolvedValue({ ok: true });
    const ids = { comparisonId: 'c', you: { url: 'a.io', runId: 'y' }, them: { url: 'b.io', runId: 't' } };

    await client.startBobComparison(ids);

    expect(mockPost).toHaveBeenCalledWith('/api/premium-bob/bob-compare', ids);
  });

  it('refuses an app-shaped run that lacks the agent view', async () => {
    mockGet.mockResolvedValue({ ok: true, run: { _id: RUN_ID, status: 'ok', url: 'acme.io', mergedReport: {} } });

    await expect(client.getBobRun(RUN_ID)).rejects.toThrow('without its agent view');
  });

  it('refuses an app-shaped comparison that lacks the agent view', async () => {
    mockGet.mockResolvedValue({ ok: true, comparison: { id: 'c', you: null, them: null } });

    await expect(client.getBobComparison('c')).rejects.toThrow('answered the Bob comparison without its agent view');
  });

  it("throws a re-check's 200 refusal in Bob's words", async () => {
    mockPost.mockResolvedValue({ ok: false, error: 'Re-checks are paused.' });

    await expect(client.recheckBob({ runId: RUN_ID, checkId: 'x' })).rejects.toThrow(/^Re-checks are paused\.$/);
  });

  it('posts a re-check and unwraps the reading', async () => {
    mockPost.mockResolvedValue({ ok: true, recheck: { checkId: 'x', state: 'pass' } });

    await expect(client.recheckBob({ runId: RUN_ID, checkId: 'x' })).resolves.toEqual({ checkId: 'x', state: 'pass' });
    expect(mockPost).toHaveBeenCalledWith('/api/premium-bob/bob-recheck', { runId: RUN_ID, checkId: 'x' });
  });
});

describe('mapBobApiError', () => {
  it("names the scope to grant on Bob's own missing_scope 403", () => {
    const err = axiosError(403, {
      data: { ok: false, error: 'API key is missing the bob:run scope', code: 'missing_scope' },
    });
    expect(mapBobApiError(err, 'http://x', 'bob:run')).toBe(
      'API key is missing the bob:run scope (grant the key bob:run)'
    );
  });

  it("names the scope to grant on the host gate's 403", () => {
    const err = new B4mApiError(
      403,
      { error: 'Insufficient API key permissions', required_scopes: ['bob:read'] },
      new Headers()
    );
    expect(mapBobApiError(err, 'http://x', 'bob:read')).toBe(
      'Insufficient API key permissions (grant the key bob:read)'
    );
  });

  it('reads a scope code as a scope refusal only on a 403', () => {
    const err = axiosError(400, { data: { error: 'Bad body', code: 'missing_scope', required_scopes: ['bob:run'] } });
    expect(mapBobApiError(err, 'http://x', 'bob:run')).toBe('Bad body');
  });

  it('keeps the broad forbidden message for a 403 that is not about scopes', () => {
    expect(mapBobApiError(axiosError(403, { data: { error: 'nope' } }), 'http://x', 'bob:run')).toBe(
      "API key forbidden: check the key's scopes and account access (recommended scope: bob:run)"
    );
  });

  it.each([429, 503])('rounds a %s retryAfterMs up to whole seconds', status => {
    const err = axiosError(status, { data: { error: 'Wait', retryAfterMs: 1001 } });
    expect(mapBobApiError(err, 'http://x', 'bob:run')).toBe('Wait (retry after 2s)');
  });

  it('falls back to the Retry-After header for a 429 with no retryAfterMs', () => {
    const err = axiosError(429, { data: { error: 'Slow down' }, headers: { 'retry-after': '9' } });
    expect(mapBobApiError(err, 'http://x', 'bob:run')).toBe('Slow down (retry after 9s)');
  });

  it('does not add a wait to another status that carries retryAfterMs', () => {
    expect(
      mapBobApiError(axiosError(409, { data: { error: 'Busy', retryAfterMs: 2000 } }), 'http://x', 'bob:run')
    ).toBe('Busy');
  });

  it('says the server has no Bob on a 404 with no error body, and keeps a 404 that names what is missing', () => {
    expect(mapBobApiError(axiosError(404, { data: '<html>404</html>' }), 'http://x', 'bob:read')).toBe(
      'Bob is not available on the Bike4Mind server at http://x'
    );
    expect(
      mapBobApiError(axiosError(404, { data: { ok: false, error: 'Run not found.' } }), 'http://x', 'bob:read')
    ).toBe('Run not found.');
  });
});

describe('B4mApiClient lake research routes', () => {
  const BASE = 'http://localhost:3000/api/v1/data-lakes/l1';
  let client: B4mApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new B4mApiClient('http://localhost:3000', undefined, 'b4m_live_key');
  });

  it('lists configs with limit and cursor and maps next_cursor', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: [{ id: 'c1' }], next_cursor: 'n2' }));
    const result = await client.listResearchConfigs('l1', { limit: 10, cursor: 'c0' });
    expect(sent()).toMatchObject({ url: `${BASE}/research/configs?limit=10&cursor=c0`, method: 'GET' });
    expect(result).toEqual({ data: [{ id: 'c1' }], nextCursor: 'n2' });
  });

  it('creates a config with the body as given and unwraps data', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: { id: 'c1' } }, { status: 201 }));
    const result = await client.createResearchConfig('l1', { name: 'n', query: 'q', min_relevance: 0.6 });
    expect(sent()).toMatchObject({ url: `${BASE}/research/configs`, method: 'POST' });
    expect(sent().body).toEqual({ name: 'n', query: 'q', min_relevance: 0.6 });
    expect(result).toEqual({ id: 'c1' });
  });

  it('patches a config', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: { id: 'c1' } }));
    await client.updateResearchConfig('l1', 'c1', { schedule_paused: true });
    expect(sent()).toMatchObject({ url: `${BASE}/research/configs/c1`, method: 'PATCH' });
    expect(sent().body).toEqual({ schedule_paused: true });
  });

  it('deletes a config without following redirects', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await client.deleteResearchConfig('l1', 'c1');
    expect(sent()).toMatchObject({ url: `${BASE}/research/configs/c1`, method: 'DELETE', redirect: 'manual' });
  });

  it('starts a run from a config id and reads a run back', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: { id: 'r1', status: 'queued' } }, { status: 202 }));
    await expect(client.startResearchRun('l1', 'c1')).resolves.toEqual({ id: 'r1', status: 'queued' });
    expect(sent()).toMatchObject({ url: `${BASE}/research/runs`, method: 'POST' });
    expect(sent().body).toEqual({ config_id: 'c1' });

    mockFetch.mockResolvedValue(jsonResponse({ data: { id: 'r1' } }));
    await client.getResearchRun('l1', 'r1');
    expect(sent()).toMatchObject({ url: `${BASE}/research/runs/r1`, method: 'GET' });
  });

  it('lists runs and proposals with the status filter', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ data: [], next_cursor: null }));
    await client.listResearchRuns('l1', { limit: 5 });
    expect(sent().url).toBe(`${BASE}/research/runs?limit=5`);
    await expect(client.listProposals('l1', { limit: 5, status: 'pending' })).resolves.toEqual({
      data: [],
      nextCursor: null,
    });
    expect(sent().url).toBe(`${BASE}/proposals?limit=5&status=pending`);
  });

  it('decides a proposal and returns the file with the proposal', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: { id: 'p1' }, file: { id: 'f1', file_name: 'a.md' } }));
    const result = await client.decideProposal('l1', 'p1', { decision: 'decline', reason: 'off topic' });
    expect(sent()).toMatchObject({ url: `${BASE}/proposals/p1`, method: 'POST' });
    expect(sent().body).toEqual({ decision: 'decline', reason: 'off topic' });
    expect(result.file).toEqual({ id: 'f1', file_name: 'a.md' });
  });

  it('reads config history with an optional limit', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ data: { entries: [] } }));
    await expect(client.getConfigHistory('l1', 20)).resolves.toEqual({ entries: [] });
    expect(sent().url).toBe(`${BASE}/config-history?limit=20`);
    await client.getConfigHistory('l1');
    expect(sent().url).toBe(`${BASE}/config-history`);
    await client.getConfigHistory('l1', 20, true);
    expect(sent().url).toBe(`${BASE}/config-history?limit=20&include=files`);
  });

  it('undoes a history row with a POST and returns the entry and notes', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ data: { event_id: 'e2' }, notes: ['n'] }));
    await expect(client.undoConfigChange('l1', 'e1')).resolves.toEqual({ data: { event_id: 'e2' }, notes: ['n'] });
    expect(sent()).toMatchObject({ url: `${BASE}/config-history/e1/undo`, method: 'POST' });
  });
});
