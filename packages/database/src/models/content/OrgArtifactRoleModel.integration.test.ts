import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { outsideTransaction, withTransaction } from '@bike4mind/db-core';
import { createMongoReplSet, settleAutoIndexBuilds, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { Organization, organizationRepository } from '../infra/admin/OrganizationModel';
import { LiveDocumentModel } from './LiveDocumentModel';
import { LiveDocumentRoleModel, liveDocumentRoleRepository } from './LiveDocumentRoleModel';
import { OrgArtifactModel } from './OrgArtifactModel';
import { OrgArtifactRoleModel, orgArtifactRoleRepository } from './OrgArtifactRoleModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let replSet: MongoMemoryReplSet;
const newId = () => String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri());
  await settleAutoIndexBuilds(mongoose);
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
    LiveDocumentModel.deleteMany({}),
    LiveDocumentRoleModel.deleteMany({}),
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

const grantRole = (input: Parameters<typeof orgArtifactRoleRepository.setForMember>[0]) =>
  withTransaction(session => orgArtifactRoleRepository.setForMember(input, session));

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

    expect(await grantRole({ ...grant, role: 'view' })).toBe(true);
    expect(await grantRole({ ...grant, role: 'manage' })).toBe(true);

    expect(await orgArtifactRoleRepository.findRole(orgArtifactId, memberId)).toBe('manage');
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(1);
  });

  it('refuses someone who is not on the roster', async () => {
    const { organizationId, orgArtifactId } = await seed();
    const grant = { organizationId, orgArtifactId, userId: newId(), role: 'view' as const };

    expect(await grantRole(grant)).toBe(false);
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

    expect(await grantRole(grant)).toBe(false);
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(0);
  });
});

describe('orgArtifactRoleRepository.setForMember in a larger save', () => {
  it('sees an artifact created in the same transaction, and rolls back with it', async () => {
    const { organizationId, memberId } = await seed();
    const share = (fail: boolean) =>
      withTransaction(async session => {
        const [artifact] = await OrgArtifactModel.create(
          [{ organizationId, title: 'New', type: 'html', createdBy: memberId }],
          { session }
        );
        const orgArtifactId = String(artifact._id);
        const input = { organizationId, orgArtifactId, userId: memberId, role: 'manage' as const };
        expect(await orgArtifactRoleRepository.setForMember(input, session)).toBe(true);
        if (fail) throw new Error('later step failed');
      });

    await expect(share(true)).rejects.toThrow('later step failed');
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(0);
    await share(false);
    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(1);
  });

  it('keeps one row when the artifact id is spelled in another case', async () => {
    const { organizationId, orgArtifactId, memberId } = await seed();
    const grant = { organizationId, userId: memberId, role: 'view' as const };
    await grantRole({ ...grant, orgArtifactId });
    await grantRole({ ...grant, orgArtifactId: orgArtifactId.toUpperCase() });

    expect(await OrgArtifactRoleModel.countDocuments({})).toBe(1);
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
        // Commits on its own while the removal is still open.
        const granted = await outsideTransaction(() =>
          grantRole({ organizationId, orgArtifactId, userId: memberId, role: 'manage' })
        );
        expect(granted).toBe(true);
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
        grantRole({ organizationId, orgArtifactId, userId: memberId, role: 'manage' }),
        endMembership(organizationId, memberId),
      ]);
      expect(await OrgArtifactRoleModel.countDocuments({ orgArtifactId })).toBe(0);
    }
  });
});

describe('documents', () => {
  const seedDocument = async (organizationId: string, createdBy: string) =>
    String((await LiveDocumentModel.create({ organizationId, title: 'Agenda', createdBy }))._id);
  const grantDocument = (input: Parameters<typeof liveDocumentRoleRepository.setForMember>[0]) =>
    withTransaction(session => liveDocumentRoleRepository.setForMember(input, session));

  it("grants only to a member, and only on the organization's own document", async () => {
    const mine = await seed();
    const theirs = await seed();
    const documentId = await seedDocument(mine.organizationId, mine.ownerId);
    const grant = { organizationId: mine.organizationId, documentId, role: 'edit' as const };

    expect(await grantDocument({ ...grant, userId: theirs.memberId })).toBe(false);
    expect(await grantDocument({ ...grant, organizationId: theirs.organizationId, userId: theirs.memberId })).toBe(
      false
    );
    expect(await grantDocument({ ...grant, userId: mine.memberId })).toBe(true);
    expect(await LiveDocumentRoleModel.countDocuments({})).toBe(1);
  });

  it('never ends with a role and no membership when both run at once', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { organizationId, ownerId, memberId } = await seed();
      const documentId = await seedDocument(organizationId, ownerId);
      await Promise.all([
        grantDocument({ organizationId, documentId, userId: memberId, role: 'manage' }),
        endMembership(organizationId, memberId),
      ]);
      expect(await LiveDocumentRoleModel.countDocuments({ documentId })).toBe(0);
    }
  });

  it('end with the organization, and leave every other organization alone', async () => {
    const mine = await seed();
    const theirs = await seed();
    const documentId = await seedDocument(mine.organizationId, mine.ownerId);
    const otherId = await seedDocument(theirs.organizationId, theirs.ownerId);
    await grantDocument({ ...mine, documentId, userId: mine.memberId, role: 'edit' });
    await grantDocument({ ...theirs, documentId: otherId, userId: theirs.memberId, role: 'edit' });

    await withTransaction(() => orgArtifactRoleRepository.endForDeletedOrganization(mine.organizationId, mine.ownerId));

    expect(await LiveDocumentModel.findById(documentId).lean()).toMatchObject({
      deletedAt: expect.any(Date),
      deletedBy: mine.ownerId,
      everyoneRole: null,
    });
    expect((await LiveDocumentModel.findById(otherId).lean())?.deletedAt).toBeNull();
    expect(await LiveDocumentRoleModel.distinct('documentId')).toEqual([otherId]);
  });
});
