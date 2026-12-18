import { beforeAll, afterAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import {
  LakeMemorySourceCoverage,
  lakeMemorySourceCoverageRepository as coverage,
} from './LakeMemorySourceCoverageModel';
import { dataLakeRepository, DataLakeModel } from './DataLakeModel';
import { memoryLedgerRepository } from './MemoryLedgerEventModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await LakeMemorySourceCoverage.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(async () => {
  await LakeMemorySourceCoverage.deleteMany({});
  await DataLakeModel.deleteMany({});
});
const input = (source = 'source') => ({
  dataLakeId: 'lake',
  fabFileId: source,
  ownerUserId: 'owner',
  datalakeTag: 'lake:test',
  generation: 'generation-1',
  fingerprint: 'a'.repeat(64),
});

describe('lake memory source coverage on standalone Mongo', () => {
  it('admits exactly one pending token for concurrent claims', async () => {
    const claims = await Promise.all([coverage.claim(input(), null), coverage.claim(input(), null)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await LakeMemorySourceCoverage.countDocuments({})).toBe(1);
  });
  it('updates one latest row and rejects stale completion and concurrent pending replacement', async () => {
    const first = (await coverage.claim(input(), null))!;
    expect(await coverage.claim({ ...input(), generation: 'generation-2' }, first.token)).toBeNull();
    expect(await coverage.complete('lake', 'source', first.token)).toBe(true);
    const second = (await coverage.claim({ ...input(), fingerprint: 'b'.repeat(64) }, first.token))!;
    expect(await coverage.complete('lake', 'source', first.token)).toBe(false);
    expect(await coverage.complete('lake', 'source', second.token)).toBe(true);
    expect(await LakeMemorySourceCoverage.countDocuments({})).toBe(1);
    expect((await coverage.find('lake', 'source'))?.fingerprint).toBe('b'.repeat(64));
  });
  it('keeps failed work retryable without permitting an old token to mark a new claim failed', async () => {
    const first = (await coverage.claim(input(), null))!;
    await coverage.fail('lake', 'source', first.token);
    const retry = (await coverage.claim(input(), first.token))!;
    await coverage.fail('lake', 'source', first.token);
    expect((await coverage.find('lake', 'source'))?.status).toBe('pending');
    expect(await coverage.owns('lake', 'source', retry.token)).toBe(true);
  });
  it('source shred deletes its coverage and fences the old pending completion', async () => {
    const first = (await coverage.claim(input(), null))!;
    await coverage.claim(input('other'), null);
    await memoryLedgerRepository.markSourceShredded('lake', 'lake:test', 'owner', 'source');
    expect(await coverage.complete('lake', 'source', first.token)).toBe(false);
    expect(await LakeMemorySourceCoverage.countDocuments({})).toBe(1);
  });
  it('whole-principal shred clears only that owner and lake coverage', async () => {
    await coverage.claim(input(), null);
    await coverage.claim({ ...input('other'), datalakeTag: 'lake:other' }, null);
    await memoryLedgerRepository.markShredded('lake', 'lake:test', 'owner');
    expect(await coverage.find('lake', 'source')).toBeNull();
    expect(await coverage.find('lake', 'other')).not.toBeNull();
  });
  it('does not let a late completion recreate a deleted receipt', async () => {
    const row = (await coverage.claim(input(), null))!;
    await LakeMemorySourceCoverage.deleteOne({ token: row.token });
    expect(await coverage.complete('lake', 'source', row.token)).toBe(false);
    expect(await LakeMemorySourceCoverage.countDocuments({})).toBe(0);
  });
  it('guards progress with the owned lease and purge stamp, then invalidates generation on purge', async () => {
    const lake = await dataLakeRepository.create({
      name: 'Memory',
      slug: 'memory',
      createdByUserId: 'owner',
      datalakeTag: 'lake:test',
      fileTagPrefix: 'memory:',
      status: 'active',
    });
    const claim = new Date('2026-01-02T00:00:00Z');
    expect(await dataLakeRepository.claimLakeMemoryExtraction(lake.id, claim, new Date('2026-01-01'))).toBe(true);
    const progress = { generation: 'generation-1', scopeKey: 'scope', passStartedAt: claim, cursor: 'cursor' };
    expect(await dataLakeRepository.setLakeMemoryProgressIfOwned(lake.id, new Date('2026-01-01'), null, progress)).toBe(
      false
    );
    expect(await dataLakeRepository.setLakeMemoryProgressIfOwned(lake.id, claim, null, progress)).toBe(true);
    await dataLakeRepository.stampLakeMemoryPurge(lake.id, new Date('2026-01-03'));
    expect(await dataLakeRepository.setLakeMemoryProgressIfOwned(lake.id, claim, null, progress)).toBe(false);
    const purged = await dataLakeRepository.findById(lake.id);
    expect(purged?.lakeMemoryCursor).toBeNull();
    expect(purged?.lakeMemoryPassStartedAt).toBeNull();
    expect(purged?.lakeMemoryCoverageGeneration).not.toBe('generation-1');
  });
});
