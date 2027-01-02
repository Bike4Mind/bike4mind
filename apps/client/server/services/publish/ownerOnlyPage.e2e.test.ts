import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { PublishedArtifact, User } from '@bike4mind/database';
import type { Request } from 'express';
import { createRequest } from 'node-mocks-http';
import { listAnnotations } from './annotations';
import { findAdmittedViewerArtifact } from './findAdmittedViewerArtifact';

vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getPublishedArtifactsStorage: () => ({}) }));
vi.mock('@bike4mind/server-utils/utils/publishThumbnails', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/publishThumbnails')>()),
  deletePublishThumbnails: vi.fn(async () => undefined),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({
  assertOutboundActionAllowed: vi.fn(async () => undefined),
}));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: vi.fn(async () => ({ refund: async () => undefined })) }));
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: vi.fn(async () => undefined) }));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/services/publish/invalidatePublishCdn')>()),
  invalidatePublishCdn: vi.fn(async () => undefined),
}));

import {
  deletePublishedPage,
  getPublishedPage,
  isManagePublishedPageError,
  listPublishedPages,
  toLegacyErrorBody,
  updatePublishedPage,
  type PublishedPagePatch,
} from './managePublishedPages';
import { createShareLink, listShareLinks, revokeShareLink } from './shareLinks';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer;
beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

const OWNER = '650000000000000000000001';
const ADMIN = '650000000000000000000002';
const publicId = 'page1';
const viewer = { id: '650000000000000000000003', isAdmin: false };
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const owner = { id: OWNER, isAdmin: false } as never;
const admin = { id: ADMIN, isAdmin: true } as never;
const REFUSAL = { statusCode: 400, additionalInfo: { errorCode: 'page_owner_only' } };

const makePage = (over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId,
    tier: 'user',
    scopeId: OWNER,
    slug: publicId,
    title: 'Page',
    ownerId: OWNER,
    visibility: 'private',
    source: { kind: 'reply' },
    ...over,
  });
const stored = async () => (await PublishedArtifact.findOne({ publicId }).lean())!;
const patch = (change: PublishedPagePatch, user = owner) =>
  updatePublishedPage({ user, logger, publicId, patch: change });
const liveLink = () => ({ _id: new Types.ObjectId(), token: 'TOK', createdAt: new Date() });

describe('an owner-only page', () => {
  it('restricts metadata and Published listings to the owner', async () => {
    await makePage({ ownerOnly: true, visibility: 'public' });

    await expect(getPublishedPage({ publicId })).rejects.toMatchObject({ statusCode: 401 });
    await expect(getPublishedPage({ publicId, user: admin })).rejects.toMatchObject({ statusCode: 403 });
    await expect(getPublishedPage({ publicId, user: viewer })).rejects.toMatchObject({ statusCode: 403 });
    await expect(getPublishedPage({ publicId, user: owner })).resolves.toMatchObject({ isManager: true });

    await expect(listPublishedPages({ user: admin })).resolves.toMatchObject({ items: [], total: 0 });
    await expect(listPublishedPages({ user: viewer })).resolves.toMatchObject({ items: [], total: 0 });
    await expect(listPublishedPages({ user: owner })).resolves.toMatchObject({
      items: [expect.objectContaining({ publicId })],
      total: 1,
    });
  });

  it('returns annotations only to the owner and keeps the response private', async () => {
    await User.collection.insertOne({ _id: new Types.ObjectId(OWNER), username: 'owner' });
    await makePage({ ownerOnly: true, visibility: 'public' });

    await expect(listAnnotations({ publicId, user: admin })).rejects.toMatchObject({ statusCode: 403 });
    await expect(listAnnotations({ publicId, user: owner })).resolves.toMatchObject({ cacheable: false });
  });

  it('requires the owner for viewer admission with an existing share grant', async () => {
    await makePage({ ownerOnly: true, shareTokens: [liveLink()] });
    const req = createRequest<Request>();

    await expect(findAdmittedViewerArtifact(req, '/a/TOK', admin)).resolves.toBeNull();
    await expect(findAdmittedViewerArtifact(req, '/a/TOK', owner)).resolves.toMatchObject({ publicId });
  });
  it.each([
    ['a first link', {}],
    ['a rotated link', { regenerate: true }],
    ['another link', { additional: true }],
  ])('refuses %s, for the owner and for an admin', async (_name, mode) => {
    await makePage({ ownerOnly: true, shareTokens: [liveLink()] });
    await expect(createShareLink({ user: owner, logger, publicId, ...mode })).rejects.toMatchObject(REFUSAL);
    await expect(createShareLink({ user: admin, logger, publicId, ...mode })).rejects.toMatchObject({
      statusCode: 403,
    });
    expect((await stored()).shareTokens).toHaveLength(1);
  });

  it('refuses a link the owner confirmed for an API key', async () => {
    await makePage({ ownerOnly: true });
    const confirmation = { id: 'c1', operation: 'createShareLink' as const, frozen: {} };
    await expect(
      createShareLink({ user: owner, logger, publicId, credential: { confirmation } as never })
    ).rejects.toMatchObject(REFUSAL);
  });

  it.each<[string, PublishedPagePatch]>([
    ['public visibility', { visibility: 'public' }],
    ['organization visibility', { visibility: 'organization' }],
    ['a passphrase gate', { accessGate: { kind: 'passphrase', passphrase: 'long enough' } }],
    ['a domain gate', { accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } }],
  ])('refuses %s with a code in the route body', async (_name, change) => {
    await makePage({ ownerOnly: true });
    const error = await patch(change).catch((e: unknown) => e);
    expect(error).toMatchObject(REFUSAL);
    if (!isManagePublishedPageError(error)) throw new Error('not mapped by the route');
    expect(toLegacyErrorBody(error)).toEqual({
      error: 'This page is private to its owner and cannot be shared.',
      code: 'page_owner_only',
    });
    const page = await stored();
    expect(page.visibility).toBe('private');
    expect(page.accessGate ?? null).toBeNull();
  });

  it('refuses to remove a gate already on it', async () => {
    await makePage({ ownerOnly: true, accessGate: { kind: 'domain', allowedDomains: ['acme.com'] } });
    await expect(patch({ accessGate: null })).rejects.toMatchObject(REFUSAL);
  });

  it('only lets the owner rename the page', async () => {
    await makePage({ ownerOnly: true });
    await expect(patch({ title: 'Other title' }, admin)).rejects.toMatchObject({ statusCode: 403 });
    await expect(patch({ title: 'Renamed' })).resolves.toMatchObject({ title: 'Renamed' });
  });

  it('accepts an update that sends no gate for an ungated page', async () => {
    await makePage({ ownerOnly: true });
    await patch({ title: 'Renamed', accessGate: null });
    expect((await stored()).title).toBe('Renamed');
  });

  it('does not take the marker from an update', async () => {
    await makePage({ ownerOnly: true });
    await patch({ title: 'Renamed', visibility: 'private', ownerOnly: false } as PublishedPagePatch);
    expect(await stored()).toMatchObject({ title: 'Renamed', visibility: 'private', ownerOnly: true });
  });

  it('can be read, have its links revoked and be deleted by its owner', async () => {
    await makePage({ ownerOnly: true, shareTokens: [liveLink()] });
    expect((await getPublishedPage({ user: owner, publicId })).isManager).toBe(true);
    expect(await listShareLinks({ user: owner, logger, publicId })).toHaveLength(1);
    await expect(listShareLinks({ user: admin, logger, publicId })).rejects.toMatchObject({ statusCode: 403 });
    await expect(revokeShareLink({ user: admin, logger, publicId })).rejects.toMatchObject({ statusCode: 403 });
    expect(await revokeShareLink({ user: owner, logger, publicId })).toEqual({ revoked: true, remaining: 0 });
    await deletePublishedPage({ user: owner, logger, publicId });
    expect((await stored()).deletedAt).toBeInstanceOf(Date);
  });

  it('can still be taken down by an admin', async () => {
    await makePage({ ownerOnly: true });
    await deletePublishedPage({ user: admin, logger, publicId });
    expect((await stored()).deletedAt).toBeInstanceOf(Date);
  });
});

describe('an unmarked page', () => {
  it('is shared and made public as before, and an update cannot mark it', async () => {
    await makePage();
    expect((await createShareLink({ user: owner, logger, publicId })).shareLinks).toHaveLength(1);
    await patch({ visibility: 'public', ownerOnly: true } as PublishedPagePatch);
    const page = await stored();
    expect(page.visibility).toBe('public');
    expect(page).not.toHaveProperty('ownerOnly');
  });
});
