import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExploreEvents } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({ distinct: vi.fn(), find: vi.fn(), logEventSafe: vi.fn() }));
vi.mock('@bike4mind/database/models/content/PublishedArtifactModel', () => ({
  PublishedArtifact: {
    distinct: mocks.distinct,
    find: (filter: unknown) => ({ select: () => ({ lean: () => mocks.find(filter) }) }),
  },
}));
vi.mock('../../utils/analyticsLog', () => ({ logEventSafe: mocks.logEventSafe }));

import { trackExploreListingHandover } from './exploreListingLog';

const logger = { info: vi.fn(), warn: vi.fn() };

beforeEach(() => vi.clearAllMocks());

describe('trackExploreListingHandover', () => {
  it('logs each listed page that changed owner, against the new owner', async () => {
    mocks.distinct.mockResolvedValue(['a', 'b']);
    mocks.find.mockResolvedValue([{ publicId: 'a', ownerId: 'successor' }]);

    const record = await trackExploreListingHandover('ABC', 'Member', logger);
    expect(mocks.logEventSafe).not.toHaveBeenCalled();
    await record();

    expect(mocks.distinct).toHaveBeenCalledWith('publicId', {
      tier: 'organization',
      scopeId: 'abc',
      ownerId: 'member',
      listedInExplore: true,
      deletedAt: null,
    });
    expect(mocks.find).toHaveBeenCalledWith({ publicId: { $in: ['a', 'b'] }, ownerId: { $ne: 'member' } });
    expect(mocks.logEventSafe.mock.calls).toEqual([
      [
        {
          type: ExploreEvents.EXPLORE_LISTING_CHANGED,
          userId: 'successor',
          metadata: { publicId: 'a', change: 'removed', reason: 'owner_changed' },
        },
      ],
    ]);
  });

  it('reads nothing more when the member had no listed pages', async () => {
    mocks.distinct.mockResolvedValue([]);
    await (
      await trackExploreListingHandover('org', 'member', logger)
    )();
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it('never stops the departure when a read fails', async () => {
    mocks.distinct.mockRejectedValueOnce(new Error('down'));
    await expect((await trackExploreListingHandover('org', 'member', logger))()).resolves.toBeUndefined();

    mocks.distinct.mockResolvedValue(['a']);
    mocks.find.mockRejectedValue(new Error('down'));
    await expect((await trackExploreListingHandover('org', 'member', logger))()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});
