import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../__test__/createMongoServer';
import { Organization } from '../models/infra/admin/OrganizationModel';
import { Project, projectRepository } from '../models/content/ProjectModel';
import { Artifact } from '../models/content/ArtifactModel';
import { Session } from '../models/auth/SessionModel';
import { assertOrganizationPublicLink } from './organizationSharingPolicy';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  await Promise.all([
    Organization.collection.deleteMany({}),
    Project.collection.deleteMany({}),
    Session.collection.deleteMany({}),
    Artifact.collection.deleteMany({}),
  ]);
});

async function seed() {
  return Organization.create({
    name: 'Team',
    userId: 'owner',
    personal: false,
    users: [{ userId: 'member', permissions: ['read'] }],
    sharingPolicy: { allowPublicLinks: false, allowExternalSharing: false, allowedDomains: [] },
  });
}

describe('persisted organization sharing boundary', () => {
  it('validates prospective project and notebook ownership', async () => {
    const org = await seed();
    await expect(Project.create({ name: 'forged', userId: 'outsider', organizationId: org.id })).rejects.toThrow(
      'not a member'
    );
    await expect(
      Session.create({
        name: 'forged',
        userId: 'outsider',
        organizationId: org.id,
        firstCreated: new Date(),
        lastUpdated: new Date(),
      })
    ).rejects.toThrow('not a member');
    const project = await Project.create({ name: 'bound', userId: 'member', organizationId: org.id });
    await Project.updateOne({ _id: project.id }, { $set: { organizationId: 'different' } });
    expect((await Project.findById(project.id))?.organizationId).toBe(org.id);
  });
  it('refuses public flags and public links before a write', async () => {
    const org = await seed();
    const session = await Session.create({
      name: 'bound',
      userId: 'owner',
      organizationId: org.id,
      firstCreated: new Date(),
      lastUpdated: new Date(),
    });
    await expect(Session.findOneAndUpdate({ _id: session.id }, { $set: { isGlobalRead: true } })).rejects.toThrow(
      'public links'
    );
    expect((await Session.findById(session.id))?.isGlobalRead).toBe(false);
    await expect(assertOrganizationPublicLink(org.id)).rejects.toThrow('public links');
  });
  it('refuses propagated external project grants, while permitting members', async () => {
    const org = await seed();
    const project = await Project.create({ name: 'bound', userId: 'owner', organizationId: org.id });
    await expect(
      projectRepository.shareable.updateUserShares(project.id, { add: [{ userId: 'outsider', permissions: ['read'] }] })
    ).rejects.toThrow('approved email domains');
    expect((await Project.findById(project.id))?.users).toHaveLength(0);
    await projectRepository.shareable.updateUserShares(project.id, {
      add: [{ userId: 'member', permissions: ['read'] }],
    });
    expect((await Project.findById(project.id))?.users).toHaveLength(1);
  });
  it('keeps legacy unbound content personal and shareable', async () => {
    await seed();
    const project = await Project.create({ name: 'personal', userId: 'owner' });
    await projectRepository.shareable.updateUserShares(project.id, {
      add: [{ userId: 'outsider', permissions: ['read'] }],
    });
    expect((await Project.findById(project.id))?.organizationId).toBeUndefined();
    expect((await Project.findById(project.id))?.users).toHaveLength(1);
  });
  it('permits revocation after an organization tightens its policy', async () => {
    const org = await seed();
    const project = await Project.create({ name: 'bound', userId: 'owner', organizationId: org.id });
    await Project.collection.updateOne(
      { _id: project._id },
      {
        $set: {
          users: [
            { userId: 'old-outsider', permissions: ['read'] },
            { userId: 'remove-me', permissions: ['read'] },
          ],
        },
      }
    );
    await Project.findOneAndUpdate(
      { _id: project.id },
      { $set: { users: [{ userId: 'old-outsider', permissions: ['read'] }] } }
    );
    expect((await Project.findById(project.id))?.users.map(user => user.userId)).toEqual(['old-outsider']);
  });
  it('refuses attaching org content to a project already shared externally', async () => {
    const org = await seed();
    const session = await Session.create({
      name: 'bound',
      userId: 'owner',
      organizationId: org.id,
      firstCreated: new Date(),
      lastUpdated: new Date(),
    });
    const project = await Project.create({
      name: 'personal',
      userId: 'owner',
      users: [{ userId: 'outsider', permissions: ['read'] }],
    });
    await expect(Project.findOneAndUpdate({ _id: project.id }, { $set: { sessionIds: [session.id] } })).rejects.toThrow(
      'approved email domains'
    );
    expect((await Project.findById(project.id))?.sessionIds).toHaveLength(0);
  });
  it('refuses a group grant from outside the organization', async () => {
    const org = await seed();
    const project = await Project.create({ name: 'bound', userId: 'owner', organizationId: org.id });
    const foreignGroupId = new mongoose.Types.ObjectId().toString();
    await expect(
      Project.updateOne({ _id: project.id }, { $set: { groups: [{ groupId: foreignGroupId, permissions: ['read'] }] } })
    ).rejects.toThrow('approved email domains');
    expect((await Project.findById(project.id))?.groups).toHaveLength(0);
  });
  it.each([
    { $set: { 'users.0.userId': 'outsider' } },
    { $set: { 'groups.0.groupId': 'foreign-group' } },
    { $rename: { name: 'users' } },
  ])('rejects unsupported dotted or renamed sharing writes: %j', async update => {
    const org = await seed();
    const project = await Project.create({ name: 'bound', userId: 'owner', organizationId: org.id });
    await expect(Project.updateOne({ _id: project.id }, update)).rejects.toThrow();
    expect((await Project.findById(project.id))?.users).toHaveLength(0);
    expect((await Project.findById(project.id))?.groups).toHaveLength(0);
  });
  it('rejects dotted artifact recipient positions and permits checked whole permission arrays', async () => {
    const org = await seed();
    const artifact = await Artifact.create({
      id: 'artifact',
      type: 'html',
      title: 'Bound',
      contentId: new mongoose.Types.ObjectId(),
      contentHash: 'hash',
      contentSize: 1,
      userId: 'owner',
      organizationId: org.id,
      visibility: 'private',
      permissions: { canRead: ['member'], canWrite: [], canDelete: [], isPublic: false },
    });
    await expect(
      Artifact.updateOne({ _id: artifact._id }, { $set: { 'permissions.canRead.0': 'outsider' } })
    ).rejects.toThrow('as a whole');
    await expect(
      Artifact.updateOne({ _id: artifact._id }, { $set: { 'permissions.canWrite.$[]': 'outsider' } })
    ).rejects.toThrow('as a whole');
    expect((await Artifact.findById(artifact._id))?.permissions?.canRead).toEqual(['member']);
    await Artifact.updateOne({ _id: artifact._id }, { $set: { 'permissions.canRead': [] } });
    expect((await Artifact.findById(artifact._id))?.permissions?.canRead).toEqual([]);
  });

  it('rejects arbitrary sharing pipelines while preserving checked grants and revocation', async () => {
    const org = await seed();
    const project = await Project.create({ name: 'bound', userId: 'owner', organizationId: org.id });
    await expect(
      Project.updateOne({ _id: project.id }, [{ $set: { users: [{ userId: 'outsider', permissions: ['read'] }] } }], {
        updatePipeline: true,
      })
    ).rejects.toThrow('checked update');
    await expect(
      Project.updateOne({ _id: project.id }, [{ $unset: 'organizationId' }], { updatePipeline: true })
    ).rejects.toThrow('immutable');
    await projectRepository.shareable.updateUserShares(project.id, {
      add: [{ userId: 'member', permissions: ['read'] }],
    });
    expect((await Project.findById(project.id))?.users.map(row => row.userId)).toEqual(['member']);
    await projectRepository.shareable.updateUserShares(project.id, { remove: { userId: 'member' } });
    expect((await Project.findById(project.id))?.users).toHaveLength(0);
  });
  it('preflights bulk operations before writing and keeps metadata and removals available', async () => {
    const org = await seed();
    const project = await Project.create({ name: 'before', userId: 'owner', organizationId: org.id });
    await expect(
      Project.bulkWrite(
        [
          { updateOne: { filter: { _id: project.id }, update: { $set: { name: 'must not commit' } } } },
          {
            updateOne: {
              filter: { _id: project.id },
              update: { $set: { users: [{ userId: 'outsider', permissions: ['read'] }] } },
            },
          },
        ],
        { ordered: false }
      )
    ).rejects.toThrow('bulkWrite');
    expect((await Project.findById(project.id))?.name).toBe('before');
    await Project.bulkWrite([
      {
        updateOne: {
          filter: { _id: project.id },
          update: { $set: { name: 'after' }, $pull: { users: { userId: 'old' } } },
        },
      },
    ]);
    expect((await Project.findById(project.id))?.name).toBe('after');
    await expect(
      Project.bulkWrite([{ insertOne: { document: { name: 'forged', userId: 'outsider', organizationId: org.id } } }])
    ).rejects.toThrow('through the model');
    expect(await Project.countDocuments({})).toBe(1);
  });

  it('refuses widening operators on sharing fields and permits narrowing ones', async () => {
    const org = await seed();
    const project = await Project.create({ name: 'bound', userId: 'owner', organizationId: org.id });
    await expect(
      Project.updateOne({ _id: project.id }, { $push: { users: { userId: 'outsider', permissions: ['read'] } } })
    ).rejects.toThrow('only be changed with $set');
    await expect(
      Project.findOneAndUpdate({ _id: project.id }, { $addToSet: { sessionIds: 'some-session' } })
    ).rejects.toThrow('only be changed with $set');
    await Project.collection.updateOne(
      { _id: project._id },
      { $set: { users: [{ userId: 'old-outsider', permissions: ['read'] }] } }
    );
    await Project.updateOne({ _id: project.id }, { $pull: { users: { userId: 'old-outsider' } } });
    expect((await Project.findById(project.id))?.users).toHaveLength(0);
  });
  it('checks every document an updateMany reaches', async () => {
    const org = await seed();
    const base = { userId: 'owner', firstCreated: new Date(), lastUpdated: new Date() };
    const bound = await Session.create({ ...base, name: 'bound', organizationId: org.id });
    const personal = await Session.create({ ...base, name: 'personal' });
    await expect(
      Session.updateMany({ _id: { $in: [bound.id, personal.id] } }, { $set: { isGlobalRead: true } })
    ).rejects.toThrow('public links');
    expect((await Session.findById(bound.id))?.isGlobalRead).toBe(false);
    await Session.updateMany({ _id: personal.id }, { $set: { isGlobalRead: true } });
    expect((await Session.findById(personal.id))?.isGlobalRead).toBe(true);
  });
});

describe('checked sharing write issued through a second copy of the module', () => {
  const grantStage = (userId: string) => [{ $set: { users: [{ userId, permissions: ['read'] }] } }];

  it('is recognized by the hooks the first copy installed', async () => {
    const session = await Session.create({
      name: 'shared',
      userId: new mongoose.Types.ObjectId().toString(),
      firstCreated: new Date(),
      lastUpdated: new Date(),
    });
    const guest = new mongoose.Types.ObjectId().toString();

    await expect(
      Session.findOneAndUpdate({ _id: session.id }, grantStage(guest), { updatePipeline: true })
    ).rejects.toThrow('Sharing fields require a checked update');

    vi.resetModules();
    const secondCopy = await import('./organizationSharingPolicy');
    const updated = await secondCopy.checkedOrganizationSharingQuery(
      Session.findOneAndUpdate({ _id: session.id }, grantStage(guest), {
        returnDocument: 'after',
        updatePipeline: true,
      })
    );

    expect(updated?.users?.map(row => row.userId)).toEqual([guest]);
  });
});
