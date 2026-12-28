// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { Organization, OrganizationAuditEventModel, PublishedArtifact, User } from '@bike4mind/database';
import { purgeOwnerPublishedArtifacts } from '@bike4mind/database/models/content/purgeOwnerPublishedArtifacts';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  invalidate: vi.fn(),
  invalidateMany: vi.fn(),
  invalidateOrg: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({
    upload: async (data: Buffer | string, key: string) => {
      h.objects.set(key, Buffer.from(data));
      return key;
    },
    download: async (key: string) => {
      const data = h.objects.get(key);
      if (!data) throw new Error('Object not found');
      return data;
    },
    delete: async (key: string) => void h.objects.delete(key),
    getSignedUrl: async (key: string) => `https://storage.test/${key}`,
    generateSignedUrl: async (key: string) => `https://storage.test/${key}`,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/publishThumbnails', () => ({
  enqueuePublishThumbnail: vi.fn(),
  deletePublishThumbnails: vi.fn(),
}));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', () => ({
  invalidatePublishCdn: h.invalidate,
  invalidatePublishCdnMany: h.invalidateMany,
  invalidateOrganizationPagesCdn: h.invalidateOrg,
  toCacheTarget: (page: { source: { kind: string } }) => ({ ...page, sourceKind: page.source.kind }),
}));
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: vi.fn() }));
vi.mock('./checkPublishQuota', () => ({
  archivedVersionBytes: () => 0,
  checkPublishQuota: async () => ({ ok: true }),
}));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: async () => ({ refund: vi.fn() }) }));

import { SLUG_OWNED_BY_OTHER } from '@bike4mind/common';
import { createBundleUpload, finalizeBundle } from './publishBundle';
import { settlePublication } from './settlePublication';
import { deletePublishedPage, unpublishArtifactPages, updatePublishedPage } from './managePublishedPages';
import { excludeNonLiveOwners, loadLivePublisher } from './loadLiveOwner';
import { listPublishedPages } from './listPublishedPages';
import { findOfficialPost } from './findOfficialPost';
import { loadOfficialByline } from './officialByline';
import { mayManagePublication, ownerLivePublicationsFilter } from './publicationControl';

const OWNER = '650000000000000000000001';
const MANAGER = '650000000000000000000002';
const AUTHOR = '650000000000000000000003';
const MEMBER = '650000000000000000000004';
const ORG = '65000000000000000000000a';
const HTML = '<!doctype html><html><head></head><body>POST</body></html>';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const actor = (id: string, isAdmin = false) => ({
  id,
  isAdmin,
  organizationId: ORG,
  createdAt: new Date('2025-01-01'),
});

let mongo: Awaited<ReturnType<typeof createMongoServer>>;
beforeAll(async () => {
  mongo = await createMongoServer();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  await PublishedArtifact.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  h.objects.clear();
  await Promise.all([
    User.deleteMany({}),
    PublishedArtifact.deleteMany({}),
    OrganizationAuditEventModel.collection.deleteMany({}),
    Organization.collection.deleteMany({}),
  ]);
  await User.collection.insertMany(
    [OWNER, MANAGER, AUTHOR, MEMBER].map(id => ({ _id: new Types.ObjectId(id), username: id, name: `User ${id}` }))
  );
  await Organization.collection.insertOne({
    _id: new Types.ObjectId(ORG),
    name: 'Acme',
    userId: OWNER,
    users: [MANAGER, AUTHOR, MEMBER].map(userId => ({ userId, permissions: ['read'] })),
    adminUserIds: [MANAGER],
    publisherUserIds: [AUTHOR],
    officialPublishing: { enabled: true, verifiedAt: new Date() },
    slug: 'acme',
    deletedAt: null,
  });
});

const setOrg = (set: Record<string, unknown>) =>
  Organization.collection.updateOne({ _id: new Types.ObjectId(ORG) }, { $set: set });

async function upload(userId: string, over: Record<string, unknown> = {}) {
  const { draftId } = await createBundleUpload({
    user: actor(userId),
    logger,
    tier: 'organization',
    scopeId: ORG,
    slug: 'hello',
    title: 'Hello',
    visibility: 'public',
    publishedAs: 'organization',
    source: { kind: 'bundle', artifactId: 'artifact-1' },
    files: [{ path: 'index.html', size: HTML.length, mimeType: 'text/html' }],
    ...over,
  } as Parameters<typeof createBundleUpload>[0]);
  h.objects.set(`drafts/${draftId}/index.html`, Buffer.from(HTML));
  return draftId;
}
const finalize = (userId: string, draftId: string) => finalizeBundle({ user: actor(userId), logger, draftId });
const publish = async (userId = AUTHOR, over: Record<string, unknown> = {}) =>
  finalize(userId, await upload(userId, over));
const page = async (publicId: string) => {
  const found = await PublishedArtifact.findOne({ publicId });
  if (!found) throw new Error('Expected a page');
  return found;
};
const auditActions = async () =>
  (await OrganizationAuditEventModel.find({ organizationId: ORG }).sort({ _id: 1 }).lean()).map(event => event.action);

describe('publishing as an organization', () => {
  it('lets a publisher create and update an official post, and audits both', async () => {
    const first = await publish();
    expect(await page(first.publicId)).toMatchObject({
      publishedAs: 'organization',
      ownerId: AUTHOR,
      tier: 'organization',
      scopeId: ORG,
      visibility: 'public',
    });
    expect((await publish()).publicId).toBe(first.publicId);
    expect(await auditActions()).toEqual(['official_post.published', 'official_post.updated']);
  });

  it('refuses a plain member and a platform admin who is not a publisher', async () => {
    await expect(upload(MEMBER)).rejects.toMatchObject({ statusCode: 403 });
    await expect(upload(MEMBER, { user: actor(MEMBER, true) })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('refuses finalize when the publisher was removed after the upload', async () => {
    const draftId = await upload(AUTHOR);
    await setOrg({ publisherUserIds: [] });
    await expect(finalize(AUTHOR, draftId)).rejects.toMatchObject({ statusCode: 403 });
    expect(await PublishedArtifact.countDocuments({})).toBe(0);
  });

  it.each([
    ['a non-public visibility', { visibility: 'organization' }],
    ['a user-tier address', { tier: 'user', scopeId: AUTHOR }],
  ])('refuses %s', async (_label, over) => {
    await expect(upload(AUTHOR, over)).rejects.toMatchObject({ statusCode: 400 });
  });

  it('keeps an address with the publisher it was created under', async () => {
    // The code the web client answers by retrying with a unique slug.
    const taken = { statusCode: 409, additionalInfo: { errorCode: SLUG_OWNED_BY_OTHER } };
    await publish();
    await expect(upload(AUTHOR, { publishedAs: undefined })).rejects.toMatchObject(taken);
    await publish(AUTHOR, { publishedAs: undefined, slug: 'mine' });
    await expect(upload(AUTHOR, { slug: 'mine' })).rejects.toMatchObject(taken);
  });
});

describe('republishing a reply', () => {
  const settle = (over: Record<string, unknown> = {}) =>
    settlePublication({
      ownerId: AUTHOR,
      ownerCreatedAt: new Date('2025-01-01'),
      source: { kind: 'reply', sessionId: 's1', messageId: 'm1' },
      tier: 'user',
      scopeId: AUTHOR,
      visibility: 'private',
      title: 'Reply',
      renderedBody: 'body',
      logger,
      ...over,
    } as Parameters<typeof settlePublication>[0]);

  it('keeps the official and the personal record apart, and a private one never narrows the official', async () => {
    await settle({ tier: 'organization', scopeId: ORG, visibility: 'public', publishedAs: 'organization' });
    await settle();
    await settle();
    const rows = await PublishedArtifact.find({ deletedAt: null }).lean();
    expect(rows.map(row => [row.publishedAs ?? 'person', row.visibility]).sort()).toEqual([
      ['organization', 'public'],
      ['person', 'private'],
    ]);
  });
});

describe('finding the official post a publish would update', () => {
  const find = (userId: string, source: Parameters<typeof findOfficialPost>[0]['source'] = { slug: 'hello' }) =>
    findOfficialPost({ organizationId: ORG, userId, source });

  it('finds the post at the address for every publisher, as a publish by them updates it', async () => {
    const { publicId } = await publish();
    await PublishedArtifact.updateOne({ publicId }, { $set: { commentPolicy: 'restricted', discoverable: true } });
    const stored = { publicId, commentPolicy: 'restricted', discoverable: true };
    expect(await find(AUTHOR)).toEqual(stored);
    expect(await find(OWNER)).toEqual(stored);
    expect(
      await findOfficialPost({ organizationId: ORG.toUpperCase(), userId: OWNER, source: { slug: 'hello' } })
    ).toEqual(stored);
    expect((await publish(OWNER)).publicId).toBe(publicId);
    expect(await find(AUTHOR, { slug: 'other' })).toBeNull();
  });

  it('finds a reply post for its author only, since another publisher makes a new one', async () => {
    const reply = await PublishedArtifact.create({
      publicId: 'reply-post',
      ownerId: AUTHOR,
      tier: 'organization',
      scopeId: ORG,
      publishedAs: 'organization',
      slug: 'reply-post',
      title: 'Reply',
      visibility: 'public',
      source: { kind: 'reply', sessionId: 's1', messageId: 'm1' },
      publishedAt: new Date(),
    });
    expect(await find(AUTHOR, { messageId: 'm1' })).toMatchObject({ publicId: reply.publicId });
    expect(await find(OWNER, { messageId: 'm1' })).toBeNull();
  });

  it('finds nothing for someone who may not publish, or while official publishing is off', async () => {
    await publish();
    expect(await find(MEMBER)).toBeNull();
    await setOrg({ 'officialPublishing.enabled': false });
    expect(await find(AUTHOR)).toBeNull();
  });

  it('never returns a personal page or a removed post', async () => {
    const { publicId } = await publish(AUTHOR, { publishedAs: undefined, visibility: 'organization' });
    expect(await find(AUTHOR)).toBeNull();
    await PublishedArtifact.updateOne({ publicId }, { $set: { publishedAs: 'organization', deletedAt: new Date() } });
    expect(await find(AUTHOR)).toBeNull();
  });
});

describe('managing an official post', () => {
  it('gives an author who is no longer a publisher no way to edit or remove it', async () => {
    const { publicId } = await publish();
    await setOrg({ publisherUserIds: [] });
    const user = actor(AUTHOR);
    await expect(updatePublishedPage({ user, logger, publicId, patch: { title: 'Mine' } })).rejects.toMatchObject({
      statusCode: 403,
    });
    await expect(deletePublishedPage({ user, logger, publicId })).rejects.toMatchObject({ statusCode: 403 });
    await expect(upload(AUTHOR)).rejects.toMatchObject({ statusCode: 403 });
    expect(await mayManagePublication(await page(publicId), user)).toBe(false);
  });

  it('refuses to make it private, gate it, or list it in Explore', async () => {
    const { publicId } = await publish();
    const edit = (patch: Parameters<typeof updatePublishedPage>[0]['patch']) =>
      updatePublishedPage({ user: actor(AUTHOR), logger, publicId, patch });
    await expect(edit({ visibility: 'private' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(edit({ accessGate: { kind: 'passphrase', passphrase: 'long-enough' } })).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(edit({ listedInExplore: true })).rejects.toMatchObject({ statusCode: 403 });
    expect((await edit({ title: 'Renamed' })).title).toBe('Renamed');
  });

  it('lets a team manager unpublish but not edit, even while official publishing is off', async () => {
    const { publicId } = await publish();
    await setOrg({ 'officialPublishing.enabled': false });
    const user = actor(MANAGER);
    await expect(updatePublishedPage({ user, logger, publicId, patch: { title: 'x' } })).rejects.toMatchObject({
      statusCode: 403,
    });
    await deletePublishedPage({ user, logger, publicId });
    expect((await page(publicId)).deletedAt).toBeTruthy();
    expect(h.invalidate).toHaveBeenCalled();
    expect(await auditActions()).toEqual(['official_post.published', 'official_post.unpublished']);
  });

  it('stays up when the author unpublishes the source artifact', async () => {
    const { publicId } = await publish();
    expect(await unpublishArtifactPages({ user: actor(AUTHOR), logger, artifactId: 'artifact-1' })).toBe(0);
    expect((await page(publicId)).deletedAt).toBeFalsy();
  });
});

describe('serving an official post', () => {
  it('outlives its author account', async () => {
    const { publicId } = await publish();
    await User.collection.deleteOne({ _id: new Types.ObjectId(AUTHOR) });
    await purgeOwnerPublishedArtifacts(AUTHOR, { deletedBy: AUTHOR });
    const post = await page(publicId);
    expect(post.deletedAt).toBeFalsy();
    expect(await loadLivePublisher(post)).toMatchObject({ name: 'Acme' });
    expect(await excludeNonLiveOwners({ deletedAt: null }, MEMBER)).toBeNull();
  });

  it('credits the author, keeps them after they leave the team, and drops them once their account is not live', async () => {
    const { publicId } = await publish();
    const post = await page(publicId);
    const credited = { organizationName: 'Acme', authorName: `User ${AUTHOR}` };
    expect(await loadOfficialByline(post)).toMatchObject(credited);

    await setOrg({ users: [], publisherUserIds: [] });
    expect(await loadOfficialByline(post)).toMatchObject(credited);

    const author = { _id: new Types.ObjectId(AUTHOR) };
    await User.collection.updateOne(author, { $set: { 'moderation.status': 'suspended' } });
    expect(await loadOfficialByline(post)).toEqual({ organizationName: 'Acme', feedPath: '/o/acme' });
    await User.collection.deleteOne(author);
    expect(await loadOfficialByline(post)).toEqual({ organizationName: 'Acme', feedPath: '/o/acme' });
  });

  it('never credits a login handle or an email address', async () => {
    const { publicId } = await publish();
    const post = await page(publicId);
    for (const name of [AUTHOR, 'author@example.com']) {
      await User.collection.updateOne({ _id: new Types.ObjectId(AUTHOR) }, { $set: { name } });
      expect((await loadOfficialByline(post))?.authorName).toBeUndefined();
    }
  });

  it('has no byline for a personal page', async () => {
    const { publicId } = await publish(AUTHOR, { publishedAs: undefined, slug: 'mine' });
    expect(await loadOfficialByline(await page(publicId))).toBeNull();
  });

  it('goes dark when official publishing is off and comes back when it is on again', async () => {
    const { publicId } = await publish();
    await setOrg({ 'officialPublishing.enabled': false });
    expect(await loadLivePublisher(await page(publicId))).toBeNull();
    const gate = await excludeNonLiveOwners({ deletedAt: null }, MEMBER);
    expect(await PublishedArtifact.countDocuments({ $and: [{ deletedAt: null }, gate ?? {}] })).toBe(0);
    await setOrg({ 'officialPublishing.enabled': true });
    expect(await loadLivePublisher(await page(publicId))).toMatchObject({ name: 'Acme' });
  });

  it('lists and serves a post published under an uppercase spelling of the organization id', async () => {
    const { publicId } = await publish(AUTHOR, { scopeId: ORG.toUpperCase() });
    const post = await page(publicId);
    expect(post.scopeId).toBe(ORG);
    expect(await loadLivePublisher(post)).toMatchObject({ name: 'Acme' });
    expect(await excludeNonLiveOwners({ deletedAt: null }, MEMBER)).toBeNull();
    // The same address, so the usual spelling updates the post instead of making a second one.
    expect((await publish()).publicId).toBe(publicId);
  });

  it('agrees with the viewer on a row already stored under the other spelling', async () => {
    const { publicId } = await publish();
    await PublishedArtifact.collection.updateOne({ publicId }, { $set: { scopeId: ORG.toUpperCase() } });
    expect(await loadLivePublisher(await page(publicId))).toMatchObject({ name: 'Acme' });
    expect(await excludeNonLiveOwners({ deletedAt: null }, MEMBER)).toBeNull();
  });

  it("stays out of the author's own library and by-source lookup, and is marked in their page list", async () => {
    const official = await publish();
    const personal = await publish(AUTHOR, { publishedAs: undefined, slug: 'mine' });
    const user = actor(AUTHOR);
    const bySource = await listPublishedPages({ user, sourceArtifactId: 'artifact-1' });
    expect(bySource.items.map(row => row.publicId)).toEqual([personal.publicId]);
    const live = await PublishedArtifact.find(await ownerLivePublicationsFilter(AUTHOR)).lean();
    expect(live.map(row => row.publicId)).toEqual([personal.publicId]);
    const mine = await listPublishedPages({ user, mine: true });
    expect(mine.items.find(row => row.publicId === official.publicId)).toMatchObject({
      publishedAs: 'organization',
    });
    expect(mine.items).toHaveLength(2);
  });

  it('drops the cached copies of every live official post, and only those', async () => {
    const { invalidateOfficialPostsCdn } =
      await import('@bike4mind/server-utils/services/publish/invalidateOfficialPostsCdn');
    const { publicId } = await publish();
    await publish(AUTHOR, { publishedAs: undefined, slug: 'mine' });
    await PublishedArtifact.updateOne({ publicId }, { $set: { 'source.kind': 'reply' } });
    await invalidateOfficialPostsCdn(ORG, logger);
    expect(h.invalidateOrg).not.toHaveBeenCalled();
    expect(h.invalidateMany.mock.calls[0][0]).toEqual([expect.objectContaining({ publicId })]);

    // Bundles go through the two per-organization wildcards, never one request each.
    await publish(AUTHOR, { slug: 'second' });
    h.invalidateMany.mockClear();
    await invalidateOfficialPostsCdn(ORG.toUpperCase(), logger);
    expect(h.invalidateOrg).toHaveBeenCalledExactlyOnceWith(ORG, logger);
    expect(h.invalidateMany.mock.calls[0][0]).toEqual([expect.objectContaining({ publicId })]);
  });
});
