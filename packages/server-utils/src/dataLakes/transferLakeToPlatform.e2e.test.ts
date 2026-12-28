import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeType, PLATFORM_LAKES_SYSTEM_USER_ID } from '@bike4mind/common';
import {
  dataLakeAccessGrantRepository,
  dataLakeGrantOfferRepository,
  dataLakeOwnershipOfferRepository,
  dataLakeRepository,
  fabFileRepository,
  lakeConnectorClaimRepository,
  LakeMemorySourceCoverage,
  mongoose,
  orgGitHubLakeConnectionRepository,
  orgGoogleDriveConnectionRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { lakeConfigAuditDb } from './lakeConfigAuditDb';
import { createLedgerAppendSession } from '../memory/mementoLedgerMirror';
import { createRehomeLakeMemoryDeps } from './lakeMemoryRehomeDeps';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
vi.mock('../memory/mementoQueryEmbedding', () => ({
  embedMementoQuery: async () => ({ vector: [], model: '' }),
}));

const TAG = 'datalake:transfer';
const ADMIN = 'admin-1';
const OTHER = 'other-1';
const principal = { kind: 'lake' as const, id: TAG };
const actor = { userId: ADMIN, isAdmin: true };
let server: Awaited<ReturnType<typeof createMongoReplSet>>;
let lakeId: string;

const rehome = () => ({ ...createRehomeLakeMemoryDeps(), baseBackoffMs: 1, maxBackoffMs: 2, maxAttempts: 3 });
const adapters = (over: { rehome?: ReturnType<typeof rehome> } = {}) => ({
  db: {
    dataLakes: dataLakeRepository,
    users: userRepository,
    dataLakeAccessGrants: dataLakeAccessGrantRepository,
    grantOffers: dataLakeGrantOfferRepository,
    ownershipOffers: dataLakeOwnershipOfferRepository,
    fabFiles: fabFileRepository,
    orgGoogleDriveConnections: orgGoogleDriveConnectionRepository,
    orgGitHubLakeConnections: orgGitHubLakeConnectionRepository,
    lakeConnectorClaims: lakeConnectorClaimRepository,
    ...lakeConfigAuditDb,
  },
  rehome: over.rehome ?? rehome(),
  runAtomically: withTransaction,
});
const transfer = (input: { budgetUsd?: number } = {}, over: Parameters<typeof adapters>[0] = {}) =>
  dataLakeService.transferLakeToPlatform(actor, lakeId, input, adapters(over) as never);

const file = (name: string, userId: string, tags: string[]) =>
  fabFileRepository.create({
    userId,
    fileName: name,
    mimeType: 'text/plain',
    type: KnowledgeType.FILE,
    filePath: name,
    tags: tags.map(t => ({ name: t, strength: 1 })),
  } as never);
const writeFacts = async (facts: string[]) => {
  const session = await createLedgerAppendSession({ principal, ownerUserId: ADMIN, startedAt: new Date() });
  for (const fact of facts) {
    await session.append({ summary: fact, evidenceTier: 'engineering-proxy', sources: ['file-1'] });
  }
};
const lakeRow = () => mongoose.connection.db!.collection('datalakes').findOne({});
const grants = () => dataLakeAccessGrantRepository.listByLake(lakeId);
const roleOf = async (userId: string) => (await grants()).find(g => g.principalId === userId)?.role;
const eventOwners = async () => [
  ...new Set(
    (await mongoose.connection.db!.collection('memoryledgerevents').find({}).toArray()).map(r => r.ownerUserId)
  ),
];
const events = () => mongoose.models.LakeConfigChangeEvent;
const model = (name: string) => mongoose.models[name].collection;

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
  await Promise.all(Object.values(mongoose.models).map(m => m.collection.deleteMany({})));
  const lake = await dataLakeRepository.create({
    name: 'Transfer',
    slug: 'transfer',
    fileTagPrefix: 'transfer:',
    datalakeTag: TAG,
    createdByUserId: ADMIN,
    status: 'active',
    lakeMemoryEnabled: true,
    origin: 'curated',
    ownerKind: undefined,
  });
  lakeId = lake.id;
  await dataLakeAccessGrantRepository.upsertGrant({
    dataLakeId: lakeId,
    principalType: 'user',
    principalId: ADMIN,
    role: 'owner',
    grantedByUserId: ADMIN,
    expiresAt: null,
  });
  await dataLakeAccessGrantRepository.upsertGrant({
    dataLakeId: lakeId,
    principalType: 'user',
    principalId: 'reader-1',
    role: 'reader',
    grantedByUserId: ADMIN,
    expiresAt: null,
  });
  await file('meta.txt', ADMIN, [TAG]);
  await file('prefix.txt', ADMIN, ['transfer:notes']);
  await model('DataLakeResearchConfig').insertOne({ dataLakeId: lakeId, name: 'weekly' });
  await model('DataLakeProposal').insertOne({ dataLakeId: lakeId, status: 'pending' });
  await writeFacts(['The pump station runs at 40 psi', 'The valve is replaced every spring']);
  await LakeMemorySourceCoverage.create({
    dataLakeId: lakeId,
    fabFileId: 'file-1',
    ownerUserId: ADMIN,
    datalakeTag: TAG,
    generation: 'g1',
    fingerprint: 'a'.repeat(64),
    token: 't1',
    status: 'covered',
  });
});

describe('transferLakeToPlatform', () => {
  describe('the platform principal user', () => {
    afterEach(() => vi.restoreAllMocks());
    const principalRow = () => userRepository.findById(PLATFORM_LAKES_SYSTEM_USER_ID);

    it('creates the principal before the owner grant when it does not exist', async () => {
      const create = vi.spyOn(userRepository, 'findOrCreateByEmail');
      const grant = vi.spyOn(dataLakeAccessGrantRepository, 'upsertGrant');
      expect(await principalRow()).toBeNull();

      await transfer();

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][1]).toMatchObject({ _id: PLATFORM_LAKES_SYSTEM_USER_ID, isSystem: true });
      const ownerGrant = grant.mock.calls.findIndex(([g]) => g.principalId === PLATFORM_LAKES_SYSTEM_USER_ID);
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(grant.mock.invocationCallOrder[ownerGrant]);
      expect(await principalRow()).not.toBeNull();
    });

    it('does not create it again when it already exists', async () => {
      await transfer();
      const create = vi.spyOn(userRepository, 'findOrCreateByEmail');
      await transfer({ budgetUsd: 5 });
      expect(create).not.toHaveBeenCalled();
    });

    it('fails without writing a grant when platform lakes exist but the principal is missing', async () => {
      await mongoose.connection.db!.collection('datalakes').insertOne({ name: 'Other', ownerKind: 'platform' });
      const grant = vi.spyOn(dataLakeAccessGrantRepository, 'upsertGrant');

      await expect(transfer()).rejects.toThrow('The platform lakes system user is missing while platform lakes exist');

      expect(grant).not.toHaveBeenCalled();
      expect(await roleOf(PLATFORM_LAKES_SYSTEM_USER_ID)).toBeUndefined();
      expect((await lakeRow())?.ownerKind).toBeUndefined();
    });
  });

  it('moves ownership to the principal, demotes the admin and keeps everything else', async () => {
    const result = await transfer({ budgetUsd: 25 });
    expect(result.changed).toBe(true);

    const row = await lakeRow();
    expect(row?.ownerKind).toBe('platform');
    expect(row?.researchBudgetMonthlyUsd).toBe(25);
    expect(row?.releasedAt ?? null).toBeNull();
    expect(row?.status).toBe('active');
    expect(await roleOf(PLATFORM_LAKES_SYSTEM_USER_ID)).toBe('owner');
    expect(await roleOf(ADMIN)).toBe('curator');
    expect(await roleOf('reader-1')).toBe('reader');
    const after = await dataLakeService.loadActiveLakeGrants({ id: lakeId }, { db: adapters().db });
    expect(dataLakeService.resolveEffectiveOwnerIds({ createdByUserId: ADMIN, ownerKind: 'platform' }, after)).toEqual([
      PLATFORM_LAKES_SYSTEM_USER_ID,
    ]);

    expect(await model('DataLakeResearchConfig').countDocuments({ dataLakeId: lakeId })).toBe(1);
    expect(await model('DataLakeProposal').countDocuments({ dataLakeId: lakeId })).toBe(1);
    expect(await eventOwners()).toEqual([PLATFORM_LAKES_SYSTEM_USER_ID]);
    expect(await LakeMemorySourceCoverage.countDocuments({ ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID })).toBe(1);

    const audit = await events().find({ action: 'transfer-to-platform' }).lean();
    expect(audit).toHaveLength(1);
    expect(audit[0].changes.map((c: { field: string }) => c.field)).toEqual(
      expect.arrayContaining(['ownerKind', 'researchBudgetMonthlyUsd', 'effectiveOwnerUserId'])
    );
  });

  it('leaves the budget unset when none is given', async () => {
    await transfer();
    expect((await lakeRow())?.researchBudgetMonthlyUsd).toBeUndefined();
  });

  it('stamps the meta-tag on prefix-only members', async () => {
    await transfer();
    const prefixOnly = await mongoose.connection.db!.collection('fabfiles').findOne({ fileName: 'prefix.txt' });
    expect(prefixOnly?.tags).toEqual(expect.arrayContaining([{ name: TAG, strength: 1 }]));
    const meta = await mongoose.connection.db!.collection('fabfiles').findOne({ fileName: 'meta.txt' });
    expect(meta?.tags.filter((t: { name: string }) => t.name === TAG)).toHaveLength(1);
  });

  it("refuses another user's file and names it", async () => {
    await file('theirs.txt', OTHER, [TAG]);
    await expect(transfer()).rejects.toThrow(/theirs\.txt/);
    expect((await lakeRow())?.ownerKind).toBeUndefined();
  });

  it('refuses an organization lake, a connected lake and a lake with a pending connector', async () => {
    await mongoose.connection.db!.collection('datalakes').updateOne({}, { $set: { organizationId: 'org-1' } });
    await expect(transfer()).rejects.toThrow(/organization/i);
    await mongoose.connection.db!.collection('datalakes').updateOne({}, { $unset: { organizationId: '' } });

    await lakeConnectorClaimRepository.tryAcquire({ lakeId, kind: 'github', connectionId: 'conn-1' } as never);
    await expect(transfer()).rejects.toThrow(/connector/i);
    await lakeConnectorClaimRepository.releaseByConnectionId('conn-1');

    await mongoose.connection.db!.collection('datalakes').updateOne({}, { $set: { pendingConnector: 'github' } });
    await expect(transfer()).rejects.toThrow(/connector/i);
  });

  it('refuses a non-admin and an admin who is not the sole owner', async () => {
    await expect(
      dataLakeService.transferLakeToPlatform({ userId: ADMIN, isAdmin: false }, lakeId, {}, adapters() as never)
    ).rejects.toThrow(/platform admin/i);

    await dataLakeAccessGrantRepository.upsertGrant({
      dataLakeId: lakeId,
      principalType: 'user',
      principalId: OTHER,
      role: 'owner',
      grantedByUserId: ADMIN,
      expiresAt: null,
    });
    await expect(transfer()).rejects.toThrow(/sole owner/i);
    await expect(
      dataLakeService.transferLakeToPlatform({ userId: 'admin-2', isAdmin: true }, lakeId, {}, adapters() as never)
    ).rejects.toThrow(/sole owner/i);
  });

  it('cancels a pending ownership offer and keeps a reader grant offer', async () => {
    const expiresAt = new Date(Date.now() + 86_400_000);
    const ownership = await dataLakeOwnershipOfferRepository.create({
      dataLakeId: lakeId,
      organizationId: null,
      offeredByUserId: ADMIN,
      recipientUserId: OTHER,
      status: 'pending',
      expiresAt,
      resolvedAt: null,
      priorOwnerUserIds: [ADMIN],
      offeredVia: 'creator',
    } as never);
    const reader = await dataLakeGrantOfferRepository.create({
      dataLakeId: lakeId,
      offeredByUserId: ADMIN,
      recipientUserId: 'reader-2',
      role: 'reader',
      status: 'pending',
      expiresAt,
    } as never);
    await transfer();
    expect((await dataLakeOwnershipOfferRepository.findById(ownership.id))?.status).toBe('cancelled');
    expect((await dataLakeGrantOfferRepository.findById(reader.id))?.status).toBe('pending');
  });

  it('refuses the transfer when an owner is added after the eligibility check', async () => {
    const racing = adapters();
    const original = racing.db.fabFiles.findLiveDataLakeMembersNotOwnedBy.bind(racing.db.fabFiles);
    racing.db.fabFiles = Object.assign(Object.create(fabFileRepository), {
      findLiveDataLakeMembersNotOwnedBy: async (...args: Parameters<typeof original>) => {
        const result = await original(...args);
        await dataLakeAccessGrantRepository.upsertGrant({
          dataLakeId: lakeId,
          principalType: 'user',
          principalId: OTHER,
          role: 'owner',
          grantedByUserId: ADMIN,
          expiresAt: null,
        });
        return result;
      },
    });
    await expect(dataLakeService.transferLakeToPlatform(actor, lakeId, {}, racing as never)).rejects.toThrow(
      /sole owner/i
    );
    expect((await lakeRow())?.ownerKind).not.toBe('platform');
    expect(await roleOf(OTHER)).toBe('owner');
    expect(await roleOf(PLATFORM_LAKES_SYSTEM_USER_ID)).toBeUndefined();
  });

  it('finishes a partial transfer on retry', async () => {
    const failing = rehome();
    failing.coverage = {
      reassignOwner: async () => {
        throw new Error('simulated failure');
      },
    };
    await expect(transfer({}, { rehome: failing })).rejects.toThrow('simulated failure');
    expect((await lakeRow())?.ownerKind).toBe('platform');
    expect(await eventOwners()).toEqual([PLATFORM_LAKES_SYSTEM_USER_ID]);
    expect((await lakeRow())?.lakeMemoryRehomeAt ?? null).toBeNull();

    expect(await events().countDocuments({ action: 'transfer-to-platform' })).toBe(1);

    const retry = await transfer();
    expect(retry.changed).toBe(true);
    expect(await events().countDocuments({ action: 'transfer-to-platform' })).toBe(1);
    expect(await LakeMemorySourceCoverage.countDocuments({ ownerUserId: PLATFORM_LAKES_SYSTEM_USER_ID })).toBe(1);
    expect((await createRehomeLakeMemoryDeps().verifyChain(principal, PLATFORM_LAKES_SYSTEM_USER_ID)).ok).toBe(true);
  });

  it('completes a retry on a lake flagged platform even when another user later holds a file', async () => {
    await transfer();
    await file('later.txt', OTHER, [TAG]);
    await expect(transfer()).resolves.toMatchObject({ changed: false });
  });

  it('returns changed:false on a second full run and writes one audit row', async () => {
    await transfer({ budgetUsd: 5 });
    const again = await transfer({ budgetUsd: 5 });
    expect(again.changed).toBe(false);
    expect(await events().countDocuments({ action: 'transfer-to-platform' })).toBe(1);
  });
});
