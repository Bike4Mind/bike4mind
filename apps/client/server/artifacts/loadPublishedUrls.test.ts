import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFind, mockSort } = vi.hoisted(() => ({ mockFind: vi.fn(), mockSort: vi.fn() }));

vi.mock('@bike4mind/database', () => ({ PublishedArtifact: { find: mockFind } }));
vi.mock('@bike4mind/server-utils/services/publish/paths', () => ({
  buildPublishUrlPath: (tier: string, scopeId: string, slug: string) => `/p/${tier}/${scopeId}/${slug}`,
}));
vi.mock('@server/services/publish/publishedPageUrl', () => ({
  absolutePublishUrl: (path: string) => `https://app.example.com${path}`,
  LATEST_PAGE_FIRST: { publishedAt: -1, _id: -1 },
}));

vi.mock('@server/services/publish/publicationControl', () => ({
  heldPublicationsFilter: async () => ({ $or: ['held'] }),
}));

import { loadPublishedUrls } from './loadPublishedUrls';

function stubPages(pages: unknown[]) {
  const lean = vi.fn().mockResolvedValue(pages);
  mockSort.mockReturnValue({ select: () => ({ lean }) });
  mockFind.mockReturnValue({ sort: mockSort });
}

describe('loadPublishedUrls', () => {
  beforeEach(() => vi.clearAllMocks());

  it('skips the query for an empty page', async () => {
    expect((await loadPublishedUrls('u1', [])).size).toBe(0);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('resolves every id in one query scoped to the caller', async () => {
    stubPages([{ tier: 'user', scopeId: 'u1', slug: 'signup-flow', source: { artifactId: 'a1' } }]);

    const urls = await loadPublishedUrls('u1', ['a1', 'a2']);

    expect(urls.get('a1')).toBe('https://app.example.com/p/user/u1/signup-flow');
    expect(urls.has('a2')).toBe(false);
    expect(mockFind).toHaveBeenCalledTimes(1);
    expect(mockFind).toHaveBeenCalledWith({
      'source.artifactId': { $in: ['a1', 'a2'] },
      ownerId: 'u1',
      deletedAt: null,
      $and: [
        { $or: ['held'] },
        {
          $or: [
            { tier: 'user', scopeId: 'u1' },
            { publishedAs: 'organization', previousAddresses: { $elemMatch: { tier: 'user', scopeId: 'u1' } } },
          ],
        },
      ],
    });
  });

  it('links an artifact whose page became an official post to the post', async () => {
    stubPages([{ tier: 'organization', scopeId: 'org1', slug: 'hello', source: { artifactId: 'a1' } }]);
    expect((await loadPublishedUrls('u1', ['a1'])).get('a1')).toBe('https://app.example.com/p/organization/org1/hello');
  });

  it('keeps the latest page when an artifact has several', async () => {
    stubPages([
      { tier: 'user', scopeId: 'u1', slug: 'newest', source: { artifactId: 'a1' } },
      { tier: 'user', scopeId: 'u1', slug: 'older', source: { artifactId: 'a1' } },
    ]);

    const urls = await loadPublishedUrls('u1', ['a1']);

    expect(urls.get('a1')).toBe('https://app.example.com/p/user/u1/newest');
    expect(mockSort).toHaveBeenCalledWith({ publishedAt: -1, _id: -1 });
  });
});
