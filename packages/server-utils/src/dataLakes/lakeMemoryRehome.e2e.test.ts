import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLakeMemoryFencedError, PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import { dataLakeRepository, LakeMemorySourceCoverage, memoryLedgerRepository, mongoose } from '@bike4mind/database';
import { memoryPrincipalKeyRepository } from '@bike4mind/database/models/ai/MemoryPrincipalKeyModel';
import { dataLakeService } from '@bike4mind/services';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { createLedgerAppendSession } from '../memory/mementoLedgerMirror';
import { recallLakeMemory } from '../memory/recallLakeMemory';
import { shredBelief } from '../memory/ledgerMemoryStore';
import { createRehomeLakeMemoryDeps } from './lakeMemoryRehomeDeps';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
vi.mock('../memory/mementoQueryEmbedding', () => ({
  embedMementoQuery: async () => ({ vector: [], model: '' }),
}));

const TAG = 'lake:rehome';
const CREATOR = 'creator-1';
const principal = { kind: 'lake' as const, id: TAG };
let server: Awaited<ReturnType<typeof createMongoReplSet>>;
let lakeId: string;

const fastDeps = () => ({ ...createRehomeLakeMemoryDeps(), baseBackoffMs: 1, maxBackoffMs: 2, maxAttempts: 3 });

const writeFacts = async (facts: string[], owner = CREATOR) => {
  const session = await createLedgerAppendSession({ principal, ownerUserId: owner, startedAt: new Date() });
  for (const fact of facts) {
    expect(await session.append({ summary: fact, evidenceTier: 'engineering-proxy', sources: ['file-1'] })).toBe(true);
  }
};
const owners = async () => [
  ...new Set(
    (await mongoose.connection.db!.collection('memoryledgerevents').find({}).toArray()).map(r => r.ownerUserId)
  ),
];

beforeAll(async () => {
  process.env.MEMORY_KEY_SECRET = 'fixture-memory-secret';
  server = await createMongoReplSet();
  await mongoose.connect(server.getUri());
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  delete process.env.MEMORY_KEY_SECRET;
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.models).map(model => model.collection.deleteMany({})));
  const lake = await dataLakeRepository.create({
    name: 'Rehome',
    slug: 'rehome',
    fileTagPrefix: 'rehome:',
    datalakeTag: TAG,
    createdByUserId: CREATOR,
    status: 'active',
    lakeMemoryEnabled: true,
    origin: 'curated',
    ownerKind: undefined,
  });
  lakeId = lake.id;
  await writeFacts(['The pump station runs at 40 psi', 'The valve is replaced every spring']);
  await LakeMemorySourceCoverage.create({
    dataLakeId: lakeId,
    fabFileId: 'file-1',
    ownerUserId: CREATOR,
    datalakeTag: TAG,
    generation: 'g1',
    fingerprint: 'a'.repeat(64),
    token: 't1',
    status: 'covered',
  });
});

describe('rehomeLakeMemoryToPrincipal', () => {
  it('moves the key, every event and the coverage rows, and the chain still verifies', async () => {
    const result = await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    expect(result).toEqual({ eventsMoved: 2, keysMoved: 1, coverageMoved: 1 });
    expect(await owners()).toEqual([PLATFORM_LAKES_SYSTEM_USER_ID]);
    expect((await memoryPrincipalKeyRepository.findKeyState('lake', TAG))?.dek).toBeTruthy();
    expect((await LakeMemorySourceCoverage.findOne({ datalakeTag: TAG }))?.ownerUserId).toBe(
      PLATFORM_LAKES_SYSTEM_USER_ID
    );
    const verdict = await createRehomeLakeMemoryDeps().verifyChain(principal, PLATFORM_LAKES_SYSTEM_USER_ID);
    expect(verdict.ok).toBe(true);
  });

  it('is a no-op the second time and releases both leases', async () => {
    await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    const again = await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    expect(again).toEqual({ eventsMoved: 0, keysMoved: 0, coverageMoved: 0 });
    const doc = await mongoose.connection.db!.collection('datalakes').findOne({});
    expect(doc?.lakeMemoryRehomeAt ?? null).toBeNull();
    expect(doc?.lakeMemoryExtractionAt ?? null).toBeNull();
  });

  it('moves a straggler under any other owner as well', async () => {
    await mongoose.connection
      .db!.collection('memoryledgerevents')
      .updateOne({ seq: 1 }, { $set: { ownerUserId: 'old-owner' } });
    await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    expect(await owners()).toEqual([PLATFORM_LAKES_SYSTEM_USER_ID]);
  });

  it('recall returns the beliefs written before the move', async () => {
    await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    const recalled = await recallLakeMemory({
      userId: 'someone',
      query: 'pump station psi',
      lakes: [{ datalakeTag: TAG, ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID }],
      k: 5,
      resolveReachableSources: async ids => new Set(ids),
      resolveMemberSources: async (_tag, ids) => new Set(ids),
    });
    expect(recalled.map(r => r.fact)).toContain('The pump station runs at 40 psi');
  });

  it('refuses a ledger append while the fence is held and accepts it after release', async () => {
    let appendDuringFence: unknown;
    await dataLakeService.withLakeMemoryFence(
      lakeId,
      async () => {
        appendDuringFence = await createLedgerAppendSession({
          principal,
          ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID,
          startedAt: new Date(),
        })
          .then(s =>
            s.append({ summary: 'A fact written mid-fence', evidenceTier: 'engineering-proxy', sources: ['file-1'] })
          )
          .catch(error => error);
        await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps(), {
          fenceHeld: true,
        });
      },
      fastDeps()
    );
    expect(isLakeMemoryFencedError(appendDuringFence)).toBe(true);
    await writeFacts(['A fact written after release'], PLATFORM_LAKES_SYSTEM_USER_ID);
    expect(await owners()).toEqual([PLATFORM_LAKES_SYSTEM_USER_ID]);
    expect(await memoryLedgerRepository.countOwnedBy('lake', TAG, PLATFORM_LAKES_SYSTEM_USER_ID)).toBe(3);
    expect((await createRehomeLakeMemoryDeps().verifyChain(principal, PLATFORM_LAKES_SYSTEM_USER_ID)).ok).toBe(true);
  });

  it('lets every shred through while the fence is held', async () => {
    const events = await memoryLedgerRepository.listChain('lake', TAG, CREATOR);
    const outcome = await dataLakeService.withLakeMemoryFence(
      lakeId,
      async () => ({
        subject: await memoryLedgerRepository.markSubjectShredded('lake', TAG, CREATOR, events[0].subject),
        source: await memoryLedgerRepository.markSourceShredded('lake', TAG, CREATOR, 'file-1'),
        chain: await memoryLedgerRepository.markShredded('lake', TAG, CREATOR),
      }),
      fastDeps()
    );
    expect(outcome.subject).toBe(1);
    expect(outcome.source).toBeGreaterThanOrEqual(1);
    expect(outcome.chain).toBeGreaterThanOrEqual(1);
  });

  it('waits out nothing but fails retryably when an extraction never releases', async () => {
    await dataLakeRepository.claimLakeMemoryExtraction(lakeId, new Date(), new Date(0));
    const error = await dataLakeService.withLakeMemoryFence(lakeId, async () => 'ran', fastDeps()).catch(e => e);
    expect(isLakeMemoryFencedError(error)).toBe(true);
    const doc = await mongoose.connection.db!.collection('datalakes').findOne({});
    expect(doc?.lakeMemoryRehomeAt ?? null).toBeNull();
  });
});

describe('lake shred scoping', () => {
  it('shreds lake facts even when the caller still holds the old owner', async () => {
    await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    expect(await memoryLedgerRepository.markSourceShredded('lake', TAG, CREATOR, 'file-1')).toBe(2);
    expect(await LakeMemorySourceCoverage.countDocuments({ datalakeTag: TAG })).toBe(0);
  });

  it('shreds one belief and the whole chain under a stale owner', async () => {
    await dataLakeService.rehomeLakeMemoryToPrincipal({ id: lakeId, datalakeTag: TAG }, fastDeps());
    const events = await memoryLedgerRepository.listChain('lake', TAG, CREATOR);
    expect(events).toHaveLength(2);
    expect(await shredBelief(memoryLedgerRepository, principal, CREATOR, events[0].subject)).toBe(1);
    expect(await memoryLedgerRepository.markShredded('lake', TAG, CREATOR)).toBe(2);
  });

  it('keeps a non-lake principal scoped to its owner', async () => {
    const user = { kind: 'user' as const, id: 'u1' };
    const session = await createLedgerAppendSession({ principal: user, ownerUserId: 'u1', startedAt: new Date() });
    await session.append({ summary: 'Likes tea', evidenceTier: 'engineering-proxy' });
    expect(await memoryLedgerRepository.listChain('user', 'u1', 'someone-else')).toHaveLength(0);
    expect(await memoryLedgerRepository.listChain('user', 'u1', 'u1')).toHaveLength(1);
  });
});
