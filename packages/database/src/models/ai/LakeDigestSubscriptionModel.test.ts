import { describe, it, expect, beforeEach } from 'vitest';
import { lakeDigestSubscriptionRepository as repo, LakeDigestSubscription } from './LakeDigestSubscriptionModel';
import { setupMongoTest } from '../../__test__/utils';

describe('LakeDigestSubscriptionRepository', () => {
  setupMongoTest();
  beforeEach(async () => {
    await LakeDigestSubscription.ensureIndexes();
  });

  it('subscribe creates a daily row starting at now with no processed time', async () => {
    const now = new Date('2026-12-01T10:00:00Z');
    const row = await repo.subscribe('u1', 'lake-1', now);
    expect(row.cadence).toBe('daily');
    expect(row.coveredThrough).toEqual(now);
    expect(row.lastProcessedAt).toBeNull();
  });

  it('subscribe is idempotent and does not reset coveredThrough', async () => {
    const first = new Date('2026-12-01T10:00:00Z');
    await repo.subscribe('u1', 'lake-1', first);
    await LakeDigestSubscription.updateOne({ userId: 'u1' }, { coveredThrough: new Date('2026-12-05T10:00:00Z') });
    const again = await repo.subscribe('u1', 'lake-1', new Date('2026-12-09T10:00:00Z'));
    expect(await LakeDigestSubscription.countDocuments({})).toBe(1);
    expect(again.coveredThrough).toEqual(new Date('2026-12-05T10:00:00Z'));
  });

  it('subscribe with a cadence creates a weekly row', async () => {
    const row = await repo.subscribe('u1', 'lake-1', new Date('2026-12-01T10:00:00Z'), 'weekly');
    expect(row.cadence).toBe('weekly');
  });

  it('subscribe switches cadence without moving coveredThrough', async () => {
    await repo.subscribe('u1', 'lake-1', new Date('2026-12-01T10:00:00Z'));
    await LakeDigestSubscription.updateOne({ userId: 'u1' }, { coveredThrough: new Date('2026-12-05T10:00:00Z') });
    const weekly = await repo.subscribe('u1', 'lake-1', new Date('2026-12-09T10:00:00Z'), 'weekly');
    expect(weekly.cadence).toBe('weekly');
    expect(weekly.coveredThrough).toEqual(new Date('2026-12-05T10:00:00Z'));
    const daily = await repo.subscribe('u1', 'lake-1', new Date('2026-12-10T10:00:00Z'), 'daily');
    expect(daily.cadence).toBe('daily');
    expect(daily.coveredThrough).toEqual(new Date('2026-12-05T10:00:00Z'));
  });

  it('subscribe rejects a cadence outside the enum', async () => {
    await expect(repo.subscribe('u1', 'lake-1', new Date('2026-12-01T10:00:00Z'), 'bogus' as never)).rejects.toThrow();
  });

  it('subscribe without a cadence leaves a weekly row weekly', async () => {
    await repo.subscribe('u1', 'lake-1', new Date('2026-12-01T10:00:00Z'), 'weekly');
    const again = await repo.subscribe('u1', 'lake-1', new Date('2026-12-09T10:00:00Z'));
    expect(again.cadence).toBe('weekly');
  });

  it('keeps (userId, dataLakeId) unique at the index', async () => {
    await LakeDigestSubscription.create({
      userId: 'u1',
      dataLakeId: 'lake-1',
      cadence: 'daily',
      coveredThrough: new Date(),
    });
    await expect(
      LakeDigestSubscription.create({
        userId: 'u1',
        dataLakeId: 'lake-1',
        cadence: 'daily',
        coveredThrough: new Date(),
      })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('unsubscribe removes only that row and is a no-op when absent', async () => {
    await repo.subscribe('u1', 'lake-1', new Date());
    await repo.subscribe('u1', 'lake-2', new Date());
    await repo.unsubscribe('u1', 'lake-1');
    await repo.unsubscribe('u1', 'lake-1');
    expect((await repo.listByUser('u1')).map(r => r.dataLakeId)).toEqual(['lake-2']);
  });

  it('lists only the caller rows', async () => {
    await repo.subscribe('u1', 'lake-1', new Date());
    await repo.subscribe('u2', 'lake-2', new Date());
    expect((await repo.listByUser('u1')).map(r => r.dataLakeId)).toEqual(['lake-1']);
  });

  it('deleteAllForUser and deleteAllForLake remove only their own rows and report the count', async () => {
    await repo.subscribe('u1', 'lake-1', new Date());
    await repo.subscribe('u1', 'lake-2', new Date());
    await repo.subscribe('u2', 'lake-1', new Date());
    expect(await repo.deleteAllForUser('u1')).toBe(2);
    expect((await repo.listByUser('u2')).map(r => r.dataLakeId)).toEqual(['lake-1']);
    await repo.subscribe('u3', 'lake-1', new Date());
    await repo.subscribe('u3', 'lake-9', new Date());
    expect(await repo.deleteAllForLake('lake-1')).toBe(2);
    expect((await repo.listByUser('u3')).map(r => r.dataLakeId)).toEqual(['lake-9']);
  });

  it('listAll returns every row', async () => {
    await repo.subscribe('u1', 'lake-1', new Date());
    await repo.subscribe('u2', 'lake-2', new Date());
    expect((await repo.listAll()).map(r => r.userId).sort()).toEqual(['u1', 'u2']);
  });

  it('recordProcessed stamps lastProcessedAt and moves coveredThrough forward only', async () => {
    await repo.subscribe('u1', 'lake-1', new Date('2026-12-01T10:00:00Z'));
    const stamp = new Date('2026-12-10T13:00:00Z');

    await repo.recordProcessed('u1', 'lake-1', stamp, new Date('2026-12-10T12:55:00Z'));
    let [row] = await repo.listByUser('u1');
    expect(row.lastProcessedAt).toEqual(stamp);
    expect(row.coveredThrough).toEqual(new Date('2026-12-10T12:55:00Z'));

    await repo.recordProcessed('u1', 'lake-1', stamp, new Date('2026-12-09T12:55:00Z'));
    [row] = await repo.listByUser('u1');
    expect(row.coveredThrough).toEqual(new Date('2026-12-10T12:55:00Z'));
  });

  it('recordProcessed without coveredThrough leaves it unchanged', async () => {
    const start = new Date('2026-12-01T10:00:00Z');
    await repo.subscribe('u1', 'lake-1', start);
    await repo.recordProcessed('u1', 'lake-1', new Date('2026-12-10T13:00:00Z'));
    const [row] = await repo.listByUser('u1');
    expect(row.coveredThrough).toEqual(start);
    expect(row.lastProcessedAt).toEqual(new Date('2026-12-10T13:00:00Z'));
  });
});
