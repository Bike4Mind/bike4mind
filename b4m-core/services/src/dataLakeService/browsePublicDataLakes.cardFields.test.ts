import { describe, it, expect, vi } from 'vitest';
import type { IDataLakeDocument } from '@bike4mind/common';
import { browsePublicDataLakes, DISCOVER_TRUSTED_SITES_PER_LAKE } from './browsePublicDataLakes';

const publicLake = (id: string, overrides: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id,
    slug: id,
    name: id,
    fileTagPrefix: `${id}:`,
    datalakeTag: `datalake:${id}`,
    createdByUserId: 'owner',
    status: 'active',
    isPublic: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-03-01T00:00:00Z'),
    ...overrides,
  }) as IDataLakeDocument;

const makeDb = ({ followOn = true, lakes = [publicLake('a'), publicLake('b'), publicLake('c')] } = {}) => ({
  dataLakes: {
    findPublicLakes: vi.fn().mockResolvedValue({ lakes, total: lakes.length }),
    findIdsCreatedBy: vi.fn().mockResolvedValue([]),
  },
  users: { findByIds: vi.fn().mockResolvedValue([]) },
  settings: {
    getSettingsValue: vi.fn(async (key: string) => (key === 'EnableLakeFollow' ? followOn : false)),
  },
  lakeFollows: {
    countByLakes: vi.fn().mockResolvedValue({ a: 5, b: 1 }),
    listLakeIdsForUser: vi.fn().mockResolvedValue(['b', 'elsewhere']),
  },
  researchConfigs: {
    listTrustedDomainsByLakes: vi.fn().mockResolvedValue({ a: ['one.org', 'two.org', 'three.org'] }),
  },
});

const actor = { userId: 'reader', isAdmin: false, userTags: [], organizationIds: [], entitlementKeys: [] };

describe('browsePublicDataLakes - Discover card fields', () => {
  it('adds follower counts and isFollowed from one batched count and one follow read', async () => {
    const db = makeDb();
    const { data } = await browsePublicDataLakes(actor, {}, { db } as never);

    expect(db.lakeFollows.countByLakes).toHaveBeenCalledTimes(1);
    expect(db.lakeFollows.countByLakes).toHaveBeenCalledWith(['a', 'b', 'c']);
    expect(db.lakeFollows.listLakeIdsForUser).toHaveBeenCalledTimes(1);
    expect(db.lakeFollows.listLakeIdsForUser).toHaveBeenCalledWith('reader');
    expect(data.map(l => [l.id, l.followerCount, l.isFollowed])).toEqual([
      ['a', 5, false],
      ['b', 1, true],
      ['c', 0, false],
    ]);
  });

  it('still returns the page, without the decoration fields, when the follow or trusted-site read fails', async () => {
    const db = makeDb();
    db.lakeFollows.countByLakes.mockRejectedValueOnce(new Error('down'));
    db.researchConfigs.listTrustedDomainsByLakes.mockRejectedValueOnce(new Error('down'));
    const { data } = await browsePublicDataLakes(actor, {}, { db } as never);

    expect(data.map(l => l.id)).toEqual(['a', 'b', 'c']);
    expect(data.every(l => l.followerCount === undefined && l.trustedSites === undefined)).toBe(true);
  });

  it('omits the follow fields and reads no follows while EnableLakeFollow is off', async () => {
    const db = makeDb({ followOn: false });
    const { data } = await browsePublicDataLakes(actor, {}, { db } as never);

    expect(db.lakeFollows.countByLakes).not.toHaveBeenCalled();
    expect(db.lakeFollows.listLakeIdsForUser).not.toHaveBeenCalled();
    for (const lake of data) {
      expect(lake).not.toHaveProperty('followerCount');
      expect(lake).not.toHaveProperty('isFollowed');
      expect(lake).not.toHaveProperty('trustedSites');
    }
    expect(db.researchConfigs.listTrustedDomainsByLakes).not.toHaveBeenCalled();
  });

  it('reads trusted sites in one batched call capped at 3 per lake', async () => {
    const db = makeDb();
    const { data } = await browsePublicDataLakes(actor, {}, { db } as never);

    expect(DISCOVER_TRUSTED_SITES_PER_LAKE).toBe(3);
    expect(db.researchConfigs.listTrustedDomainsByLakes).toHaveBeenCalledTimes(1);
    expect(db.researchConfigs.listTrustedDomainsByLakes).toHaveBeenCalledWith(['a', 'b', 'c'], 3);
    expect(data[0].trustedSites).toEqual(['one.org', 'two.org', 'three.org']);
    expect(data[1].trustedSites).toEqual([]);
  });

  it('dates a card by its last stats sync, falling back to its last write', async () => {
    const synced = new Date('2026-05-05T00:00:00Z');
    const db = makeDb({ lakes: [publicLake('a', { lastSyncAt: synced }), publicLake('b')] });
    const { data } = await browsePublicDataLakes(actor, {}, { db } as never);

    expect(data[0].lastUpdatedAt).toEqual(synced);
    expect(data[1].lastUpdatedAt).toEqual(new Date('2026-03-01T00:00:00Z'));
  });

  it('makes no follow or research read for an empty page', async () => {
    const db = makeDb({ lakes: [] });
    await browsePublicDataLakes(actor, {}, { db } as never);

    expect(db.lakeFollows.countByLakes).not.toHaveBeenCalled();
    expect(db.researchConfigs.listTrustedDomainsByLakes).not.toHaveBeenCalled();
  });
});
