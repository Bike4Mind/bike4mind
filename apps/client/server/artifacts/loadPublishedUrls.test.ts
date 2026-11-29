import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockFind } = vi.hoisted(() => ({ mockFind: vi.fn() }));

vi.mock('@bike4mind/database', () => ({ PublishedArtifact: { find: mockFind } }));
vi.mock('@server/services/publish', () => ({
  buildPublishUrlPath: (tier: string, scopeId: string, slug: string) => `/p/${tier}/${scopeId}/${slug}`,
}));
vi.mock('@server/services/publish/publishStoredArtifact', () => ({
  absolutePublishUrl: (path: string) => `https://app.example.com${path}`,
}));

import { loadPublishedUrls } from './loadPublishedUrls';

function stubPages(pages: unknown[]) {
  const lean = vi.fn().mockResolvedValue(pages);
  mockFind.mockReturnValue({ select: () => ({ lean }) });
}

describe('loadPublishedUrls', () => {
  beforeEach(() => vi.clearAllMocks());

  it('skips the query for an empty page', async () => {
    expect((await loadPublishedUrls('u1', [])).size).toBe(0);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('resolves every id in one query scoped to the caller', async () => {
    stubPages([{ slug: 'signup-flow', source: { artifactId: 'a1' } }]);

    const urls = await loadPublishedUrls('u1', ['a1', 'a2']);

    expect(urls.get('a1')).toBe('https://app.example.com/p/user/u1/signup-flow');
    expect(urls.has('a2')).toBe(false);
    expect(mockFind).toHaveBeenCalledTimes(1);
    expect(mockFind).toHaveBeenCalledWith({
      'source.artifactId': { $in: ['a1', 'a2'] },
      ownerId: 'u1',
      tier: 'user',
      scopeId: 'u1',
      deletedAt: null,
    });
  });
});
