import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';

// The SSRF guard resolves DNS; default every host to a public IP. Individual tests override.
const dnsLookup = vi.fn<(...args: unknown[]) => Promise<{ address: string; family: number }[]>>(async () => [
  { address: '93.184.216.34', family: 4 },
]);
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => dnsLookup(...args) }));

import { configureSecretsAtRest, encryptSecret, generateEncryptionKey } from '@bike4mind/utils/security';
import { blogPublishTool } from './index';

const fetchMock = vi.fn();
const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', fetchMock);
afterAll(() => {
  configureSecretsAtRest(undefined);
  vi.stubGlobal('fetch', realFetch);
});

const okResponse = () =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ post: { postId: 'abc123', title: 'T', status: 'published', createdAt: 0, updatedAt: 0 } }),
    text: async () => '',
  }) as unknown as Response;

function user(baseUrl: string, apiKey = 'k'): IUserDocument {
  return { name: 'Tester', blogIntegration: { apiKey, baseUrl } } as unknown as IUserDocument;
}

function publish(baseUrl: string, apiKey?: string) {
  return blogPublishTool
    .implementation({ user: user(baseUrl, apiKey) } as never, undefined)
    .toolFn({ title: 'Hello', content: 'World' });
}

const KEY = generateEncryptionKey();

beforeEach(() => {
  configureSecretsAtRest(KEY);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okResponse());
  dnsLookup.mockReset();
  dnsLookup.mockImplementation(async () => [{ address: '93.184.216.34', family: 4 }]);
});

describe('blog_publish SSRF guard', () => {
  it('rejects a private/loopback baseUrl before any outbound request', async () => {
    await expect(publish('http://localhost')).rejects.toThrow(/Refusing to fetch/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a public host that resolves to a private IP', async () => {
    dnsLookup.mockImplementation(async () => [{ address: '169.254.169.254', family: 4 }]);
    await expect(publish('https://blog.internal.example')).rejects.toThrow(/Refusing to fetch/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to an internal address (redirect:error surfaces as a fetch error)', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('unexpected redirect'));
    await expect(publish('https://blog.example.com')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://blog.example.com/api/posts',
      expect.objectContaining({ redirect: 'error' })
    );
  });

  it('saves a draft successfully to a normal https blog', async () => {
    const result = await publish('https://blog.example.com');
    expect(result).toContain('saved as a draft');
    expect(result).toContain('abc123');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://blog.example.com/api/posts',
      expect.objectContaining({ method: 'POST', redirect: 'error' })
    );
  });
});

describe('blog_publish stored API key', () => {
  const sentKey = () => fetchMock.mock.calls[0][1].headers['X-API-Key'];

  it('sends the decrypted key when the stored value is ciphertext', async () => {
    await publish('https://blog.example.com', encryptSecret('blog-key-plain', KEY));
    expect(fetchMock).toHaveBeenCalledWith(
      'https://blog.example.com/api/posts',
      expect.objectContaining({ method: 'POST' })
    );
    expect(sentKey()).toBe('blog-key-plain');
  });

  it('still sends a legacy plaintext key unchanged', async () => {
    await publish('https://blog.example.com', 'legacy-key');
    expect(sentKey()).toBe('legacy-key');
  });

  it.each([
    ['encrypted under another key', encryptSecret('blog-key-plain', generateEncryptionKey())],
    ['corrupt', encryptSecret('blog-key-plain', KEY).slice(0, -4)],
  ])('fails closed before any request when the stored key is %s', async (_label, stored) => {
    const err = await publish('https://blog.example.com', stored).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/could not be read/);
    expect((err as Error).message).not.toContain(stored);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('blog_publish saves drafts only', () => {
  it('sends status draft even when asked to publish', async () => {
    await blogPublishTool
      .implementation({ user: user('https://blog.example.com') } as never, undefined)
      .toolFn({ title: 'Hello', content: 'World', status: 'published' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).status).toBe('draft');
  });

  it('does not offer a status input', () => {
    const { toolSchema } = blogPublishTool.implementation(
      { user: user('https://blog.example.com') } as never,
      undefined
    );
    expect(toolSchema.parameters.properties).not.toHaveProperty('status');
  });
});

describe('blog_publish publish card', () => {
  const requestConfirmation = vi.fn(async () => {});
  const logger = { warn: vi.fn() };
  const sessionCtx = () => ({
    user: user('https://blog.example.com'),
    authOrigin: 'session',
    requestConfirmation,
    logger,
  });
  const run = (ctx: Record<string, unknown>) =>
    blogPublishTool.implementation(ctx as never, undefined).toolFn({ title: 'Hello', content: 'World', tags: ['a'] });

  beforeEach(() => {
    requestConfirmation.mockReset();
    requestConfirmation.mockResolvedValue(undefined);
  });

  it('saves a draft, then raises a Publish card for that post', async () => {
    const result = await run(sessionCtx());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).status).toBe('draft');
    expect(requestConfirmation).toHaveBeenCalledTimes(1);
    expect(requestConfirmation).toHaveBeenCalledWith({
      tool: 'blog_publish',
      params: { postId: 'abc123', title: 'Hello', preview: 'World', tags: ['a'] },
      ts: expect.any(Number),
    });
    expect(result).toContain('Publish this post?');
  });

  it('stores one character past the card cap so a long post shows the cut note', async () => {
    await blogPublishTool
      .implementation(sessionCtx() as never, undefined)
      .toolFn({ title: 'Hello', content: 'x'.repeat(2000) });
    expect(requestConfirmation.mock.calls[0][0].params.preview).toHaveLength(501);
  });

  it.each([
    ['an API key run', { authOrigin: 'apiKey' }],
    ['an internal run', { authOrigin: 'internal' }],
    ['a Slack turn', { slackDestination: { workspaceId: 'w', channelId: 'c', threadTs: 't' } }],
    ['a run with no card callback', { requestConfirmation: undefined }],
  ])('saves a draft only, with no card, in %s', async (_label, extra) => {
    const result = await run({ ...sessionCtx(), ...extra });
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(result).toContain('It is not published yet');
  });

  it('falls back to the draft reply when the card cannot be saved', async () => {
    requestConfirmation.mockRejectedValueOnce(new Error('db down'));
    const result = await run(sessionCtx());
    expect(result).toContain('It is not published yet');
    expect(logger.warn).toHaveBeenCalled();
  });
});
