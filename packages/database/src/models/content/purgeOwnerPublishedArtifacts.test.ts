import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../__test__/createMongoServer';
import { User } from '../auth/UserModel';
import { Annotation } from './AnnotationModel';
import { PublishedArtifact, shareTokenFilter } from './PublishedArtifactModel';
import { PublishedArtifactReaction } from './PublishedArtifactReactionModel';
import { PublishedArtifactReport } from './PublishedArtifactReportModel';
import { PublishedArtifactViewAuditModel } from './PublishedArtifactViewAuditModel';
import { Organization } from '../infra/admin/OrganizationModel';
import { purgeOwnerPublishedArtifacts, purgeOwnerPublishedArtifactsBySource } from './purgeOwnerPublishedArtifacts';

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

let seq = 0;
const makeArtifact = (ownerId: string, over: Record<string, unknown> = {}) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    tier: 'user',
    scopeId: ownerId,
    slug: `slug-${seq}`,
    title: 'T',
    ownerId,
    visibility: 'public',
    source: { kind: 'bundle' },
    ...over,
  });
};

const seedChildren = async (publicId: string) => {
  await Annotation.create({ publicId, authorId: 'viewer', authorDisplayName: 'V', body: 'hi' });
  await PublishedArtifactReport.create({ publicId, artifactId: 'a', reporterId: 'viewer', reason: 'spam' });
  await PublishedArtifactViewAuditModel.create({ publicId, viewerId: 'viewer', gateKind: 'domain' });
};

describe('purgeOwnerPublishedArtifacts', () => {
  it("soft-deletes the owner's live artifacts so their share tokens stop resolving", async () => {
    const a = await makeArtifact('owner1', { shareToken: 'tok-1' });
    const b = await makeArtifact('owner1', { visibility: 'private', source: { kind: 'reply' } });

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result.artifacts.map(x => x.publicId).sort()).toEqual([a.publicId, b.publicId].sort());
    expect(result.artifacts.find(x => x.publicId === b.publicId)).toMatchObject({
      visibility: 'private',
      source: { kind: 'reply' },
    });
    const rows = await PublishedArtifact.find({ ownerId: 'owner1' }).lean();
    expect(rows.every(r => r.deletedAt instanceof Date && r.deletedBy === 'admin1')).toBe(true);
    expect(await PublishedArtifact.findOne({ deletedAt: null, ...shareTokenFilter('tok-1') })).toBeNull();
  });

  it('drops the owner-only thumbnail record of every artifact it removes', async () => {
    const thumbnail = { key: 'publish-thumbnails/x/y.webp', versionId: 'a'.repeat(64), renderedAt: new Date() };
    const a = await makeArtifact('owner1', { thumbnail });
    const kept = await makeArtifact('owner2', { thumbnail });

    await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect((await PublishedArtifact.findOne({ publicId: a.publicId }).lean())?.thumbnail).toBeUndefined();
    expect((await PublishedArtifact.findOne({ publicId: kept.publicId }).lean())?.thumbnail).toMatchObject({
      key: thumbnail.key,
    });
  });

  it('cleans up annotations, open reports and view audits on those artifacts', async () => {
    const a = await makeArtifact('owner1');
    await seedChildren(a.publicId);

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result).toMatchObject({ annotations: 1, reports: 1, viewAudits: 1 });
    expect(await Annotation.countDocuments({ publicId: a.publicId, deletedAt: null })).toBe(0);
    expect(await PublishedArtifactReport.countDocuments({ publicId: a.publicId, status: 'open' })).toBe(0);
    expect(await PublishedArtifactViewAuditModel.countDocuments({ publicId: a.publicId })).toBe(0);
  });

  it('deletes the Explore reactions on those artifacts only', async () => {
    const a = await makeArtifact('owner1');
    const kept = await makeArtifact('owner2');
    await PublishedArtifactReaction.create({ publicId: a.publicId, userId: 'viewer1', type: 'hot' });
    await PublishedArtifactReaction.create({ publicId: kept.publicId, userId: 'viewer1', type: 'hot' });

    await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(await PublishedArtifactReaction.countDocuments({ publicId: a.publicId })).toBe(0);
    expect(await PublishedArtifactReaction.countDocuments({ publicId: kept.publicId })).toBe(1);
  });

  it("leaves other owners' artifacts and children alone", async () => {
    const other = await makeArtifact('owner2');
    await seedChildren(other.publicId);
    await makeArtifact('owner1');

    await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(await PublishedArtifact.countDocuments({ ownerId: 'owner2', deletedAt: null })).toBe(1);
    expect(await Annotation.countDocuments({ publicId: other.publicId, deletedAt: null })).toBe(1);
    expect(await PublishedArtifactReport.countDocuments({ publicId: other.publicId, status: 'open' })).toBe(1);
    expect(await PublishedArtifactViewAuditModel.countDocuments({ publicId: other.publicId })).toBe(1);
  });

  it('is idempotent and still sweeps children of artifacts deleted earlier', async () => {
    const a = await makeArtifact('owner1');
    await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });
    const firstDeletedAt = (await PublishedArtifact.findOne({ publicId: a.publicId }).lean())!.deletedAt;
    // A child written after the first run (or left behind by a failed one).
    await seedChildren(a.publicId);

    const second = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(second.artifacts).toEqual([]);
    expect(second).toMatchObject({ annotations: 1, reports: 1, viewAudits: 1 });
    expect((await PublishedArtifact.findOne({ publicId: a.publicId }).lean())!.deletedAt).toEqual(firstDeletedAt);

    const third = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });
    expect(third).toEqual({ artifacts: [], transferred: [], annotations: 0, reports: 0, viewAudits: 0 });
  });

  it('leaves the artifacts live when the child sweep fails, so a re-run finishes the job', async () => {
    const a = await makeArtifact('owner1');
    await seedChildren(a.publicId);
    const spy = vi.spyOn(Annotation, 'updateMany').mockRejectedValueOnce(new Error('boom'));

    await expect(purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' })).rejects.toThrow('boom');
    spy.mockRestore();
    expect(await PublishedArtifact.countDocuments({ ownerId: 'owner1', deletedAt: null })).toBe(1);

    const retry = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });
    expect(retry.artifacts.map(x => x.publicId)).toEqual([a.publicId]);
    expect(await Annotation.countDocuments({ publicId: a.publicId, deletedAt: null })).toBe(0);
    expect(await PublishedArtifact.countDocuments({ ownerId: 'owner1', deletedAt: null })).toBe(0);
  });

  it('is a no-op for a user who never published', async () => {
    expect(await purgeOwnerPublishedArtifacts('nobody', { deletedBy: 'admin1' })).toEqual({
      artifacts: [],
      transferred: [],
      annotations: 0,
      reports: 0,
      viewAudits: 0,
    });
  });
});

describe('purgeOwnerPublishedArtifacts - org pages', () => {
  // Org-scope artifacts key scopeId on the Organization _id; membership is the organization's users[] row.
  const ORG_ID = new mongoose.Types.ObjectId();
  const liveUser = async (organizationId: mongoose.Types.ObjectId | null = ORG_ID) => {
    const _id = new mongoose.Types.ObjectId();
    // A saved payer naming the organization, which must not count as membership.
    await User.collection.insertOne({
      _id,
      email: `${_id}@example.com`,
      username: String(_id),
      organizationId: ORG_ID,
    });
    if (organizationId) {
      await Organization.collection.updateOne(
        { _id: organizationId },
        { $push: { users: { userId: String(_id), permissions: ['read'] } } as never },
        { upsert: true }
      );
    }
    return String(_id);
  };
  const orgArtifact = (ownerId: string, lastPublishedBy?: string) =>
    makeArtifact(ownerId, { tier: 'organization', scopeId: String(ORG_ID), lastPublishedBy });

  it('hands an org page to a still-existing last publisher and leaves it and its children live', async () => {
    const teammate = await liveUser();
    const a = await orgArtifact('owner1', teammate);
    await PublishedArtifact.updateOne(
      { publicId: a.publicId },
      { $set: { listedInExplore: true, exploreAudience: 'everyone' } }
    );
    await seedChildren(a.publicId);

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result.artifacts).toEqual([]);
    expect(result.transferred).toEqual([
      expect.objectContaining({ publicId: a.publicId, ownerId: teammate, wasListedInExplore: true }),
    ]);
    expect(result).toMatchObject({ annotations: 0, reports: 0, viewAudits: 0 });
    const row = await PublishedArtifact.findOne({ publicId: a.publicId }).lean();
    expect(row).toMatchObject({
      ownerId: teammate,
      deletedAt: null,
      listedInExplore: false,
      exploreAudience: 'members',
    });
    expect(await Annotation.countDocuments({ publicId: a.publicId, deletedAt: null })).toBe(1);
    expect(await PublishedArtifactViewAuditModel.countDocuments({ publicId: a.publicId })).toBe(1);

    const again = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });
    expect(again.transferred).toEqual([]);
    expect(await PublishedArtifact.countDocuments({ publicId: a.publicId, deletedAt: null })).toBe(1);
  });

  it('purges an owner-only org page instead of handing it over', async () => {
    const a = await orgArtifact('owner1', await liveUser());
    await PublishedArtifact.updateOne({ publicId: a.publicId }, { $set: { ownerOnly: true } });

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result.transferred).toEqual([]);
    expect(result.artifacts.map(x => x.publicId)).toEqual([a.publicId]);
  });

  it('purges an org page nobody else published, or whose last publisher is gone', async () => {
    const solo = await orgArtifact('owner1');
    const self = await orgArtifact('owner1', 'owner1');
    const goneTeammate = await orgArtifact('owner1', String(new mongoose.Types.ObjectId()));

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result.transferred).toEqual([]);
    expect(result.artifacts.map(x => x.publicId).sort()).toEqual(
      [solo.publicId, self.publicId, goneTeammate.publicId].sort()
    );
  });

  it('purges an org page whose last publisher has since left the organization', async () => {
    const leftOrg = await orgArtifact('owner1', await liveUser(null));
    const otherOrg = await orgArtifact('owner1', await liveUser(new mongoose.Types.ObjectId()));

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result.transferred).toEqual([]);
    expect(result.artifacts.map(x => x.publicId).sort()).toEqual([leftOrg.publicId, otherOrg.publicId].sort());
  });

  it('always purges a personal page, even one someone else published last', async () => {
    const teammate = await liveUser();
    const a = await makeArtifact('owner1', { lastPublishedBy: teammate });

    const result = await purgeOwnerPublishedArtifacts('owner1', { deletedBy: 'admin1' });

    expect(result.transferred).toEqual([]);
    expect(result.artifacts.map(x => x.publicId)).toEqual([a.publicId]);
  });
});

describe('purgeOwnerPublishedArtifactsBySource', () => {
  it("takes down only the owner's artifacts from the given notebooks, with their children", async () => {
    const hit = await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's1', messageId: 'm' } });
    await seedChildren(hit.publicId);
    const otherOwner = await makeArtifact('owner2', { source: { kind: 'reply', sessionId: 's1', messageId: 'm' } });
    const otherNotebook = await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's2', messageId: 'm' } });
    const sameIdOtherKind = await makeArtifact('owner1', { source: { kind: 'fabfile', fabFileId: 's1' } });

    const result = await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'reply', sessionIds: ['s1'] },
      { deletedBy: 'owner1' }
    );

    expect(result).toMatchObject({ annotations: 1, reports: 1, viewAudits: 1 });
    expect(result.artifacts.map(a => a.publicId)).toEqual([hit.publicId]);
    const live = await PublishedArtifact.find({ deletedAt: null }).lean();
    expect(live.map(a => a.publicId).sort()).toEqual(
      [otherOwner.publicId, otherNotebook.publicId, sameIdOtherKind.publicId].sort()
    );
  });

  it('matches published files by file id', async () => {
    const hit = await makeArtifact('owner1', { source: { kind: 'fabfile', fabFileId: 'f1' } });
    await makeArtifact('owner1', { source: { kind: 'fabfile', fabFileId: 'f2' } });

    const result = await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'fabfile', fabFileIds: ['f1'] },
      { deletedBy: 'owner1' }
    );

    expect(result.artifacts.map(a => a.publicId)).toEqual([hit.publicId]);
    expect(await PublishedArtifact.countDocuments({ deletedAt: null })).toBe(1);
  });

  it('is a no-op for an empty id list and on a re-run', async () => {
    await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's1', messageId: 'm' } });

    const empty = await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'reply', sessionIds: [] },
      { deletedBy: 'owner1' }
    );
    expect(empty.artifacts).toEqual([]);
    expect(await PublishedArtifact.countDocuments({ deletedAt: null })).toBe(1);

    await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'reply', sessionIds: ['s1'] },
      { deletedBy: 'owner1' }
    );
    const rerun = await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'reply', sessionIds: ['s1'] },
      { deletedBy: 'owner1' }
    );
    expect(rerun).toEqual({ artifacts: [], annotations: 0, reports: 0, viewAudits: 0 });
  });

  it("takes down only the owner's replies published from the given messages, with their children", async () => {
    const hit = await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's1', messageId: 'm1' } });
    await seedChildren(hit.publicId);
    const sibling = await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's1', messageId: 'm2' } });
    await seedChildren(sibling.publicId);
    const otherOwner = await makeArtifact('owner2', { source: { kind: 'reply', sessionId: 's1', messageId: 'm1' } });
    const otherNotebook = await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's2', messageId: 'm1' } });
    const file = await makeArtifact('owner1', { source: { kind: 'fabfile', fabFileId: 'm1' } });
    const bundle = await makeArtifact('owner1');

    const result = await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'replyMessage', sessionId: 's1', messageIds: ['m1'] },
      { deletedBy: 'owner1' }
    );

    expect(result).toMatchObject({ annotations: 1, reports: 1, viewAudits: 1 });
    expect(result.artifacts.map(a => a.publicId)).toEqual([hit.publicId]);
    const live = await PublishedArtifact.find({ deletedAt: null }).lean();
    expect(live.map(a => a.publicId).sort()).toEqual(
      [sibling.publicId, otherOwner.publicId, otherNotebook.publicId, file.publicId, bundle.publicId].sort()
    );
    expect(await Annotation.countDocuments({ publicId: sibling.publicId, deletedAt: null })).toBe(1);
    expect(await PublishedArtifactReport.countDocuments({ publicId: sibling.publicId, status: 'open' })).toBe(1);
    expect(await PublishedArtifactViewAuditModel.countDocuments({ publicId: sibling.publicId })).toBe(1);
  });

  it('never widens an empty message list to the whole notebook, and is idempotent', async () => {
    await makeArtifact('owner1', { source: { kind: 'reply', sessionId: 's1', messageId: 'm1' } });

    const empty = await purgeOwnerPublishedArtifactsBySource(
      'owner1',
      { kind: 'replyMessage', sessionId: 's1', messageIds: [] },
      { deletedBy: 'owner1' }
    );
    expect(empty).toEqual({ artifacts: [], annotations: 0, reports: 0, viewAudits: 0 });
    expect(await PublishedArtifact.countDocuments({ deletedAt: null })).toBe(1);

    const purge = () =>
      purgeOwnerPublishedArtifactsBySource(
        'owner1',
        { kind: 'replyMessage', sessionId: 's1', messageIds: ['m1'] },
        { deletedBy: 'owner1' }
      );
    expect((await purge()).artifacts).toHaveLength(1);
    const rerun = await purge();
    expect(rerun).toEqual({ artifacts: [], annotations: 0, reports: 0, viewAudits: 0 });
  });
});
