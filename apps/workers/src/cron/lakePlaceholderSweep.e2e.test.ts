import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import {
  dataLakeRepository,
  DataLakeModel,
  FabFile,
  LakeConnectorClaim,
  LakeConfigChangeEventModel,
  OrgGitHubLakeConnection,
} from '@bike4mind/database';
import { GITHUB_LAKE_PLACEHOLDER_NAME } from '@bike4mind/common';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { runLakePlaceholderSweep, MAX_ARCHIVES_PER_RUN } from './lakePlaceholderSweep';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;

const NOW = new Date('2026-12-06T12:00:00Z');
const day = 24 * 60 * 60 * 1000;
const OLD = new Date(NOW.getTime() - 8 * day);
const deps = { now: () => NOW };

async function seedLake(slug: string, fields: Record<string, unknown> = {}, updatedAt = OLD) {
  const doc = await DataLakeModel.create({
    name: GITHUB_LAKE_PLACEHOLDER_NAME,
    slug,
    datalakeTag: `datalake:${slug}`,
    fileTagPrefix: `gh-${slug}:`,
    createdByUserId: 'owner-1',
    origin: 'connector-fed',
    status: 'draft',
    pendingConnector: 'github',
    ...fields,
  });
  await DataLakeModel.collection.updateOne({ _id: doc._id }, { $set: { updatedAt } });
  return String(doc._id);
}

const statusOf = async (id: string) => (await DataLakeModel.findById(id))?.status;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('runLakePlaceholderSweep', () => {
  it('archives a matching placeholder, auditing it as a system change', async () => {
    const id = await seedLake('abandoned');

    const result = await runLakePlaceholderSweep(deps);

    expect(result).toEqual({ found: 1, archived: 1, skipped: 0, failed: 0 });
    expect(await statusOf(id)).toBe('archived');
    const events = await LakeConfigChangeEventModel.find({ dataLakeId: id }).lean();
    expect(events.map(e => [e.action, e.principalKind, e.principalId])).toEqual([['archive', 'system', 'system']]);
  });

  it('skips a lake that has files', async () => {
    const id = await seedLake('with-files');
    await FabFile.collection.insertOne({
      userId: 'owner-1',
      fileName: 'a.txt',
      fileSize: 1,
      tags: [{ name: 'gh-with-files:readme' }, { name: 'datalake:with-files' }],
      deletedAt: null,
      archivedAt: null,
    });

    const result = await runLakePlaceholderSweep(deps);

    expect(result).toMatchObject({ found: 1, archived: 0, skipped: 1 });
    expect(await statusOf(id)).toBe('draft');
  });

  it('skips a lake bound to a connector', async () => {
    const id = await seedLake('bound');
    await OrgGitHubLakeConnection.collection.insertOne({ targetDataLakeId: id, organizationId: 'org-1' });

    const result = await runLakePlaceholderSweep(deps);

    expect(result).toMatchObject({ archived: 0, skipped: 1 });
    expect(await statusOf(id)).toBe('draft');
  });

  it('skips a lake with a connect claim in flight', async () => {
    const id = await seedLake('claimed');
    await LakeConnectorClaim.collection.insertOne({
      lakeId: id,
      kind: 'github',
      connectionId: new mongoose.Types.ObjectId().toString(),
      claimedAt: new Date(),
    });

    const result = await runLakePlaceholderSweep(deps);

    expect(result).toMatchObject({ archived: 0, skipped: 1 });
    expect(await statusOf(id)).toBe('draft');
  });

  it.each([
    ['renamed', { name: 'My lake' }, OLD],
    ['updated within the window (also what a reuse by a connect looks like)', {}, new Date(NOW.getTime() - 6 * day)],
    ['not a draft', { status: 'active' }, OLD],
    ['no longer waiting on a connector', { pendingConnector: undefined }, OLD],
  ])('never archives a lake that is %s', async (_label, fields, updatedAt) => {
    const id = await seedLake('near-miss', fields, updatedAt);
    const before = await statusOf(id);

    const result = await runLakePlaceholderSweep(deps);

    expect(result).toMatchObject({ found: 0, archived: 0 });
    expect(await statusOf(id)).toBe(before);
  });

  describe('a lake that changes between the scan and the archive', () => {
    const changeAfterScan = (mutate: () => Promise<unknown>) => {
      const scan = dataLakeRepository.findPendingPlaceholderLakes.bind(dataLakeRepository);
      vi.spyOn(dataLakeRepository, 'findPendingPlaceholderLakes').mockImplementation(async params => {
        const found = await scan(params);
        await mutate();
        return found;
      });
    };

    it.each([
      ['renamed', { name: 'My lake' }],
      ['promoted out of draft', { status: 'active' }],
      ['touched', { updatedAt: NOW }],
    ])('skips a lake that was %s', async (_label, $set) => {
      const id = await seedLake('raced');
      changeAfterScan(() => DataLakeModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set }));
      const archiveLake = vi.fn(async () => undefined);

      const result = await runLakePlaceholderSweep({ ...deps, archiveLake });

      expect(result).toEqual({ found: 1, archived: 0, skipped: 1, failed: 0 });
      expect(archiveLake).not.toHaveBeenCalled();
      expect(await statusOf(id)).not.toBe('archived');
    });
  });

  it('keeps going when one lake fails to archive', async () => {
    const first = await seedLake('first', {}, new Date(NOW.getTime() - 10 * day));
    const second = await seedLake('second', {}, new Date(NOW.getTime() - 9 * day));
    const archived: string[] = [];
    const archiveLake = vi.fn(async (lake: { id: string }) => {
      if (lake.id === first) throw new Error('boom');
      archived.push(lake.id);
    });

    const result = await runLakePlaceholderSweep({ ...deps, archiveLake });

    expect(result).toEqual({ found: 2, archived: 1, skipped: 0, failed: 1 });
    expect(archived).toEqual([second]);
  });

  it('takes at most the per-run limit', async () => {
    for (let i = 0; i < MAX_ARCHIVES_PER_RUN + 3; i += 1) await seedLake(`bulk-${i}`);
    const archiveLake = vi.fn(async () => undefined);

    const result = await runLakePlaceholderSweep({ ...deps, archiveLake });

    expect(result.found).toBe(MAX_ARCHIVES_PER_RUN);
    expect(archiveLake).toHaveBeenCalledTimes(MAX_ARCHIVES_PER_RUN);
  });
});
