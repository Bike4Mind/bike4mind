import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { departedMemberSchedulesDb } from '@bike4mind/server-utils/organizations/departedMemberSchedulesDb';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
// createMongoReplSet is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../packages/database/src/__test__/createMongoServer';
import {
  DataLakeAccessGrantModel,
  DataLakeModel,
  Group,
  LakeConfigChangeEventModel,
  Organization,
  User,
  dataLakeAccessGrantRepository,
  dataLakeGrantOfferRepository,
  dataLakeRepository,
  lakeConfigChangeEventRepository,
  organizationRepository,
  groupRepository,
  userApiKeyRepository,
  userRepository,
  withTransaction,
} from '@bike4mind/database';
import { OrgArtifactModel } from '@bike4mind/database/models/content/OrgArtifactModel';
import {
  OrgArtifactRoleModel,
  orgArtifactRoleRepository,
} from '@bike4mind/database/models/content/OrgArtifactRoleModel';
import { organizationService } from '@bike4mind/services';

// Boots a real mongod, so lift the whole file off the shard's unit-test budget for tests AND
// hooks in one place (see MONGO_TEST_TIMEOUT_MS for why 30s is not enough).
vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

/**
 * Transactional guard for #1219: proves the org soft-delete participates in the caller's
 * transaction rather than escaping it.
 *
 * Needs a REAL replica set. A standalone mongod (createMongoServer, used by the sibling e2e
 * suites) rejects the first write inside a session with MongoServerError code 20, so this suite
 * cannot run there at all - it would error out rather than report anything about the fix.
 *
 * The bug this pins: repository `delete()` routes through the soft-delete plugin's raw-driver
 * static, which transactionAsyncLocalStorage cannot reach. The org row would commit immediately
 * while the group soft-deletes and member purge rolled back - leaving an organization that is
 * already gone, its groups live, and every membership intact. Because `get()` filters `deletedAt`,
 * the retry then 404s forever. Consumes the built dist, so `pnpm turbo:core:build` must be current.
 */

let replSet: MongoMemoryReplSet;

const adapters = {
  db: {
    organizations: organizationRepository,
    groups: groupRepository,
    users: userRepository,
    orgArtifactRoles: orgArtifactRoleRepository,
    ...departedMemberSchedulesDb,
    userApiKeys: userApiKeyRepository,
    dataLakes: dataLakeRepository,
    dataLakeAccessGrants: dataLakeAccessGrantRepository,
    grantOffers: dataLakeGrantOfferRepository,
    lakeConfigChangeEvents: lakeConfigChangeEventRepository,
  },
};

beforeAll(async () => {
  replSet = await createMongoReplSet();
  // No assertion here depends on a schema index, so skip the builds and settle the collection
  // creates before the first transaction. See settleAutoIndexBuilds in createMongoServer.ts for the
  // pool deadlock this avoids.
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const rawOrg = (id: string) => Organization.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
const rawGroup = (id: string) => Group.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
const pointerOf = async (userId: string) =>
  (await User.collection.findOne({ _id: new mongoose.Types.ObjectId(userId) }))?.organizationId ?? null;

const seed = async () => {
  const owner = await User.create({
    name: 'Owner',
    username: `owner-${Math.random().toString(36).slice(2, 10)}`,
    password: null,
    hasUsablePassword: false,
  });
  const org = await Organization.create({ name: 'Acme', userId: owner.id, users: [] });
  await User.updateOne({ _id: owner._id }, { $set: { organizationId: String(org._id) } });
  const group = await Group.create({
    name: 'Sales',
    description: 'd',
    type: 'sales',
    organizationId: String(org._id),
  });
  const member = await User.create({
    name: 'Member',
    username: `member-${Math.random().toString(36).slice(2, 10)}`,
    password: null,
    hasUsablePassword: false,
    groups: [String(group._id)],
    organizationId: String(org._id),
  });
  // Points at a different org, so the pointer reset must leave it alone.
  const otherOrg = await Organization.create({ name: 'Other', userId: owner.id, users: [] });
  const bystander = await User.create({
    name: 'Bystander',
    username: `bystander-${Math.random().toString(36).slice(2, 10)}`,
    password: null,
    hasUsablePassword: false,
    organizationId: String(otherOrg._id),
  });
  return {
    owner,
    orgId: String(org._id),
    groupId: String(group._id),
    memberId: member.id,
    otherOrgId: String(otherOrg._id),
    bystanderId: bystander.id,
  };
};

describe('deleteOrganization - transaction participation (replica set)', () => {
  it('rolls the org soft-delete back with the rest when the transaction aborts', async () => {
    const { owner, orgId, groupId, memberId } = await seed();

    // Fail AFTER deleteOrganization returns but still inside the transaction - the deterministic
    // stand-in for a commit-time transient error or a process death in that window.
    await expect(
      withTransaction(async () => {
        await organizationService.deleteOrganization(owner as any, { id: orgId }, adapters as any);
        throw new Error('post-delete failure');
      })
    ).rejects.toThrow('post-delete failure');

    // All three writes must be absent. Before the fix the org row alone carried deletedAt, because
    // the raw-driver soft-delete had already committed outside the session.
    // Assert the rows still EXIST before checking deletedAt: `row?.deletedAt ?? null` is also null
    // when the document is gone entirely, so without this a mutation that hard-deletes instead of
    // soft-deleting would slip through green.
    const org = await rawOrg(orgId);
    const group = await rawGroup(groupId);
    expect(org).not.toBeNull();
    expect(group).not.toBeNull();
    expect(org!.deletedAt ?? null).toBeNull();
    expect(group!.deletedAt ?? null).toBeNull();
    expect((await User.findById(memberId))?.groups).toEqual([groupId]);
    expect(String(await pointerOf(owner.id))).toBe(orgId);
    expect(String(await pointerOf(memberId))).toBe(orgId);
  });

  it('commits the org soft-delete, the group soft-delete, the member purge and the pointer reset together', async () => {
    const { owner, orgId, groupId, memberId, otherOrgId, bystanderId } = await seed();

    await withTransaction(() => organizationService.deleteOrganization(owner as any, { id: orgId }, adapters as any));

    expect((await rawOrg(orgId))?.deletedAt).toBeInstanceOf(Date);
    expect((await rawGroup(groupId))?.deletedAt).toBeInstanceOf(Date);
    expect((await User.findById(memberId))?.groups).toEqual([]);
    expect(await pointerOf(owner.id)).toBeNull();
    expect(await pointerOf(memberId)).toBeNull();
    expect(String(await pointerOf(bystanderId))).toBe(otherOrgId);
  });
});

describe("deleteOrganization - the organization's artifacts (replica set)", () => {
  const seedArtifact = async (organizationId: string, userId: string) => {
    const artifact = await OrgArtifactModel.create({
      organizationId,
      title: 'Agenda',
      type: 'html',
      createdBy: userId,
      everyoneRole: 'edit',
    });
    const orgArtifactId = String(artifact._id);
    await OrgArtifactRoleModel.create({ organizationId, orgArtifactId, userId, role: 'manage' });
    return orgArtifactId;
  };
  type DeleteArgs = Parameters<typeof organizationService.deleteOrganization>;
  const deleteOrg = (owner: unknown, id: string) =>
    organizationService.deleteOrganization(owner as DeleteArgs[0], { id }, adapters as unknown as DeleteArgs[2]);
  const roleCount = (orgArtifactId: string) => OrgArtifactRoleModel.countDocuments({ orgArtifactId });

  it("ends every role and deletes the copies, leaving another organization's alone", async () => {
    const { owner, orgId, memberId, otherOrgId, bystanderId } = await seed();
    const doomed = await seedArtifact(orgId, memberId);
    const kept = await seedArtifact(otherOrgId, bystanderId);

    await withTransaction(() => deleteOrg(owner, orgId));

    expect(await OrgArtifactModel.findById(doomed).lean()).toMatchObject({
      deletedAt: expect.any(Date),
      everyoneRole: null,
    });
    expect(await roleCount(doomed)).toBe(0);
    expect(await OrgArtifactModel.findById(kept).lean()).toMatchObject({ deletedAt: null, everyoneRole: 'edit' });
    expect(await roleCount(kept)).toBe(1);
  });

  it('keeps the roles and copies when the transaction aborts', async () => {
    const { owner, orgId, memberId } = await seed();
    const artifactId = await seedArtifact(orgId, memberId);

    await expect(
      withTransaction(async () => {
        await deleteOrg(owner, orgId);
        throw new Error('post-delete failure');
      })
    ).rejects.toThrow('post-delete failure');

    expect(await OrgArtifactModel.findById(artifactId).lean()).toMatchObject({ deletedAt: null, everyoneRole: 'edit' });
    expect(await roleCount(artifactId)).toBe(1);
  });
});

describe('deleteOrganization - data-lake access lapse (replica set)', () => {
  const createLake = async (name: string, organizationId: string, createdByUserId: string) => {
    const doc = await DataLakeModel.create({
      name,
      slug: name,
      fileTagPrefix: `${name}:`,
      datalakeTag: `datalake:${name}`,
      createdByUserId,
      organizationId,
      status: 'active',
    });
    return String(doc._id);
  };
  const grantOf = (dataLakeId: string, principalId: string) =>
    DataLakeAccessGrantModel.collection.findOne({ dataLakeId, principalType: 'user', principalId });

  const seedLakes = async () => {
    const { owner, orgId, memberId, otherOrgId } = await seed();
    await Organization.updateOne({ _id: orgId }, { $set: { users: [{ userId: memberId, permissions: [] }] } });
    const orgLake = await createLake('org-lake', orgId, memberId);
    const otherLake = await createLake('other-lake', otherOrgId, owner.id);
    const grant = (dataLakeId: string, principalId: string, role: 'owner' | 'curator' | 'reader') =>
      dataLakeAccessGrantRepository.upsertGrant({
        dataLakeId,
        principalType: 'user',
        principalId,
        role,
        grantedByUserId: owner.id,
        expiresAt: null,
      });
    await grant(orgLake, memberId, 'curator');
    await grant(orgLake, 'outsider', 'reader');
    await grant(otherLake, memberId, 'reader');
    return { owner, orgId, memberId, orgLake, otherLake };
  };

  it("expires members' grants on the org's lakes, hands created lakes to the billing owner, and leaves the rest", async () => {
    const { owner, orgId, memberId, orgLake, otherLake } = await seedLakes();

    await withTransaction(() => organizationService.deleteOrganization(owner as any, { id: orgId }, adapters as any));

    expect((await grantOf(orgLake, memberId))?.expiresAt).toBeInstanceOf(Date);
    expect((await grantOf(orgLake, 'outsider'))?.expiresAt).toBeNull();
    expect((await grantOf(otherLake, memberId))?.expiresAt).toBeNull();
    expect(await grantOf(orgLake, owner.id)).toEqual(expect.objectContaining({ role: 'owner', expiresAt: null }));
    expect(await LakeConfigChangeEventModel.countDocuments({ dataLakeId: orgLake })).toBe(2);
    expect(
      (await DataLakeModel.collection.findOne({ _id: new mongoose.Types.ObjectId(orgLake) }))?.lastUpdatedByUserId
    ).toBe(owner.id);
  });

  it('rolls the lapse back with the rest when the transaction aborts', async () => {
    const { owner, orgId, memberId, orgLake } = await seedLakes();

    await expect(
      withTransaction(async () => {
        await organizationService.deleteOrganization(owner as any, { id: orgId }, adapters as any);
        throw new Error('post-delete failure');
      })
    ).rejects.toThrow('post-delete failure');

    expect((await grantOf(orgLake, memberId))?.expiresAt).toBeNull();
    expect(await grantOf(orgLake, owner.id)).toBeNull();
    expect(await LakeConfigChangeEventModel.countDocuments({ dataLakeId: orgLake })).toBe(0);
    const lakeDoc = await DataLakeModel.collection.findOne({ _id: new mongoose.Types.ObjectId(orgLake) });
    expect(lakeDoc).not.toBeNull();
    expect(lakeDoc!.lastUpdatedByUserId ?? null).toBeNull();
  });
});
