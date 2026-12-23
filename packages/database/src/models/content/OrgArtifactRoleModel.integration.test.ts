import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { withTransaction } from '@bike4mind/db-core';
import { createMongoReplSet, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { Organization, organizationRepository } from '../infra/admin/OrganizationModel';
import { OrgArtifactModel } from './OrgArtifactModel';
import { OrgArtifactRoleModel, orgArtifactRoleRepository } from './OrgArtifactRoleModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let replSet: MongoMemoryReplSet;
const newId = () => String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await Promise.all([Organization.createCollection(), OrgArtifactModel.createCollection()]);
  await OrgArtifactRoleModel.createCollection();
  await OrgArtifactRoleModel.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
afterEach(async () => {
  await Promise.all([
    Organization.deleteMany({}),
    OrgArtifactModel.deleteMany({}),
    OrgArtifactRoleModel.deleteMany({}),
  ]);
});

const seed = async () => {
  const ownerId = newId();
  const memberId = newId();
  const organization = await Organization.create({
    name: 'Team',
    userId: ownerId,
    users: [{ userId: memberId, permissions: ['read'] }],
  });
  const organizationId = String(organization._id);
  const artifact = await OrgArtifactModel.create({ organizationId, title: 'Agenda', type: 'html', createdBy: ownerId });
  return { organizationId, orgArtifactId: String(artifact._id), ownerId, memberId };
};

/** What `leave` and `revokeAccess` do to these two collections. */
const endMembership = (organizationId: string, userId: string) =>
  withTransaction(async () => {
    await orgArtifactRoleRepository.deleteForDepartedMember(organizationId, userId);
    await organizationRepository.removeMember(organizationId, userId);
  });

describe('orgArtifactRoleRepository.setForMember', () => {
  it('sets a role and changes it in place', async () => {
    const { organizationId, orgArtifactId, memberId } = await seed();
    const grant = { organizationId, orgArtifactId, userId: memberId };

    expect(await orgArtifactRoleRepository.setForMember({ ...grant, role: 'view' })).toBe(true);
    expect(await orgArtifactRoleRepository.setForMember({ ...grant, role: 'manage' })).toBe(true);

    expect(await orgArtifactRoleRepository.findRole(orgArtifactId, memberId)).toBe('manage');
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(1);
  });

  it('refuses someone who is not on the roster', async () => {
    const { organizationId, orgArtifactId } = await seed();
    const grant = { organizationId, orgArtifactId, userId: newId(), role: 'view' as const };

    expect(await orgArtifactRoleRepository.setForMember(grant)).toBe(false);
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(0);
  });

  it("refuses an artifact that is another organization's", async () => {
    const mine = await seed();
    const theirs = await seed();
    const grant = {
      organizationId: mine.organizationId,
      orgArtifactId: theirs.orgArtifactId,
      userId: mine.memberId,
      role: 'view' as const,
    };

    expect(await orgArtifactRoleRepository.setForMember(grant)).toBe(false);
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(0);
  });
});

describe('ending a membership', () => {
  it("deletes that person's roles in that organization only", async () => {
    const { organizationId, orgArtifactId, ownerId, memberId } = await seed();
    const elsewhere = newId();
    await OrgArtifactRoleModel.create([
      { organizationId, orgArtifactId, userId: memberId, role: 'manage' },
      { organizationId, orgArtifactId, userId: ownerId, role: 'manage' },
      { organizationId: newId(), orgArtifactId: elsewhere, userId: memberId, role: 'edit' },
    ]);

    await endMembership(organizationId, memberId);

    expect(await orgArtifactRoleRepository.findRole(orgArtifactId, memberId)).toBeNull();
    expect(await orgArtifactRoleRepository.findRole(orgArtifactId, ownerId)).toBe('manage');
    expect(await orgArtifactRoleRepository.findRole(elsewhere, memberId)).toBe('edit');
  });

  it('leaves no role behind when a grant commits in the middle of the removal', async () => {
    const { organizationId, orgArtifactId, memberId } = await seed();
    let attempts = 0;

    await withTransaction(async () => {
      attempts += 1;
      await orgArtifactRoleRepository.deleteForDepartedMember(organizationId, memberId);
      if (attempts === 1) {
        // Raw driver writes skip the ambient session, so these commit while the removal is still open.
        await mongoose.connection
          .collection('organizations')
          .updateOne({ _id: new mongoose.Types.ObjectId(organizationId) }, { $set: { updatedAt: new Date() } });
        await mongoose.connection
          .collection('org_artifact_roles')
          .insertOne({ organizationId, orgArtifactId, userId: memberId, role: 'manage' });
      }
      await organizationRepository.removeMember(organizationId, memberId);
    });

    expect(attempts).toBeGreaterThan(1);
    expect(await OrgArtifactRoleModel.countDocuments({ userId: memberId })).toBe(0);
  });

  it('never ends with a role and no membership when both run at once', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { organizationId, orgArtifactId, memberId } = await seed();
      await Promise.all([
        orgArtifactRoleRepository.setForMember({ organizationId, orgArtifactId, userId: memberId, role: 'manage' }),
        endMembership(organizationId, memberId),
      ]);
      expect(await OrgArtifactRoleModel.countDocuments({ orgArtifactId })).toBe(0);
    }
  });
});
