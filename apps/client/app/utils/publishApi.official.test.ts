import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
vi.mock('axios', async importOriginal => {
  const actual = await importOriginal<typeof import('axios')>();
  return { ...actual, default: { ...actual.default, put: vi.fn().mockResolvedValue({}) } };
});

import { api } from '@client/app/contexts/ApiContext';
import { artifactBundlePublisher, fabFilePublisher, replyPublisher } from './publishApi';

const post = vi.mocked(api.post);
const OFFICIAL = { tier: 'organization', scopeId: 'org-1', publishedAs: 'organization', visibility: 'public' };

describe('publishing as an organization', () => {
  beforeEach(() => {
    post.mockReset().mockResolvedValue({ data: { draftId: 'd', uploadUrls: [], publicId: 'p', url: '/p/x' } });
  });

  it.each([
    ['reply', () => replyPublisher({ reply: { sessionId: 's', messageId: 'm' } })],
    ['file', () => fabFilePublisher({ file: { fabFileId: 'f' } })],
  ] as const)('sends the organization with a %s', async (_kind, publisher) => {
    await publisher()('public', { mode: 'new', officialOrgId: 'org-1' });
    expect(post.mock.calls[0][1]).toMatchObject(OFFICIAL);
  });

  it('sends the organization with an artifact and keeps its derived address, so publishing again adds a version', async () => {
    const publish = artifactBundlePublisher({
      artifactId: 'a1',
      type: 'html',
      title: 'My post',
      content: '<p>Hi</p>',
      userId: 'me',
    });
    await publish('public', { mode: 'new', existingSlug: 'my-personal-page', officialOrgId: 'org-1' }).catch(() => {});
    await publish('public', { mode: 'new', officialOrgId: 'org-1' }).catch(() => {});
    const uploads = post.mock.calls.filter(([url]) => String(url).endsWith('/upload-url')).map(([, body]) => body);
    expect(uploads).toHaveLength(2);
    expect(uploads[0]).toMatchObject(OFFICIAL);
    expect(uploads[0]).not.toMatchObject({ slug: 'my-personal-page' });
    expect((uploads[0] as { slug: string }).slug).toBe((uploads[1] as { slug: string }).slug);
  });

  it('sends no publisher for an ordinary page', async () => {
    await replyPublisher({ reply: { sessionId: 's', messageId: 'm' } })('public', { mode: 'new' });
    expect(post.mock.calls[0][1]).not.toHaveProperty('publishedAs');
  });
});
