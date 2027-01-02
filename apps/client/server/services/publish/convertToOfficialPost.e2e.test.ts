// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import { Organization, OrganizationAuditEventModel, PublishedArtifact, User } from '@bike4mind/database';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const h = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  /** Set to fail a storage call for a matching key. */
  failOn: null as null | ((operation: 'upload' | 'copy', key: string) => boolean),
  invalidate: vi.fn(),
  invalidateMany: vi.fn(),
  invalidateOrg: vi.fn(),
  /** Runs before a storage upload, to interleave another request. */
  onUpload: null as null | ((key: string) => Promise<void>),
  publicLink: vi.fn(),
  quota: vi.fn(),
  consume: vi.fn(),
  refund: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getPublishedArtifactsStorage: () => ({
    upload: async (data: Buffer | string, key: string) => {
      await h.onUpload?.(key);
      if (h.failOn?.('upload', key)) throw new Error('storage down');
      h.objects.set(key, Buffer.from(data));
      return key;
    },
    download: async (key: string) => {
      const data = h.objects.get(key);
      if (!data) throw new Error('Object not found');
      return data;
    },
    copy: async (from: string, to: string) => {
      if (h.failOn?.('copy', to)) throw new Error('storage down');
      const data = h.objects.get(from);
      if (!data) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      h.objects.set(to, data);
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
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: h.publicLink }));
vi.mock('./checkPublishQuota', () => ({ archivedVersionBytes: () => 0, checkPublishQuota: h.quota }));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: h.consume }));

import { SLUG_OWNED_BY_OTHER } from '@bike4mind/common';
import { convertToOfficialPost, type ConvertToOfficialPostInput } from './convertToOfficialPost';
import { findPostByFormerAddress } from './formerAddress';
import { findOfficialPost } from './findOfficialPost';
import { listPublishedPages } from './listPublishedPages';
import { deletePublishedPage, updatePublishedPage } from './managePublishedPages';
import { createBundleUpload, finalizeBundle } from './publishBundle';
import { publishStoredArtifact, republishStoredArtifact, unpublishStoredArtifact } from './publishStoredArtifact';
import { restorePublishedVersion } from './restorePublishedVersion';
import { settlePublication } from './settlePublication';

const OWNER = '650000000000000000000001';
const AUTHOR = '650000000000000000000003';
const MEMBER = '650000000000000000000004';
const ORG = '65000000000000000000000a';
const OTHER_ORG = '65000000000000000000000b';
const PUBLISHED_AT = new Date('2026-01-02T03:04:05.000Z');
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const actor = (id: string, isAdmin = false) => ({
  id,
  isAdmin,
  organizationId: ORG,
  createdAt: new Date('2025-01-01'),
});
const html = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`;
const ASSET = 'body { color: black; }';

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
  h.failOn = null;
  h.onUpload = null;
  h.publicLink.mockReset();
  h.quota.mockReset().mockResolvedValue({ ok: true });
  h.consume.mockReset().mockResolvedValue({ refund: h.refund });
  await Promise.all([
    User.deleteMany({}),
    PublishedArtifact.deleteMany({}),
    OrganizationAuditEventModel.collection.deleteMany({}),
    Organization.collection.deleteMany({}),
  ]);
  await User.collection.insertMany(
    [OWNER, AUTHOR, MEMBER].map(id => ({ _id: new Types.ObjectId(id), username: id, name: `User ${id}` }))
  );
  await Organization.collection.insertMany(
    [ORG, OTHER_ORG].map(id => ({
      _id: new Types.ObjectId(id),
      name: `Org ${id}`,
      userId: OWNER,
      users: [AUTHOR, MEMBER].map(userId => ({ userId, permissions: ['read'] })),
      adminUserIds: [],
      publisherUserIds: [AUTHOR],
      officialPublishing: { enabled: true, verifiedAt: new Date() },
      deletedAt: null,
    }))
  );
});
afterEach(() => vi.restoreAllMocks());

const setOrg = (set: Record<string, unknown>) =>
  Organization.collection.updateOne({ _id: new Types.ObjectId(ORG) }, { $set: set });

async function publish(body: string, over: Record<string, unknown> = {}, userId = AUTHOR) {
  const content = html(body);
  const { draftId } = await createBundleUpload({
    user: actor(userId),
    logger,
    tier: 'user',
    scopeId: userId,
    slug: 'hello',
    title: 'Hello',
    visibility: 'public',
    source: { kind: 'bundle', artifactId: 'artifact-1' },
    files: [
      { path: 'index.html', size: content.length, mimeType: 'text/html' },
      { path: 'style.css', size: ASSET.length, mimeType: 'text/css' },
    ],
    ...over,
  } as Parameters<typeof createBundleUpload>[0]);
  h.objects.set(`drafts/${draftId}/index.html`, Buffer.from(content));
  h.objects.set(`drafts/${draftId}/style.css`, Buffer.from(ASSET));
  return finalizeBundle({ user: actor(userId), logger, draftId });
}

/** A personal page with two versions, views and a fixed publish date. */
async function personalPage(set: Record<string, unknown> = {}) {
  await publish('one');
  const { publicId } = await publish('two');
  await PublishedArtifact.collection.updateOne(
    { publicId },
    { $set: { viewCount: 7, publishedAt: PUBLISHED_AT, ...set } }
  );
  return publicId;
}

const convert = (publicId: string, over: Partial<ConvertToOfficialPostInput> = {}) =>
  convertToOfficialPost({ user: actor(AUTHOR), publicId, organizationId: ORG, logger, ...over });

const page = async (publicId: string) => {
  const found = await PublishedArtifact.findOne({ publicId }).lean();
  if (!found) throw new Error('Expected a page');
  return found;
};
const keysUnder = (prefix: string) => [...h.objects.keys()].filter(key => key.startsWith(prefix));
const servedHtml = async (publicId: string) => {
  const { storageKeyPrefix, indexObjectPath } = await page(publicId);
  return h.objects.get(`${storageKeyPrefix}${indexObjectPath ?? 'index.html'}`)?.toString();
};
const auditActions = async (organizationId = ORG) =>
  (await OrganizationAuditEventModel.find({ organizationId }).sort({ _id: 1 }).lean()).map(event => event.action);

const PERSONAL = { tier: 'user', scopeId: AUTHOR, slug: 'hello' } as const;
const OFFICIAL = { tier: 'organization', scopeId: ORG, slug: 'hello' } as const;

describe('converting a personal page', () => {
  it('keeps the record and moves its address and files', async () => {
    const publicId = await personalPage();
    const before = await page(publicId);
    const archives = (prefix: string) => keysUnder(`${prefix}versions/`).map(key => key.slice(prefix.length));
    const archived = archives(`user/${AUTHOR}/hello/`);
    expect(archived).toHaveLength(1);
    h.invalidate.mockClear();
    h.publicLink.mockClear();
    h.quota.mockClear();

    const result = await convert(publicId, { slug: 'launch' });

    expect(h.publicLink).toHaveBeenCalledWith(
      expect.objectContaining({ ...OFFICIAL, slug: 'launch', ownerId: AUTHOR })
    );
    expect(h.quota).toHaveBeenCalledWith(
      expect.objectContaining({ orgScopeId: ORG, publishedAs: 'organization', replacing: PERSONAL })
    );

    expect(result).toMatchObject({ publicId, url: `/p/o/${ORG}/launch`, visibility: 'public' });
    const after = await page(publicId);
    expect(after).toMatchObject({
      _id: before._id,
      ownerId: AUTHOR,
      publishedAs: 'organization',
      tier: 'organization',
      scopeId: ORG,
      slug: 'launch',
      viewCount: 7,
      publishedAt: PUBLISHED_AT,
      sha256Index: before.sha256Index,
      previousAddresses: [PERSONAL],
      revisingAt: null,
    });
    expect(after.versions).toEqual(before.versions);
    expect(await servedHtml(publicId)).toContain('two');
    expect(keysUnder(`user/${AUTHOR}/hello/`)).toEqual([]);
    expect(h.objects.get(`organization/${ORG}/launch/style.css`)?.toString()).toBe(ASSET);
    expect(h.invalidate.mock.calls.map(([target]) => target)).toMatchObject([
      PERSONAL,
      { ...OFFICIAL, slug: 'launch' },
    ]);
    expect(archives(`organization/${ORG}/launch/`)).toEqual(archived);
    expect(await auditActions()).toEqual(['official_post.converted']);
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
  });

  it('makes a protected, listed page public, unprotected and unlisted', async () => {
    const publicId = await personalPage({
      visibility: 'private',
      accessGate: { kind: 'passphrase', passphraseHash: 'hash' },
      listedInExplore: true,
      listedForTeam: true,
      agentUpdatePermission: { visibility: 'private', grantedAt: new Date() },
      embedOrigins: ['https://example.com'],
    });
    await convert(publicId);
    const after = await page(publicId);
    expect(after).toMatchObject({
      visibility: 'public',
      accessGate: null,
      listedInExplore: false,
      listedForTeam: false,
      agentUpdatePermission: null,
    });
    expect(after.embedOrigins ?? []).toEqual([]);
  });

  it('ends the sharing of a personal page with a team', async () => {
    const publicId = await personalPage({
      visibility: 'public',
      accessGate: { kind: 'passphrase', passphraseHash: 'hash' },
      listedForTeam: true,
      teamOrganizationId: OTHER_ORG,
    });
    expect((await page(publicId)).teamOrganizationId).toBe(OTHER_ORG);
    await convert(publicId);
    const after = await page(publicId);
    expect(after).toMatchObject({ ...OFFICIAL, listedForTeam: false });
    expect(after.teamOrganizationId).toBeUndefined();
  });

  it('refuses anyone but the owner, a platform admin and another publisher included', async () => {
    const publicId = await personalPage();
    await setOrg({ publisherUserIds: [AUTHOR, MEMBER] });
    for (const user of [actor(MEMBER), actor(OWNER, true)]) {
      await expect(convert(publicId, { user })).rejects.toMatchObject({ statusCode: 403 });
    }
    expect(await page(publicId)).toMatchObject(PERSONAL);
  });

  it.each([
    ['is not a publisher', { publisherUserIds: [] }],
    ['has official publishing switched off', { officialPublishing: { enabled: false } }],
  ])('refuses an owner whose organization role %s', async (_label, set) => {
    const publicId = await personalPage();
    await setOrg(set);
    await expect(convert(publicId)).rejects.toMatchObject({ statusCode: 403 });
    expect(await page(publicId)).toMatchObject(PERSONAL);
  });

  it('is one-way: an official post cannot be converted again, into this or another organization', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    for (const organizationId of [ORG, OTHER_ORG]) {
      await expect(convert(publicId, { organizationId })).rejects.toMatchObject({
        statusCode: 409,
        additionalInfo: { errorCode: 'already_official' },
      });
    }
    expect(await page(publicId)).toMatchObject(OFFICIAL);
  });

  it('keeps a Team page to its own organization and lets it keep its address', async () => {
    const { publicId } = await publish('team', { tier: 'organization', scopeId: ORG, visibility: 'organization' });
    await expect(convert(publicId, { organizationId: OTHER_ORG })).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'other_organization' },
    });
    await convert(publicId);
    expect(await page(publicId)).toMatchObject({ ...OFFICIAL, publishedAs: 'organization', visibility: 'public' });
    expect(await servedHtml(publicId)).toContain('team');
    expect(await findPostByFormerAddress(OFFICIAL)).toBeNull();
  });

  it('refuses a page marked owner-only and leaves it private', async () => {
    const publicId = await personalPage({ ownerOnly: true, visibility: 'private' });
    await expect(convert(publicId)).rejects.toMatchObject({
      statusCode: 400,
      additionalInfo: { errorCode: 'page_owner_only' },
    });
    const kept = await page(publicId);
    expect(kept).toMatchObject({ tier: 'user', scopeId: AUTHOR, slug: 'hello', visibility: 'private' });
    expect(kept.publishedAs).not.toBe('organization');
  });

  it('refuses a page that is marked owner-only while its files are copied', async () => {
    const publicId = await personalPage();
    h.onUpload = async () => {
      await PublishedArtifact.collection.updateOne({ publicId }, { $set: { ownerOnly: true, visibility: 'private' } });
    };
    await expect(convert(publicId)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'page_changed' },
    });
    expect(await page(publicId)).toMatchObject({ tier: 'user', scopeId: AUTHOR, visibility: 'private' });
  });

  it('refuses an address that a post uses now or used before', async () => {
    const taken = { errorCode: 'official_address_taken' };
    await publish('org', { ...OFFICIAL, publishedAs: 'organization', source: { kind: 'bundle' } });
    const publicId = await personalPage();
    await expect(convert(publicId)).rejects.toMatchObject({ statusCode: 409, additionalInfo: taken });

    const moved = await publish('team', { ...OFFICIAL, slug: 'team-page', visibility: 'organization' });
    await convert(moved.publicId, { slug: 'renamed' });
    await expect(convert(publicId, { slug: 'team-page' })).rejects.toMatchObject({ additionalInfo: taken });
    await expect(convert(publicId, { slug: 'Not Valid' })).rejects.toMatchObject({ statusCode: 400 });
    expect(await page(publicId)).toMatchObject(PERSONAL);
  });
});

describe('a conversion that fails part-way', () => {
  async function expectUntouched(publicId: string, files: string[]) {
    expect(await page(publicId)).toMatchObject({ ...PERSONAL, revisingAt: null, viewCount: 7 });
    expect((await page(publicId)).previousAddresses).toBeUndefined();
    expect(await servedHtml(publicId)).toContain('two');
    expect(keysUnder('user/').sort()).toEqual(files);
    expect(keysUnder('organization/')).toEqual([]);
    expect(await auditActions()).toEqual([]);
  }

  it.each(['upload', 'copy'] as const)(
    'leaves the page working when a file %s fails, and can be retried',
    async operation => {
      const publicId = await personalPage();
      const files = keysUnder('user/').sort();
      h.failOn = failed => failed === operation;
      await expect(convert(publicId)).rejects.toThrow('storage down');
      await expectUntouched(publicId, files);

      h.failOn = null;
      await convert(publicId);
      expect(await page(publicId)).toMatchObject(OFFICIAL);
    }
  );

  it.each([
    ["the organization's public link policy", () => h.publicLink.mockRejectedValueOnce(new Error('not allowed'))],
    ['the storage quota', () => h.quota.mockResolvedValueOnce({ ok: false, status: 413, error: 'not allowed' })],
    ['the daily publish allowance', () => h.consume.mockRejectedValueOnce(new Error('not allowed'))],
  ])('is refused by %s, leaving the page and its files alone', async (_label, refuse) => {
    const publicId = await personalPage();
    const files = keysUnder('user/').sort();
    refuse();
    await expect(convert(publicId)).rejects.toThrow('not allowed');
    await expectUntouched(publicId, files);
  });

  it('hands the publish action back once when a file copy fails', async () => {
    const publicId = await personalPage();
    h.refund.mockClear();
    h.failOn = () => true;
    await expect(convert(publicId)).rejects.toThrow('storage down');
    expect(h.refund).toHaveBeenCalledTimes(1);
  });

  it('refuses files that no longer match the manifest', async () => {
    const publicId = await personalPage();
    const { storageKeyPrefix, indexObjectPath } = await page(publicId);
    h.objects.set(`${storageKeyPrefix}${indexObjectPath ?? 'index.html'}`, Buffer.from('tampered'));
    await expect(convert(publicId)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'page_files_unavailable' },
    });
    expect(await page(publicId)).toMatchObject({ ...PERSONAL, revisingAt: null });
    expect(keysUnder('organization/')).toEqual([]);
  });

  it("keeps the other page's files when it takes the address during the copy", async () => {
    const publicId = await personalPage();
    const files = keysUnder('user/').sort();
    const winner = `organization/${ORG}/hello/`;
    h.onUpload = async key => {
      if (!key.startsWith(winner)) return;
      h.onUpload = null;
      await PublishedArtifact.collection.insertOne({ ...OFFICIAL, publicId: 'winner', deletedAt: null });
      h.objects.set(`${winner}style.css`, Buffer.from('theirs'));
    };
    await expect(convert(publicId)).rejects.toMatchObject({
      additionalInfo: { errorCode: 'official_address_taken' },
    });
    expect(await page(publicId)).toMatchObject({ ...PERSONAL, revisingAt: null });
    expect(keysUnder('user/').sort()).toEqual(files);
    // Ours alone is removed; the shared keys under the prefix are now the other page's.
    expect(keysUnder(`${winner}revisions/`)).toEqual([]);
    expect(h.objects.has(`${winner}style.css`)).toBe(true);
  });

  it('keeps both copies of the files when the switch cannot be confirmed', async () => {
    const publicId = await personalPage();
    const files = keysUnder('user/').sort();
    const updateOne = PublishedArtifact.updateOne.bind(PublishedArtifact);
    let lost = false;
    vi.spyOn(PublishedArtifact, 'updateOne').mockImplementation(((...args: Parameters<typeof updateOne>) => {
      const isSwitch = JSON.stringify(args[1] ?? {}).includes('previousAddresses');
      if (!isSwitch && !lost) return updateOne(...args);
      return (async () => {
        if (isSwitch) await updateOne(...args);
        lost = true;
        throw new Error('connection lost');
      })();
    }) as typeof updateOne);
    await expect(convert(publicId)).rejects.toThrow('connection lost');
    expect(keysUnder('user/').sort()).toEqual(files);
    expect(await servedHtml(publicId)).toContain('two');
  });

  it('takes over a lock left behind by an earlier request', async () => {
    const publicId = await personalPage({ revisingAt: new Date(Date.now() - 10 * 60_000) });
    await convert(publicId);
    expect(await page(publicId)).toMatchObject({ ...OFFICIAL, revisingAt: null });
  });

  it('refuses a page another request is changing', async () => {
    const publicId = await personalPage({ revisingAt: new Date() });
    await expect(convert(publicId)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'page_changed' },
    });
    expect(await page(publicId)).toMatchObject(PERSONAL);
  });

  const failSwitch = (landed: boolean) => {
    const updateOne = PublishedArtifact.updateOne.bind(PublishedArtifact);
    vi.spyOn(PublishedArtifact, 'updateOne').mockImplementation(((...args: Parameters<typeof updateOne>) => {
      const isSwitch = JSON.stringify(args[1] ?? {}).includes('previousAddresses');
      if (!isSwitch) return updateOne(...args);
      return (async () => {
        if (landed) await updateOne(...args);
        throw new Error('connection lost');
      })();
    }) as typeof updateOne);
  };

  it('leaves the page working when the record write fails', async () => {
    const publicId = await personalPage();
    const files = keysUnder('user/').sort();
    failSwitch(false);
    await expect(convert(publicId)).rejects.toThrow('connection lost');
    await expectUntouched(publicId, files);
  });

  it('finishes when the record write landed but its answer was lost', async () => {
    const publicId = await personalPage();
    failSwitch(true);
    await convert(publicId);
    expect(await page(publicId)).toMatchObject(OFFICIAL);
    expect(await servedHtml(publicId)).toContain('two');
    expect(await auditActions()).toEqual(['official_post.converted']);
  });

  it('converts once when two requests race', async () => {
    const publicId = await personalPage();
    const results = await Promise.allSettled([convert(publicId), convert(publicId)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await page(publicId)).previousAddresses).toEqual([PERSONAL]);
    expect(await servedHtml(publicId)).toContain('two');
  });
});

describe('a settings change that overlaps a conversion', () => {
  it('is refused, so the post stays public', async () => {
    const publicId = await personalPage();
    const save = PublishedArtifact.prototype.save;
    vi.spyOn(PublishedArtifact.prototype, 'save').mockImplementationOnce(async function (
      this: InstanceType<typeof PublishedArtifact>
    ) {
      await convert(publicId);
      return save.call(this);
    });
    await expect(
      updatePublishedPage({ user: actor(AUTHOR) as never, logger, publicId, patch: { visibility: 'private' } })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await page(publicId)).toMatchObject({ ...OFFICIAL, visibility: 'public' });
  });
});

describe('an unpublish that overlaps a conversion', () => {
  it.each([
    ['the publish page', (publicId: string) => deletePublishedPage({ user: actor(AUTHOR), publicId, logger })],
    ['the v1 path', () => unpublishStoredArtifact({ user: actor(AUTHOR), artifactId: 'artifact-1', logger })],
  ])('through %s is refused, so no post comes down unrecorded', async (_label, unpublish) => {
    const publicId = await personalPage();
    const save = PublishedArtifact.prototype.save;
    vi.spyOn(PublishedArtifact.prototype, 'save').mockImplementationOnce(async function (
      this: InstanceType<typeof PublishedArtifact>
    ) {
      await convert(publicId);
      return save.call(this);
    });
    await expect(unpublish(publicId)).rejects.toMatchObject({ statusCode: 409 });
    expect((await page(publicId)).deletedAt ?? null).toBeNull();
    expect(await auditActions()).toEqual(['official_post.converted']);
  });
});

describe('a publish that overlaps a conversion', () => {
  const team = { tier: 'organization', scopeId: ORG, visibility: 'organization' } as const;

  it('does not take a converted Team page back to its team', async () => {
    const { publicId } = await publish('one', team);
    // The upload asks for quota once, then finalize: the conversion lands after finalize has read the page.
    h.quota.mockResolvedValueOnce({ ok: true }).mockImplementationOnce(async () => {
      await convert(publicId);
      return { ok: true };
    });
    await expect(publish('two', team)).rejects.toMatchObject({ statusCode: 409 });
    expect(await page(publicId)).toMatchObject({ publishedAs: 'organization', visibility: 'public' });
    expect(await servedHtml(publicId)).toContain('one');
  });

  it('refuses a conversion while a publish is replacing the files', async () => {
    const { publicId } = await publish('one', team);
    let refused: unknown;
    h.onUpload = async key => {
      if (key.startsWith('drafts/')) return;
      h.onUpload = null;
      refused = await convert(publicId).catch((error: unknown) => error);
    };
    await publish('two', team);
    expect(refused).toMatchObject({ additionalInfo: { errorCode: 'page_changed' } });
    expect(await page(publicId)).toMatchObject({ visibility: 'organization', revisingAt: null });
    expect(await servedHtml(publicId)).toContain('two');
  });

  it('releases the page when the files cannot be written', async () => {
    const { publicId } = await publish('one', team);
    h.failOn = (operation, key) => operation === 'upload' && key.endsWith('/hello/style.css');
    await expect(publish('two', team)).rejects.toThrow('storage down');
    expect(await page(publicId)).toMatchObject({ revisingAt: null });
  });

  it('refuses to replace the files while another request holds the page', async () => {
    const { publicId } = await publish('one', team);
    const revisingAt = new Date();
    await PublishedArtifact.collection.updateOne({ publicId }, { $set: { revisingAt } });
    await expect(publish('two', team)).rejects.toMatchObject({ statusCode: 409 });
    expect(await page(publicId)).toMatchObject({ revisingAt });
    expect(await servedHtml(publicId)).toContain('one');
  });

  it('takes over a lock left behind by an earlier request', async () => {
    const { publicId } = await publish('one', team);
    await PublishedArtifact.collection.updateOne(
      { publicId },
      { $set: { revisingAt: new Date(Date.now() - 10 * 60_000) } }
    );
    await publish('two', team);
    expect(await page(publicId)).toMatchObject({ revisingAt: null });
    expect(await servedHtml(publicId)).toContain('two');
  });

  it('releases the page when the record cannot be written', async () => {
    const { publicId } = await publish('one', team);
    vi.spyOn(PublishedArtifact, 'findOneAndUpdate').mockImplementationOnce((() =>
      Promise.reject(new Error('connection lost'))) as unknown as typeof PublishedArtifact.findOneAndUpdate);
    await expect(publish('two', team)).rejects.toThrow('connection lost');
    expect(await page(publicId)).toMatchObject({ revisingAt: null });
  });

  it('refuses a draft whose address was vacated while it was being finalized', async () => {
    const publicId = await personalPage();
    const content = html('late');
    const { draftId } = await createBundleUpload({
      user: actor(AUTHOR),
      logger,
      ...PERSONAL,
      title: 'Hello',
      visibility: 'public',
      source: { kind: 'bundle', artifactId: 'artifact-2' },
      files: [{ path: 'index.html', size: content.length, mimeType: 'text/html' }],
    } as Parameters<typeof createBundleUpload>[0]);
    h.objects.set(`drafts/${draftId}/index.html`, Buffer.from(content));
    // Lands between the first address check and the lookup of the page at the address.
    const findOne = PublishedArtifact.findOne.bind(PublishedArtifact);
    vi.spyOn(PublishedArtifact, 'findOne').mockImplementationOnce(((...args: Parameters<typeof findOne>) => ({
      select: (fields: string) => ({
        lean: async () => {
          await convert(publicId);
          return findOne(...args)
            .select(fields)
            .lean();
        },
      }),
    })) as unknown as typeof findOne);
    await expect(finalizeBundle({ user: actor(AUTHOR), logger, draftId })).rejects.toMatchObject({ statusCode: 409 });
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
  });
});

describe('a restore that overlaps a conversion', () => {
  it('is refused, so the post keeps its content', async () => {
    const team = { tier: 'organization', scopeId: ORG, visibility: 'organization' } as const;
    await publish('one', team);
    const { publicId } = await publish('two', team);
    // The conversion lands after the restore has read the page, and before it takes the lock.
    const findOneAndUpdate = PublishedArtifact.findOneAndUpdate.bind(PublishedArtifact);
    vi.spyOn(PublishedArtifact, 'findOneAndUpdate').mockImplementationOnce(((
      ...args: Parameters<typeof findOneAndUpdate>
    ) => convert(publicId).then(() => findOneAndUpdate(...args))) as unknown as typeof findOneAndUpdate);
    await expect(restorePublishedVersion({ user: actor(AUTHOR), logger, publicId })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await page(publicId)).toMatchObject({ publishedAs: 'organization', revisingAt: null });
    expect(await servedHtml(publicId)).toContain('two');
  });
});

describe('the former address', () => {
  it('names the post, and stays reserved after the post is unpublished', async () => {
    const publicId = await personalPage();
    await convert(publicId, { slug: 'launch' });
    expect(await findPostByFormerAddress(PERSONAL)).toMatchObject({
      publicId,
      slug: 'launch',
      publishedAs: 'organization',
      deletedAt: null,
    });

    await deletePublishedPage({ user: actor(AUTHOR), publicId, logger });
    expect((await findPostByFormerAddress(PERSONAL))?.deletedAt).toBeInstanceOf(Date);
    await expect(publish('again')).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: SLUG_OWNED_BY_OTHER },
    });
  });

  it('refuses a page from another source and a create-only publish', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    await expect(publish('other', { source: { kind: 'bundle', artifactId: 'artifact-2' } })).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(publish('fresh', { createOnly: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(await servedHtml(publicId)).toContain('two');
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
  });

  it('refuses a draft that was uploaded before the page moved away', async () => {
    const publicId = await personalPage();
    const content = html('late');
    const { draftId } = await createBundleUpload({
      user: actor(AUTHOR),
      logger,
      ...PERSONAL,
      title: 'Hello',
      visibility: 'public',
      source: { kind: 'bundle', artifactId: 'artifact-2' },
      files: [{ path: 'index.html', size: content.length, mimeType: 'text/html' }],
    } as Parameters<typeof createBundleUpload>[0]);
    h.objects.set(`drafts/${draftId}/index.html`, Buffer.from(content));
    await convert(publicId);
    await expect(finalizeBundle({ user: actor(AUTHOR), logger, draftId })).rejects.toMatchObject({ statusCode: 409 });
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
  });
});

describe('later updates from the source', () => {
  const artifact = { id: 'artifact-1', type: 'html' as const, title: 'Hello', version: 3 };
  const stored = { user: actor(AUTHOR), artifact, content: html('three'), logger };

  it('land on the post when the web app publishes to the old address', async () => {
    const publicId = await personalPage();
    await convert(publicId, { slug: 'launch' });
    const updated = await publish('three');
    expect(updated).toMatchObject({ publicId, url: `/p/o/${ORG}/launch` });
    expect(await servedHtml(publicId)).toContain('three');
    expect(await page(publicId)).toMatchObject({ publishedAs: 'organization', slug: 'launch' });
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
    expect(await auditActions()).toEqual(['official_post.converted', 'official_post.updated']);
  });

  it('land on the post through the v1 path, which can also unpublish it', async () => {
    const publicId = await personalPage();
    await convert(publicId, { slug: 'launch' });
    expect(await republishStoredArtifact(stored)).toMatchObject({
      publicId,
      slug: 'launch',
      path: `/p/o/${ORG}/launch`,
    });
    expect(await servedHtml(publicId)).toContain('three');
    await expect(publishStoredArtifact({ ...stored, visibility: 'public', slug: 'second' })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await PublishedArtifact.countDocuments({})).toBe(1);

    await unpublishStoredArtifact({ user: actor(AUTHOR), artifactId: artifact.id, logger });
    expect((await page(publicId)).deletedAt).toBeInstanceOf(Date);
    expect(await auditActions()).toEqual([
      'official_post.converted',
      'official_post.updated',
      'official_post.unpublished',
    ]);
  });

  it('are refused on both paths once the author may no longer publish, and make no second page', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    await setOrg({ publisherUserIds: [] });
    await expect(publish('three')).rejects.toMatchObject({ statusCode: 403 });
    await expect(republishStoredArtifact(stored)).rejects.toMatchObject({ statusCode: 403 });
    expect(await servedHtml(publicId)).toContain('two');
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
  });

  it('land on the post when published as the organization at another address', async () => {
    const publicId = await personalPage();
    await convert(publicId, { slug: 'launch' });
    const { publicId: another } = await publish('separate', { slug: 'another' });
    expect(another).not.toBe(publicId);
    const source = { slug: 'derived', artifactId: 'artifact-1' };
    expect(await findOfficialPost({ organizationId: ORG, userId: AUTHOR, source })).toMatchObject({ publicId });
    const updated = await publish('three', { ...OFFICIAL, slug: 'derived', publishedAs: 'organization' });
    expect(updated).toMatchObject({ publicId, slug: 'launch' });

    await expect(convert(another)).rejects.toMatchObject({
      additionalInfo: { errorCode: 'official_post_exists' },
    });
    expect(await PublishedArtifact.countDocuments({ publishedAs: 'organization' })).toBe(1);
  });

  it('go by the address when the page has no artifact', async () => {
    const unsourced = { slug: 'report', source: { kind: 'bundle' } };
    const { publicId } = await publish('one', unsourced);
    await convert(publicId);
    expect((await publish('two', unsourced)).publicId).toBe(publicId);
    await setOrg({ publisherUserIds: [] });
    await expect(publish('three', unsourced)).rejects.toMatchObject({ statusCode: 403 });
    expect(await servedHtml(publicId)).toContain('two');
  });

  it('leave the post up when the v1 path unpublishes a personal page of the same artifact', async () => {
    const { publicId: personal } = await publish('old', { slug: 'another' });
    const publicId = await personalPage();
    await convert(publicId);
    await PublishedArtifact.collection.updateOne({ publicId }, { $set: { publishedAt: new Date() } });
    await unpublishStoredArtifact({ user: actor(AUTHOR), artifactId: artifact.id, logger });
    expect((await page(personal)).deletedAt).toBeInstanceOf(Date);
    expect((await page(publicId)).deletedAt ?? null).toBeNull();
  });

  it('refuse a first v1 publish at the address the post left', async () => {
    const publicId = await personalPage();
    await convert(publicId, { slug: 'launch' });
    const other = { ...stored, artifact: { ...artifact, id: 'artifact-2' } };
    await expect(publishStoredArtifact({ ...other, visibility: 'public', slug: 'hello' })).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
  });

  it('leave their derived address behind, so a later publish without a slug takes another', async () => {
    const artifact = { id: 'artifact-9', type: 'html' as const, title: 'Derived', version: 1 };
    const stored = { user: actor(AUTHOR), artifact, content: html('v1'), logger };
    const first = await publishStoredArtifact({ ...stored, visibility: 'public' });
    await convert(first.publicId);
    await unpublishStoredArtifact({ user: actor(AUTHOR), artifactId: artifact.id, logger });
    const second = await publishStoredArtifact({ ...stored, visibility: 'public' });
    expect((await page(second.publicId)).slug).not.toBe((await page(first.publicId)).slug);
  });

  it('answer an author without publishing rights the same way whatever visibility they ask for', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    await setOrg({ publisherUserIds: [] });
    await expect(publish('three', { visibility: 'private' })).rejects.toMatchObject({
      statusCode: 403,
      additionalInfo: { errorCode: SLUG_OWNED_BY_OTHER },
    });
  });

  it('refuse a v1 unpublish once the author may no longer publish', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    await setOrg({ publisherUserIds: [] });
    await expect(
      unpublishStoredArtifact({ user: actor(AUTHOR), artifactId: artifact.id, logger })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await page(publicId)).deletedAt ?? null).toBeNull();
  });

  it("are found by another publisher at the address another author's Team page left", async () => {
    await setOrg({ publisherUserIds: [AUTHOR, MEMBER] });
    const { publicId } = await publish('team', { tier: 'organization', scopeId: ORG, visibility: 'organization' });
    await convert(publicId, { slug: 'renamed' });
    const source = { slug: 'hello', artifactId: 'artifact-1' };
    expect(await findOfficialPost({ organizationId: ORG, userId: MEMBER, source })).toMatchObject({ publicId });
  });

  it('stay on a post already at the derived address, not on the converted one', async () => {
    const publicId = await personalPage();
    await convert(publicId, { slug: 'launch' });
    const at = { ...OFFICIAL, slug: 'derived', publishedAs: 'organization' };
    const { publicId: held } = await publish('held', { ...at, source: { kind: 'bundle', artifactId: 'artifact-2' } });
    expect((await publish('mine', at)).publicId).toBe(held);
    expect(await servedHtml(publicId)).toContain('two');
  });

  it('must stay public', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    await expect(publish('three', { visibility: 'private' })).rejects.toMatchObject({ statusCode: 400 });
    expect(await page(publicId)).toMatchObject({ visibility: 'public' });
  });

  it('find the post in the share lookup only when converted pages are asked for', async () => {
    const publicId = await personalPage();
    await convert(publicId);
    const lookup = (includeConverted: boolean) =>
      listPublishedPages({ user: actor(AUTHOR), sourceArtifactId: 'artifact-1', includeConverted });
    expect((await lookup(true)).items).toMatchObject([{ publicId, publishedAs: 'organization', scopeId: ORG }]);
    expect((await lookup(false)).total).toBe(0);
    await setOrg({ publisherUserIds: [] });
    expect((await lookup(true)).total).toBe(0);
  });
});

describe('a shared reply', () => {
  const reply = (over: Record<string, unknown> = {}) =>
    settlePublication({
      ownerId: AUTHOR,
      isAdmin: false,
      ownerCreatedAt: new Date('2025-01-01'),
      source: { kind: 'reply', sessionId: 's1', messageId: 'm1' },
      tier: 'user',
      scopeId: AUTHOR,
      visibility: 'public',
      title: 'Answer',
      renderedBody: 'first',
      logger,
      ...over,
    } as Parameters<typeof settlePublication>[0]);
  const settle = async (over: Record<string, unknown> = {}) => {
    const result = await reply(over);
    if (!result.ok) throw new Error('Expected a page');
    return result.saved;
  };

  it('keeps its link, and publishing the reply again updates the post', async () => {
    const { publicId } = await settle();
    expect(await convert(publicId, { slug: 'ignored' })).toMatchObject({
      url: `/p/r/${publicId}`,
      slug: `r-${publicId}`,
    });
    expect((await settle({ renderedBody: 'second' })).publicId).toBe(publicId);
    expect(await page(publicId)).toMatchObject({ publishedAs: 'organization', renderedBody: 'second', scopeId: ORG });
    expect(await PublishedArtifact.countDocuments({})).toBe(1);
    expect(await findOfficialPost({ organizationId: ORG, userId: AUTHOR, source: { messageId: 'm1' } })).toMatchObject({
      publicId,
    });

    await expect(reply({ visibility: 'private' })).rejects.toMatchObject({ statusCode: 400 });
    await setOrg({ publisherUserIds: [] });
    await expect(reply({ renderedBody: 'third' })).rejects.toMatchObject({ statusCode: 403 });
    expect(await page(publicId)).toMatchObject({ renderedBody: 'second' });
  });

  it('is not overwritten by a re-publish that was already in flight', async () => {
    const { publicId } = await settle();
    h.consume.mockImplementationOnce(async () => {
      await convert(publicId);
      return { refund: h.refund };
    });
    expect(await reply({ visibility: 'private' })).toMatchObject({ ok: false, status: 409 });
    expect(await page(publicId)).toMatchObject({ tier: 'organization', visibility: 'public' });
  });

  it('keeps the link of a shared file too', async () => {
    const { publicId } = await settle({ source: { kind: 'fabfile', fabFileId: 'f1' } });
    expect(await convert(publicId)).toMatchObject({ url: `/p/f/${publicId}` });
    expect(await page(publicId)).toMatchObject({ publishedAs: 'organization', scopeId: ORG });
  });

  it('is refused when the organization already has a post of it', async () => {
    const { publicId } = await settle();
    await settle({ tier: 'organization', scopeId: ORG, publishedAs: 'organization' });
    await expect(convert(publicId)).rejects.toMatchObject({
      statusCode: 409,
      additionalInfo: { errorCode: 'official_post_exists' },
    });
  });
});
