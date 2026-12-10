import { describe, it, expect, beforeEach } from 'vitest';
import { lakeDigestClaimRepository as repo, LakeDigestClaim } from './LakeDigestClaimModel';
import { setupMongoTest } from '../../__test__/utils';

describe('LakeDigestClaimRepository', () => {
  setupMongoTest();
  beforeEach(async () => {
    await LakeDigestClaim.ensureIndexes();
  });

  it('claims a slot once and refuses the same key afterwards', async () => {
    expect(await repo.claim('u1', '2026-12-10')).toBe(true);
    expect(await repo.claim('u1', '2026-12-10')).toBe(false);
    expect(await LakeDigestClaim.countDocuments({})).toBe(1);
  });

  it('lets exactly one of many concurrent claims for one user and period win', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => repo.claim('u1', '2026-12-10')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await LakeDigestClaim.countDocuments({})).toBe(1);
  });

  it('keeps users and periods apart', async () => {
    expect(await repo.claim('u1', '2026-12-10')).toBe(true);
    expect(await repo.claim('u2', '2026-12-10')).toBe(true);
    expect(await repo.claim('u1', '2026-12-11')).toBe(true);
  });

  it('release frees the slot for a later claim', async () => {
    await repo.claim('u1', '2026-12-10');
    await repo.release('u1', '2026-12-10');
    expect(await repo.claim('u1', '2026-12-10')).toBe(true);
  });

  it('expires a claim seven days out', async () => {
    const before = Date.now();
    await repo.claim('u1', '2026-12-10');
    const row = await LakeDigestClaim.findOne({ userId: 'u1' }).lean();
    const days = (row!.expiresAt.getTime() - before) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
  });

  it('declares a TTL index on expiresAt', async () => {
    const indexes = await LakeDigestClaim.collection.indexes();
    expect(indexes.find(i => i.key.expiresAt === 1)?.expireAfterSeconds).toBe(0);
  });
});
