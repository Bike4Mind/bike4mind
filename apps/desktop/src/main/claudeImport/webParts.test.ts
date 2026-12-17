import { AxiosError, AxiosHeaders } from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatSession, ChatWebParts } from '@shared/chat';
import { IPC_CHANNELS } from '@shared/ipc';
import {
  FAILED_RETRY_MAX_MS,
  FAILED_RETRY_MS,
  WebPartsResolver,
  type WebPartsApi,
  type WebPartsDeps,
} from './webParts';

// index.ts reads the dialog module at import; registerWebParts uses none of it.
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => null }, dialog: {} }));

const AT = '2026-01-01T00:00:00.000Z';

function axiosError(status?: number): AxiosError {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(
    'request failed',
    status ? 'ERR_BAD_REQUEST' : 'ERR_NETWORK',
    config,
    undefined,
    status ? { status, statusText: '', headers: {}, config, data: null } : undefined
  );
}

function session(messages: ChatMessage[]): ChatSession {
  return {
    id: 's1',
    title: 'Web',
    model: 'm',
    createdAt: AT,
    updatedAt: AT,
    mode: 'chat',
    approvalMode: 'ask',
    reasoningEffort: 'default',
    importOrigin: { kind: 'b4m-web', sourceId: 'nb1', importedAt: AT, sourceUpdatedAt: AT },
    messages,
  } as ChatSession;
}

function setup(web: ChatWebParts, overrides: Partial<WebPartsDeps> & { get?: (url: string) => Promise<unknown> } = {}) {
  const message: ChatMessage = { id: 'bw-q1-r', role: 'assistant', content: '', createdAt: AT, web };
  const stored = session([message]);
  const get = vi.fn(overrides.get ?? (async () => ({})));
  const putWebParts = vi.fn(async (_id: string, _messageId: string, next: ChatWebParts) => {
    message.web = next;
    return stored;
  });
  const deps: WebPartsDeps = {
    api: () => ({ get: get as WebPartsApi['get'] }),
    fetchBytes: vi.fn(async () => ({ bytes: Buffer.from('img'), contentType: 'image/png' })),
    media: { save: vi.fn(async () => ({ url: 'b4m-media://media/s1/x.png', byteLength: 3 })) },
    store: { get: async () => stored, putWebParts },
    openExternal: vi.fn(),
    ...overrides,
  };
  return { resolver: new WebPartsResolver(deps), deps, get, putWebParts };
}

describe('WebPartsResolver', () => {
  it('signs and downloads generated images, and keeps the local copy', async () => {
    const { resolver, get, putWebParts } = setup(
      { questId: 'q1', media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] },
      { get: async () => ({ urls: { 'a.png': 'https://cdn.test/a.png?sig=1' } }) }
    );
    const result = await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledWith('/api/sessions/nb1/generated-media?keys=a.png');
    expect(result).toEqual({
      web: {
        questId: 'q1',
        media: [
          { key: 'a.png', kind: 'image', mimeType: 'image/png', mediaUrl: 'b4m-media://media/s1/x.png', byteLength: 3 },
        ],
      },
      failed: [],
      offline: false,
    });
    expect(JSON.stringify(putWebParts.mock.calls[0][2])).not.toContain('sig=1');
  });

  it('does nothing for an image already downloaded, so it shows offline', async () => {
    const { resolver, get, putWebParts } = setup({
      questId: 'q1',
      media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png', mediaUrl: 'b4m-media://media/s1/x.png' }],
    });
    await resolver.resolve('s1', 'bw-q1-r');
    expect(get).not.toHaveBeenCalled();
    expect(putWebParts).not.toHaveBeenCalled();
  });

  it('reports offline when the web cannot be reached, and nothing as failed', async () => {
    const { resolver } = setup(
      { questId: 'q1', media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] },
      {
        get: async () => {
          throw axiosError();
        },
      }
    );
    expect(await resolver.resolve('s1', 'bw-q1-r')).toMatchObject({ failed: [], offline: true });
  });

  it('reports offline while signed out', async () => {
    const { resolver } = setup({ questId: 'q1', files: [{ id: 'f1' }] }, { api: () => null });
    expect(await resolver.resolve('s1', 'bw-q1-r')).toMatchObject({ offline: true });
  });

  it('marks a key the signer refused as failed', async () => {
    const { resolver } = setup(
      { questId: 'q1', media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] },
      {
        get: async () => {
          throw axiosError(403);
        },
      }
    );
    expect(await resolver.resolve('s1', 'bw-q1-r')).toMatchObject({ failed: ['a.png'], offline: false });
  });

  it('names attached files and downloads attached images', async () => {
    const { resolver, get } = setup(
      { questId: 'q1', files: [{ id: 'f1' }, { id: 'f2' }, { id: 'f3' }] },
      {
        get: async () => [
          { id: 'f1', fileName: 'pricing.pdf', mimeType: 'application/pdf', fileSize: 219_000 },
          { _id: 'f2', fileName: 'board.png', mimeType: 'image/png', fileSize: 10, presignedUrl: 'https://s3.test/b' },
        ],
      }
    );
    const result = await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledWith('/api/quests/q1/files');
    expect(result.web?.files).toEqual([
      { id: 'f1', name: 'pricing.pdf', mimeType: 'application/pdf', byteSize: 219_000 },
      { id: 'f2', name: 'board.png', mimeType: 'image/png', byteSize: 10, mediaUrl: 'b4m-media://media/s1/x.png' },
      { id: 'f3', missing: true },
    ]);
  });

  it('marks every attached file missing on a 404 from the files route', async () => {
    const { resolver } = setup(
      { questId: 'q1', files: [{ id: 'f1' }] },
      {
        get: async () => {
          throw axiosError(404);
        },
      }
    );
    expect((await resolver.resolve('s1', 'bw-q1-r')).web?.files).toEqual([{ id: 'f1', missing: true }]);
  });

  it('shares one run between concurrent resolves of a message', async () => {
    const { resolver, get } = setup(
      { questId: 'q1', media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] },
      { get: async () => ({ urls: { 'a.png': 'https://cdn.test/a.png' } }) }
    );
    await Promise.all([resolver.resolve('s1', 'bw-q1-r'), resolver.resolve('s1', 'bw-q1-r')]);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('opens a generated file by a freshly signed URL', async () => {
    const { resolver, deps } = setup(
      { questId: 'q1', media: [{ key: 'tiers.xlsx', kind: 'file', mimeType: 'text/csv' }] },
      { get: async () => ({ urls: { 'tiers.xlsx': 'https://cdn.test/tiers.xlsx?sig=2' } }) }
    );
    expect(await resolver.open('s1', 'bw-q1-r', 'tiers.xlsx')).toBe(true);
    expect(deps.openExternal).toHaveBeenCalledWith('https://cdn.test/tiers.xlsx?sig=2');
    expect(await resolver.open('s1', 'bw-q1-r', 'unknown.xlsx')).toBe(false);
  });
});

describe('WebPartsResolver failure backoff', () => {
  const image: ChatWebParts = { questId: 'q1', media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] };

  function failing(status?: number) {
    let clock = 0;
    const tick = (ms: number) => {
      clock += ms;
    };
    const ctx = setup(image, {
      now: () => clock,
      get: async () => {
        throw axiosError(status);
      },
    });
    return { ...ctx, tick };
  }

  it('reports a failed image again on the next open without asking the web', async () => {
    const { resolver, get } = failing(500);
    expect(await resolver.resolve('s1', 'bw-q1-r')).toMatchObject({ failed: ['a.png'], offline: false });
    expect(await resolver.resolve('s1', 'bw-q1-r')).toMatchObject({ failed: ['a.png'], offline: false });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('asks again once the wait runs out, and waits twice as long after another failure', async () => {
    const { resolver, get, tick } = failing(500);
    await resolver.resolve('s1', 'bw-q1-r');
    tick(FAILED_RETRY_MS);
    await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledTimes(2);
    tick(FAILED_RETRY_MS);
    await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledTimes(2);
    tick(FAILED_RETRY_MS);
    await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('never waits longer than the cap', async () => {
    const { resolver, get, tick } = failing(500);
    for (let failures = 0; failures < 12; failures++) {
      await resolver.resolve('s1', 'bw-q1-r', { retry: true });
    }
    get.mockClear();
    tick(FAILED_RETRY_MAX_MS);
    await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('asks at once on Try again', async () => {
    const { resolver, get } = failing(500);
    await resolver.resolve('s1', 'bw-q1-r');
    await resolver.resolve('s1', 'bw-q1-r', { retry: true });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('does not hold back an item that failed only because the web was out of reach', async () => {
    const { resolver, get } = failing();
    expect(await resolver.resolve('s1', 'bw-q1-r')).toMatchObject({ failed: [], offline: true });
    await resolver.resolve('s1', 'bw-q1-r');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('forgets the failure once the item loads', async () => {
    let clock = 0;
    let fail = true;
    const { resolver, get, putWebParts } = setup(image, {
      now: () => clock,
      get: async () => {
        if (fail) throw axiosError(500);
        return { urls: { 'a.png': 'https://cdn.test/a.png' } };
      },
    });
    await resolver.resolve('s1', 'bw-q1-r');
    fail = false;
    clock += FAILED_RETRY_MS;
    expect((await resolver.resolve('s1', 'bw-q1-r')).failed).toEqual([]);
    expect(putWebParts).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('holds back only the failed item, and still fetches the others on the message', async () => {
    const clock = 0;
    const { resolver, get } = setup(
      { questId: 'q1', files: [{ id: 'f1' }], media: [{ key: 'a.png', kind: 'image', mimeType: 'image/png' }] },
      {
        now: () => clock,
        get: async (url: string) => {
          if (url.includes('generated-media')) throw axiosError(500);
          throw axiosError();
        },
      }
    );
    await resolver.resolve('s1', 'bw-q1-r');
    get.mockClear();
    const result = await resolver.resolve('s1', 'bw-q1-r');
    expect(get.mock.calls.map(([url]) => url)).toEqual(['/api/quests/q1/files']);
    expect(result).toMatchObject({ failed: ['a.png'], offline: true });
  });
});

describe('registerWebParts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function register() {
    const { registerWebParts } = await import('./index');
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const { deps } = setup({ questId: 'q1' });
    const resolver = registerWebParts(
      {
        handle: (channel: string, handler: (event: never, ...args: never[]) => unknown) =>
          void handlers.set(channel, handler as (...args: unknown[]) => unknown),
      },
      deps
    );
    const resolve = vi.spyOn(resolver, 'resolve').mockResolvedValue({ web: null, failed: [], offline: false });
    const open = vi.spyOn(resolver, 'open').mockResolvedValue(true);
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);
    return { resolve, open, call };
  }

  it('passes well-formed ids through, with Try again only when it is exactly true', async () => {
    const { resolve, call } = await register();
    await call(IPC_CHANNELS.claudeImportResolveWebParts, 'bw-nb1', 'bw-q1-r');
    await call(IPC_CHANNELS.claudeImportResolveWebParts, 'bw-nb1', 'bw-q1-r', true);
    await call(IPC_CHANNELS.claudeImportResolveWebParts, 'bw-nb1', 'bw-q1-r', 'true');
    expect(resolve.mock.calls).toEqual([
      ['bw-nb1', 'bw-q1-r', { retry: false }],
      ['bw-nb1', 'bw-q1-r', { retry: true }],
      ['bw-nb1', 'bw-q1-r', { retry: false }],
    ]);
  });

  it.each([
    ['a path', '../sessions/other'],
    ['a slash', 'bw-nb1/x'],
    ['an empty id', ''],
    ['an over-long id', 'a'.repeat(257)],
    ['a non-string', 42],
    ['a control character', 'bw-\u0000nb1'],
  ])('refuses %s as a session or message id', async (_label, bad) => {
    const { resolve, open, call } = await register();
    expect(await call(IPC_CHANNELS.claudeImportResolveWebParts, bad, 'bw-q1-r')).toEqual({
      web: null,
      failed: [],
      offline: false,
    });
    expect(await call(IPC_CHANNELS.claudeImportResolveWebParts, 'bw-nb1', bad)).toEqual({
      web: null,
      failed: [],
      offline: false,
    });
    expect(await call(IPC_CHANNELS.claudeImportOpenWebPart, bad, 'bw-q1-r', 'a.png')).toBe(false);
    expect(await call(IPC_CHANNELS.claudeImportOpenWebPart, 'bw-nb1', bad, 'a.png')).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ['a path', '../a.png'],
    ['a dot segment', '..'],
    ['a backslash', 'a\\b.png'],
    ['a control character', 'a\u0007.png'],
  ])('refuses %s as the part to open', async (_label, ref) => {
    const { open, call } = await register();
    expect(await call(IPC_CHANNELS.claudeImportOpenWebPart, 'bw-nb1', 'bw-q1-r', ref)).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens a generated key or a file id', async () => {
    const { open, call } = await register();
    expect(await call(IPC_CHANNELS.claudeImportOpenWebPart, 'bw-nb1', 'bw-q1-r', 'tiers.xlsx')).toBe(true);
    expect(open).toHaveBeenCalledWith('bw-nb1', 'bw-q1-r', 'tiers.xlsx');
  });
});
