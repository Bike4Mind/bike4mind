import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { PublishedArtifact } from '@bike4mind/database';

const { assertOutbound, consume, refund } = vi.hoisted(() => {
  const refund = vi.fn(async () => undefined);
  return { assertOutbound: vi.fn(async () => undefined), refund, consume: vi.fn(async () => ({ refund })) };
});
// Listing behavior runs with the EnableExplore setting on; the off case is its own test below.
const exploreSetting = vi.hoisted(() => ({ on: true }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/middlewares/featureFlag')>()),
  isFeatureEnabled: vi.fn(async (key: string) => key.startsWith('EnableExplore') && exploreSetting.on),
}));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ assertOutboundActionAllowed: assertOutbound }));
vi.mock('./publishRateLimit', () => ({ consumePublishAction: consume }));
vi.mock('./organizationPolicy', () => ({ assertPublicationPublicLink: vi.fn(async () => undefined) }));
vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/services/publish/invalidatePublishCdn')>()),
  invalidatePublishCdn: vi.fn(async () => undefined),
}));

import { updatePublishedPage, type PublishedPagePatch } from './managePublishedPages';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// Against a real database: a listing must never land on a page that stopped being public and ungated,
// or changed owner, between the load and the save.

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
  vi.clearAllMocks();
  await mongoose.connection.dropDatabase();
});

const OWNER = 'owner-1';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

const makePage = (over: Record<string, unknown> = {}) =>
  PublishedArtifact.create({
    publicId: 'pub-1',
    tier: 'user',
    scopeId: OWNER,
    slug: 'page',
    title: 'T',
    ownerId: OWNER,
    visibility: 'public',
    source: { kind: 'bundle' },
    ...over,
  });
const patchPage = (patch: PublishedPagePatch) =>
  updatePublishedPage({ user: { id: OWNER } as never, logger, publicId: 'pub-1', patch });
const stored = async () => (await PublishedArtifact.findOne({ publicId: 'pub-1' }).lean())!;

describe('listing a page in Explore (real database)', () => {
  it('refuses to list a page while Explore is switched off, but still unlists one', async () => {
    exploreSetting.on = false;
    try {
      await makePage();
      await expect(patchPage({ listedInExplore: true })).rejects.toMatchObject({
        statusCode: 403,
        additionalInfo: { errorCode: 'feature_disabled' },
      });
      expect((await stored()).listedInExplore).not.toBe(true);

      await PublishedArtifact.updateOne({ publicId: 'pub-1' }, { $set: { listedInExplore: true } });
      await patchPage({ listedInExplore: false });
      expect((await stored()).listedInExplore).toBe(false);
    } finally {
      exploreSetting.on = true;
    }
  });

  it('lets a platform admin list their own page while Explore is switched off', async () => {
    exploreSetting.on = false;
    try {
      await makePage();
      await updatePublishedPage({
        user: { id: OWNER, isAdmin: true } as never,
        logger,
        publicId: 'pub-1',
        patch: { listedInExplore: true },
      });
      expect((await stored()).listedInExplore).toBe(true);
    } finally {
      exploreSetting.on = true;
    }
  });

  it('lists a public page, and a private page made public in the same request', async () => {
    await makePage();
    await patchPage({ listedInExplore: true });
    expect((await stored()).listedInExplore).toBe(true);

    await patchPage({ visibility: 'private' });
    expect(await stored()).toMatchObject({ visibility: 'private', listedInExplore: false });

    await patchPage({ visibility: 'public', listedInExplore: true });
    expect(await stored()).toMatchObject({ visibility: 'public', listedInExplore: true });
  });

  it.each([
    ['made private', { visibility: 'private' }],
    ['gated', { accessGate: { kind: 'passphrase', passphraseHash: 'x' } }],
    ['handed to another owner', { ownerId: 'owner-2' }],
  ])('answers 409 and lists nothing when the page is %s before the save', async (_label, change) => {
    await makePage();
    // Runs after the page is loaded and checked, before it is saved.
    assertOutbound.mockImplementationOnce(async () => {
      await PublishedArtifact.updateOne({ publicId: 'pub-1' }, { $set: change });
    });

    await expect(patchPage({ listedInExplore: true })).rejects.toMatchObject({ statusCode: 409 });

    expect((await stored()).listedInExplore).toBe(false);
    expect(refund).toHaveBeenCalledOnce();
  });

  it('lists for everyone only when asked, and forgets it once the page leaves Explore', async () => {
    await makePage();
    await patchPage({ listedInExplore: true, exploreAudience: 'everyone' });
    expect(await stored()).toMatchObject({ listedInExplore: true, exploreAudience: 'everyone' });

    await patchPage({ visibility: 'private' });
    await patchPage({ visibility: 'public', listedInExplore: true });
    expect(await stored()).toMatchObject({ listedInExplore: true, exploreAudience: 'members' });
  });

  it('answers 409 when the page is unlisted while its audience is being widened', async () => {
    await makePage({ listedInExplore: true });
    assertOutbound.mockImplementationOnce(async () => {
      await PublishedArtifact.updateOne({ publicId: 'pub-1' }, { $set: { listedInExplore: false } });
    });
    await expect(patchPage({ exploreAudience: 'everyone' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await stored()).not.toHaveProperty('exploreAudience');
  });

  it.each([
    ['narrowing', { visibility: 'private' }],
    ['unlisting', { listedInExplore: false }],
  ] as const)('undoes a listing saved after a %s request loaded the page', async (_label, patch) => {
    const page = await makePage();
    const findOne = vi.spyOn(PublishedArtifact, 'findOne').mockImplementationOnce((() => {
      return (async () => {
        await PublishedArtifact.updateOne(
          { publicId: 'pub-1' },
          { $set: { listedInExplore: true, exploreAudience: 'everyone' } }
        );
        return page;
      })();
    }) as never);

    await patchPage(patch);
    findOne.mockRestore();

    expect(await stored()).toMatchObject(patch);
    expect(await stored()).toMatchObject({ listedInExplore: false, exploreAudience: 'members' });
  });
});
