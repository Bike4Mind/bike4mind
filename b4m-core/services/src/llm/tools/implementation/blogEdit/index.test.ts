import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';

// The SSRF guard resolves DNS; default every host to a public IP. Individual tests override.
const dnsLookup = vi.fn<(...args: unknown[]) => Promise<{ address: string; family: number }[]>>(async () => [
  { address: '93.184.216.34', family: 4 },
]);
vi.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => dnsLookup(...args) }));

import { configureSecretsAtRest, encryptSecret, generateEncryptionKey } from '@bike4mind/utils/security';
import { blogEditTool } from './index';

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
    json: async () => ({ post: { status: 'published' } }),
    text: async () => '',
  }) as unknown as Response;

function user(baseUrl: string, apiKey = 'k'): IUserDocument {
  return { name: 'Tester', blogIntegration: { apiKey, baseUrl } } as unknown as IUserDocument;
}

function edit(baseUrl: string, apiKey?: string) {
  return blogEditTool
    .implementation({ user: user(baseUrl, apiKey) } as never, undefined)
    .toolFn({ postId: 'p1', status: 'draft' });
}

const KEY = generateEncryptionKey();

beforeEach(() => {
  configureSecretsAtRest(KEY);
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(okResponse());
  dnsLookup.mockReset();
  dnsLookup.mockImplementation(async () => [{ address: '93.184.216.34', family: 4 }]);
});

describe('blog_edit SSRF guard', () => {
  it('rejects a private/loopback baseUrl before any outbound request', async () => {
    await expect(edit('http://127.0.0.1')).rejects.toThrow(/Refusing to fetch/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a public host that resolves to a private IP', async () => {
    dnsLookup.mockImplementation(async () => [{ address: '10.0.0.5', family: 4 }]);
    await expect(edit('https://blog.internal.example')).rejects.toThrow(/Refusing to fetch/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not follow a redirect to an internal address (redirect:error surfaces as a fetch error)', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('unexpected redirect'));
    await expect(edit('https://blog.example.com')).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://blog.example.com/api/posts/p1',
      expect.objectContaining({ redirect: 'error' })
    );
  });

  it('unpublishes successfully against a normal https blog', async () => {
    const result = await edit('https://blog.example.com');
    expect(result).toContain('unpublished');
    expect(result).toContain('p1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://blog.example.com/api/posts/p1',
      expect.objectContaining({ method: 'PUT', redirect: 'error' })
    );
  });
});

describe('blog_edit stored API key', () => {
  const sentKey = () => fetchMock.mock.calls[0][1].headers['X-API-Key'];

  it('sends the decrypted key when the stored value is ciphertext', async () => {
    await edit('https://blog.example.com', encryptSecret('blog-key-plain', KEY));
    expect(fetchMock).toHaveBeenCalledWith(
      'https://blog.example.com/api/posts/p1',
      expect.objectContaining({ method: 'PUT' })
    );
    expect(sentKey()).toBe('blog-key-plain');
  });

  it('still sends a legacy plaintext key unchanged', async () => {
    await edit('https://blog.example.com', 'legacy-key');
    expect(sentKey()).toBe('legacy-key');
  });

  it.each([
    ['encrypted under another key', encryptSecret('blog-key-plain', generateEncryptionKey())],
    ['corrupt', encryptSecret('blog-key-plain', KEY).slice(0, -4)],
  ])('fails closed before any request when the stored key is %s', async (_label, stored) => {
    const err = await edit('https://blog.example.com', stored).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/could not be read/);
    expect((err as Error).message).not.toContain(stored);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('blog_edit asks before changing a post', () => {
  const requestConfirmation = vi.fn(async () => {});
  const logger = { warn: vi.fn() };
  const sessionCtx = () => ({
    user: user('https://blog.example.com'),
    authOrigin: 'session',
    requestConfirmation,
    logger,
  });
  const tool = (ctx: Record<string, unknown> = sessionCtx()) => blogEditTool.implementation(ctx as never, undefined);

  beforeEach(() => {
    requestConfirmation.mockReset();
    logger.warn.mockClear();
  });

  it('raises an Update card for a content edit and sends nothing', async () => {
    const result = await tool().toolFn({ postId: 'p1', content: 'New text', title: 'T' });
    expect(result).toContain('Update this blog post?');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestConfirmation).toHaveBeenCalledWith({
      tool: 'blog_edit',
      params: { postId: 'p1', content: 'New text', title: 'T' },
      ts: expect.any(Number),
    });
  });

  it('raises a card for status published and sends nothing', async () => {
    await tool().toolFn({ postId: 'p1', status: 'published' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ params: { postId: 'p1', status: 'published' } })
    );
  });

  it('unpublishes at once with no card, sending only the status', async () => {
    await tool().toolFn({ postId: 'a/b', status: 'draft' });
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe('https://blog.example.com/api/posts/a%2Fb');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: 'draft' });
  });

  it('raises a card when an unpublish also changes the text, and sends nothing', async () => {
    await tool().toolFn({ postId: 'p1', status: 'draft', content: 'x' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ params: { postId: 'p1', status: 'draft', content: 'x' } })
    );
  });

  it('refuses an unpublish with a text change in a run with no card, before any request', async () => {
    await expect(
      tool({ ...sessionCtx(), authOrigin: 'apiKey' }).toolFn({ postId: 'p1', status: 'draft', content: 'x' })
    ).rejects.toThrow(/needs the user to click Update/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a call with nothing to change, before any request or card', async () => {
    await expect(tool().toolFn({ postId: 'p1' })).rejects.toThrow(/at least one field/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it('says nothing changed when the card cannot be saved', async () => {
    requestConfirmation.mockRejectedValueOnce(new Error('db down'));
    const result = await tool().toolFn({ postId: 'p1', content: 'x' });
    expect(result).toContain('could not be shown');
    expect(logger.warn).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['an API key run', { authOrigin: 'apiKey' }],
    ['an internal run', { authOrigin: 'internal' }],
    ['a Slack turn', { slackDestination: { workspaceId: 'w', channelId: 'c', threadTs: 't' } }],
    ['a run with no card callback', { requestConfirmation: undefined }],
  ])('refuses a content edit in %s, before any request', async (_label, extra) => {
    await expect(tool({ ...sessionCtx(), ...extra }).toolFn({ postId: 'p1', content: 'x' })).rejects.toThrow(
      /needs the user to click Update/
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it.each(['Published', 'PUBLISHED', 'live'])('rejects status %s before any request or card', async status => {
    await expect(tool().toolFn({ postId: 'p1', status })).rejects.toThrow(/must be "draft" or "published"/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestConfirmation).not.toHaveBeenCalled();
  });

  it('offers draft and published in the schema', () => {
    const props = tool().toolSchema.parameters.properties as Record<string, { enum?: string[] }>;
    expect(props.status.enum).toEqual(['draft', 'published']);
  });
});
