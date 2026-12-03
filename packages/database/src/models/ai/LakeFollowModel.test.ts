import { describe, it, expect, beforeEach } from 'vitest';
import { lakeFollowRepository as repo, LakeFollow } from './LakeFollowModel';
import { setupMongoTest } from '../../__test__/utils';

describe('LakeFollowRepository', () => {
  setupMongoTest();
  beforeEach(async () => {
    await LakeFollow.ensureIndexes();
  });

  it('follow is an idempotent upsert that keeps the first source', async () => {
    await repo.follow('u1', 'lake-1', 'migration');
    await repo.follow('u1', 'lake-1', 'user');
    const rows = await LakeFollow.find({}).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('migration');
  });

  it('unfollow removes the row and is a no-op when absent', async () => {
    await repo.follow('u1', 'lake-1', 'user');
    await repo.unfollow('u1', 'lake-1');
    await repo.unfollow('u1', 'lake-1');
    expect(await repo.listLakeIdsForUser('u1')).toEqual([]);
  });

  it('lists only the caller lake ids', async () => {
    await repo.follow('u1', 'lake-1', 'user');
    await repo.follow('u1', 'lake-2', 'user');
    await repo.follow('u2', 'lake-3', 'user');
    expect((await repo.listLakeIdsForUser('u1')).sort()).toEqual(['lake-1', 'lake-2']);
  });

  it('counts followers per lake and omits lakes with none', async () => {
    await repo.follow('u1', 'lake-1', 'user');
    await repo.follow('u2', 'lake-1', 'user');
    await repo.follow('u1', 'lake-2', 'user');
    expect(await repo.countByLakes(['lake-1', 'lake-2', 'lake-3'])).toEqual({ 'lake-1': 2, 'lake-2': 1 });
    expect(await repo.countByLakes([])).toEqual({});
  });

  it('deleteAllForUser removes only that user', async () => {
    await repo.follow('u1', 'lake-1', 'user');
    await repo.follow('u1', 'lake-2', 'user');
    await repo.follow('u2', 'lake-1', 'user');
    expect(await repo.deleteAllForUser('u1')).toBe(2);
    expect(await repo.listLakeIdsForUser('u2')).toEqual(['lake-1']);
  });

  it('enforces the unique (userId, dataLakeId) index', async () => {
    await LakeFollow.create({ userId: 'u1', dataLakeId: 'lake-1', source: 'user' });
    await expect(LakeFollow.create({ userId: 'u1', dataLakeId: 'lake-1', source: 'user' })).rejects.toThrow(/E11000/);
  });
});
