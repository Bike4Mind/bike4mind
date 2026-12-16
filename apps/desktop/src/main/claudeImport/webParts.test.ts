import { AxiosError, AxiosHeaders } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatSession, ChatWebParts } from '@shared/chat';
import { WebPartsResolver, type WebPartsApi, type WebPartsDeps } from './webParts';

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
