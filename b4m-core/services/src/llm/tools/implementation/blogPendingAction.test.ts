import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUserDocument } from '@bike4mind/common';

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }));

import { canAskBlogConfirm, runBlogPendingAction } from './blogPendingAction';

const fetchMock = vi.fn();
const realFetch = globalThis.fetch;
vi.stubGlobal('fetch', fetchMock);
afterAll(() => vi.stubGlobal('fetch', realFetch));

const user = { blogIntegration: { apiKey: 'k', baseUrl: 'https://blog.example.com' } } as unknown as IUserDocument;
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
});

describe('runBlogPendingAction', () => {
  it('publishes the stored post with a status-only PUT', async () => {
    const result = await runBlogPendingAction(user, {
      tool: 'blog_publish',
      params: { postId: 'p1', title: 'Hello', preview: 'x', tags: ['a'] },
    });
    expect(fetchMock.mock.calls[0][0]).toBe('https://blog.example.com/api/posts/p1');
    expect(fetchMock.mock.calls[0][1].method).toBe('PUT');
    expect(sentBody()).toEqual({ status: 'published' });
    expect(result).toEqual({ message: 'Published "Hello"', url: 'https://blog.example.com/blog/post/p1' });
  });

  it('sends only the allowed edit fields', async () => {
    const result = await runBlogPendingAction(user, {
      tool: 'blog_edit',
      params: { postId: 'p1', content: 'c', tags: ['t'], baseUrl: 'https://evil.example', author: 'x', status: 'live' },
    });
    expect(fetchMock.mock.calls[0][0]).toBe('https://blog.example.com/api/posts/p1');
    expect(sentBody()).toEqual({ content: 'c', tags: ['t'] });
    expect(result).toEqual({ message: 'Blog post updated' });
  });

  it('passes a published status through on an edit', async () => {
    await runBlogPendingAction(user, { tool: 'blog_edit', params: { postId: 'p1', status: 'published' } });
    expect(sentBody()).toEqual({ status: 'published' });
  });

  it('encodes the post id in the path', async () => {
    await runBlogPendingAction(user, { tool: 'blog_publish', params: { postId: 'a/b' } });
    expect(fetchMock.mock.calls[0][0]).toBe('https://blog.example.com/api/posts/a%2Fb');
  });

  it.each([
    ['no blog integration', {} as IUserDocument, { tool: 'blog_publish', params: { postId: 'p1' } }],
    ['no post id', user, { tool: 'blog_publish', params: {} }],
    ['a tool that is not a blog action', user, { tool: 'create_issue', params: { postId: 'p1' } }],
  ])('throws with %s and sends nothing', async (_label, u, action) => {
    await expect(runBlogPendingAction(u, action)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws when the blog answers with an error', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 } as Response);
    await expect(runBlogPendingAction(user, { tool: 'blog_publish', params: { postId: 'p1' } })).rejects.toThrow(
      'Failed to update blog post: 500'
    );
  });
});

describe('canAskBlogConfirm', () => {
  const requestConfirmation = async () => {};
  it.each([
    [{ authOrigin: 'session', requestConfirmation }, true],
    [{ authOrigin: 'apiKey', requestConfirmation }, false],
    [{ authOrigin: 'internal', requestConfirmation }, false],
    [{ authOrigin: 'session' }, false],
    [{ authOrigin: 'session', requestConfirmation, slackDestination: { workspaceId: 'w' } }, false],
  ])('%o -> %s', (ctx, expected) => {
    expect(canAskBlogConfirm(ctx as never)).toBe(expected);
  });
});
