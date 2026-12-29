// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Organization } from '@bike4mind/database';
import { OrgArtifactModel } from '@bike4mind/database/models/content/OrgArtifactModel';
import {
  OrgArtifactRoleModel,
  orgArtifactRoleRepository,
} from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { OrgArtifactVersionModel } from '@bike4mind/database/models/content/OrgArtifactVersionModel';
import { withTransaction } from '@bike4mind/db-core';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../database/src/__test__/createMongoServer';
import { cleanupOrgArtifacts, countExpiredOrgArtifactVersions } from './cleanup';
import { sumOrgArtifactBytes } from './versions';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
const now = new Date('2026-12-24T12:00:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
const userId = String(new mongoose.Types.ObjectId());
let replSet: MongoMemoryReplSet;
let orgId: string;

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map(collection => collection.deleteMany({})));
  orgId = String((await Organization.create({ name: 'Acme', personal: false, userId, seats: 5, users: [] }))._id);
});

/** A copy whose versions were saved the given number of days ago, 10 bytes each, with one role. */
async function copy(versionAges: number[], deletedDaysAgo?: number): Promise<string> {
  const _id = new mongoose.Types.ObjectId();
  await OrgArtifactModel.collection.insertOne({
    _id,
    organizationId: orgId,
    type: 'html',
    title: 'Agenda',
    currentVersion: versionAges.length,
    everyoneRole: null,
    deletedAt: deletedDaysAgo === undefined ? null : daysAgo(deletedDaysAgo),
  });
  await OrgArtifactVersionModel.collection.insertMany(
    versionAges.map((age, index) => ({
      orgArtifactId: String(_id),
      organizationId: orgId,
      version: index + 1,
      content: '0123456789',
      contentSize: 10,
      createdAt: daysAgo(age),
    }))
  );
  await OrgArtifactRoleModel.collection.insertOne({
    orgArtifactId: String(_id),
    organizationId: orgId,
    userId,
    role: 'manage',
  });
  await Organization.updateOne({ _id: orgId }, { $inc: { currentStorageSize: versionAges.length * 10 } });
  return String(_id);
}
const versionsOf = async (orgArtifactId: string) =>
  (await OrgArtifactVersionModel.find({ orgArtifactId }).sort({ version: 1 }).lean()).map(row => row.version);
const expectCounterToMatch = async () =>
  expect((await Organization.findById(orgId))?.currentStorageSize).toBe(await sumOrgArtifactBytes(orgId));

describe('cleanupOrgArtifacts', () => {
  it('erases a copy deleted over 30 days ago with its versions, roles and storage', async () => {
    const [erased, restorable, live] = [await copy([40, 35], 31), await copy([40], 29), await copy([40])];
    expect(await cleanupOrgArtifacts({ now })).toEqual({ erased: 1, versions: 0, failed: 0 });
    expect(await OrgArtifactModel.findById(erased)).toBeNull();
    expect(await versionsOf(erased)).toEqual([]);
    expect(await OrgArtifactRoleModel.countDocuments({ orgArtifactId: erased })).toBe(0);
    for (const kept of [restorable, live]) {
      expect(await versionsOf(kept)).toEqual([1]);
      expect(await OrgArtifactRoleModel.countDocuments({ orgArtifactId: kept })).toBe(1);
    }
    await expectCounterToMatch();
  });

  it('counts 90 days from when a version was replaced, and always keeps the current one', async () => {
    const replacedRecently = await copy([400, 10]);
    const mixed = await copy([400, 200, 100, 10]);
    const neverUpdated = await copy([400]);
    expect(await countExpiredOrgArtifactVersions(orgId, daysAgo(90), 5000)).toBe(2);
    expect(await cleanupOrgArtifacts({ now })).toEqual({ erased: 0, versions: 2, failed: 0 });
    expect(await versionsOf(replacedRecently)).toEqual([1, 2]);
    expect(await versionsOf(mixed)).toEqual([3, 4]);
    expect(await versionsOf(neverUpdated)).toEqual([1]);
    await expectCounterToMatch();
    expect(await cleanupOrgArtifacts({ now })).toEqual({ erased: 0, versions: 0, failed: 0 });
  });

  it('erases what a deleted organization had shared', async () => {
    const id = await copy([1]);
    await withTransaction(() => orgArtifactRoleRepository.endForDeletedOrganization(orgId, userId));
    expect(await OrgArtifactRoleModel.countDocuments({ orgArtifactId: id })).toBe(0);
    await cleanupOrgArtifacts({ now: new Date(Date.now() + 31 * 86_400_000) });
    expect(await OrgArtifactModel.countDocuments()).toBe(0);
    expect(await OrgArtifactVersionModel.countDocuments()).toBe(0);
  });

  it('stops at its deadline', async () => {
    const id = await copy([40], 31);
    expect(await cleanupOrgArtifacts({ now, deadline: Date.now() - 1 })).toMatchObject({ erased: 0 });
    expect(await versionsOf(id)).toEqual([1]);
  });
});
