import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { Request } from 'express';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import { Artifact, artifactRepository, mcpConfirmationRepository, PublishedArtifact } from '@bike4mind/database';
import { artifactService } from '@bike4mind/services';

vi.mock('@bike4mind/server-utils/services/publish/invalidatePublishCdn', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  invalidatePublishCdn: vi.fn(async () => undefined),
  invalidatePublishCdnMany: vi.fn(async () => undefined),
}));
vi.mock('@bike4mind/server-utils/utils/publishThumbnails', () => ({
  deletePublishThumbnails: vi.fn(async () => undefined),
}));

import { unpublishArtifactPages } from '../publish/managePublishedPages';
import { findAdmittedViewerArtifact } from '../publish/findAdmittedViewerArtifact';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

/**
 * DELETE /api/artifacts/[id] with and without `unpublish`, against a real database: the artifact
 * delete takes down the caller's live pages of that artifact, and only those, and the viewer path
 * stops resolving (which /p/... answers as a 404). Consumes the built dist, so
 * `pnpm turbo:core:build` must be current.
 */

const OWNER = 'owner-1';
const OTHER = 'someone-else';
const ARTIFACT_ID = 'artifact-to-delete';
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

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
  await Promise.all([Artifact.deleteMany({}), PublishedArtifact.deleteMany({})]);
});

let seq = 0;
const publish = (artifactId: string, ownerId = OWNER) => {
  seq += 1;
  return PublishedArtifact.create({
    publicId: `pub-${seq}`,
    tier: 'user',
    scopeId: ownerId,
    slug: `page-${seq}`,
    title: artifactId,
    ownerId,
    visibility: 'public',
    source: { kind: 'bundle', artifactId },
    publishedAt: new Date(),
  });
};

const seedArtifact = () =>
  Artifact.collection.insertOne({
    _id: new mongoose.Types.ObjectId(),
    id: ARTIFACT_ID,
    userId: OWNER,
    type: 'html',
    title: 'Pricing page',
    tags: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

// Installs and their S3 bundles are out of scope here: this suite seeds none.
const noInstalls = {
  db: {
    installedApps: {
      transitionStatus: async () => undefined,
      hasLivePin: async () => false,
      pruneRevoked: async () => 0,
    },
    installedAppBundles: { listSourcesByArtifact: async () => ({ sources: [], nextAfterId: null }) },
  },
  storage: {},
} as unknown as Parameters<typeof artifactService.delete>[2]['installedApps'];

const deleteArtifact = (unpublish: boolean) =>
  artifactService.delete(
    OWNER,
    { id: ARTIFACT_ID, hardDelete: false },
    {
      db: { artifacts: artifactRepository },
      installedApps: noInstalls,
      ...(unpublish && {
        livePages: {
          unpublish: (artifactId: string) =>
            unpublishArtifactPages({ user: { id: OWNER } as never, logger, artifactId }),
        },
      }),
    }
  );

const viewerPath = (page: { scopeId: string; slug: string }) => `/p/u/${page.scopeId}/${page.slug}`;
const resolvesOnViewer = async (page: { scopeId: string; slug: string }) =>
  (await findAdmittedViewerArtifact(
    { headers: {}, cookies: {} } as unknown as Request,
    viewerPath(page),
    undefined
  )) !== null;

describe('deleting an artifact with its live pages', () => {
  it('takes down every live page the owner published from it, and nothing else', async () => {
    await seedArtifact();
    const [first, second, othersCopy, unrelated] = [
      await publish(ARTIFACT_ID),
      await publish(ARTIFACT_ID),
      await publish(ARTIFACT_ID, OTHER),
      await publish('another-artifact'),
    ];
    expect(await resolvesOnViewer(first)).toBe(true);

    await deleteArtifact(true);

    expect(await resolvesOnViewer(first)).toBe(false);
    expect(await resolvesOnViewer(second)).toBe(false);
    expect(await resolvesOnViewer(othersCopy)).toBe(true);
    expect(await resolvesOnViewer(unrelated)).toBe(true);
    expect((await Artifact.collection.findOne({ id: ARTIFACT_ID }))?.deletedAt).toBeInstanceOf(Date);
  });

  it('leaves the live page up when unpublish is off', async () => {
    await seedArtifact();
    const page = await publish(ARTIFACT_ID);

    await deleteArtifact(false);

    expect(await resolvesOnViewer(page)).toBe(true);
    expect((await Artifact.collection.findOne({ id: ARTIFACT_ID }))?.deletedAt).toBeInstanceOf(Date);
  });
});

describe('unpublishing an artifact without deleting it', () => {
  // More pages than one listing page holds (LIST_MAX_LIMIT), so a client that read
  // GET /api/publish/artifacts once would leave the oldest ones live.
  it('takes down every live page however many there are', async () => {
    const pageCount = 201;
    const pages = await PublishedArtifact.insertMany(
      Array.from({ length: pageCount }, (_, index) => ({
        publicId: `bulk-${index}`,
        tier: 'user',
        scopeId: OWNER,
        slug: `bulk-page-${index}`,
        title: ARTIFACT_ID,
        ownerId: OWNER,
        visibility: 'public',
        source: { kind: 'bundle', artifactId: ARTIFACT_ID },
        publishedAt: new Date(Date.now() - index * 1000),
      }))
    );
    const unrelated = await publish('another-artifact');

    const unpublished = await unpublishArtifactPages({ user: { id: OWNER } as never, logger, artifactId: ARTIFACT_ID });

    expect(unpublished).toBe(pageCount);
    expect(await PublishedArtifact.countDocuments({ 'source.artifactId': ARTIFACT_ID, deletedAt: null })).toBe(0);
    expect(await resolvesOnViewer(pages[pageCount - 1])).toBe(false);
    expect(await resolvesOnViewer(unrelated)).toBe(true);
  });

  it('freezes one confirmation per call for a key with an exposure ceiling, taking nothing down', async () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    const pages = [await publish(ARTIFACT_ID), await publish(ARTIFACT_ID), await publish(ARTIFACT_ID)];
    const credential = { billingOrganizationId: null, keyId: 'key-1', exposureCeiling: 'private' as const };
    const freeze = vi
      .spyOn(mcpConfirmationRepository, 'create')
      .mockResolvedValue({ _id: 'conf-1', expiresAt: new Date() } as never);

    await expect(
      unpublishArtifactPages({ user: { id: OWNER } as never, logger, artifactId: ARTIFACT_ID, credential })
    ).rejects.toMatchObject({ statusCode: 202 });

    for (const page of pages) expect(await resolvesOnViewer(page)).toBe(true);
    // Gives any takedown still in flight time to reach the ceiling check before counting.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(freeze).toHaveBeenCalledTimes(1);
    freeze.mockRestore();
    vi.unstubAllEnvs();
  });

  describe('when pages change under the call', () => {
    const SNAPSHOT_SIZE = 4;
    const seedPages = async () => {
      const pages = [];
      for (let i = 0; i < SNAPSHOT_SIZE; i += 1) pages.push(await publish(ARTIFACT_ID));
      return pages;
    };

    it('skips a page a concurrent request already took down and does not count it', async () => {
      const pages = await seedPages();
      const find = PublishedArtifact.find.bind(PublishedArtifact);
      // The listing is the snapshot: one page goes down right after it is read.
      const spy = vi.spyOn(PublishedArtifact, 'find').mockImplementationOnce(((...args: Parameters<typeof find>) => {
        const query = find(...args);
        const lean = query.lean.bind(query);
        query.lean = ((...leanArgs: unknown[]) =>
          (lean as (...a: unknown[]) => Promise<unknown>)(...leanArgs).then(async rows => {
            await PublishedArtifact.updateOne({ publicId: pages[1].publicId }, { deletedAt: new Date() });
            return rows;
          })) as never;
        return query;
      }) as never);

      const unpublished = await unpublishArtifactPages({
        user: { id: OWNER } as never,
        logger,
        artifactId: ARTIFACT_ID,
      });
      spy.mockRestore();

      expect(unpublished).toBe(SNAPSHOT_SIZE - 1);
      expect(await PublishedArtifact.countDocuments({ 'source.artifactId': ARTIFACT_ID, deletedAt: null })).toBe(0);
    });

    it('rethrows another failure, leaves the rest of the batch down and the artifact in place', async () => {
      await seedArtifact();
      const pages = await seedPages();
      const original = PublishedArtifact.findOne.bind(PublishedArtifact);
      const spy = vi.spyOn(PublishedArtifact, 'findOne').mockImplementation(((filter: { publicId?: string }) => {
        if (filter?.publicId === pages[2].publicId) throw new Error('database unavailable');
        return original(filter as never);
      }) as never);
      const warn = vi.fn();
      const warnLogger = { ...logger, warn };

      await expect(
        artifactService.delete(
          OWNER,
          { id: ARTIFACT_ID, hardDelete: false },
          {
            db: { artifacts: artifactRepository },
            installedApps: noInstalls,
            livePages: {
              unpublish: (artifactId: string) =>
                unpublishArtifactPages({ user: { id: OWNER } as never, logger: warnLogger, artifactId }),
            },
          }
        )
      ).rejects.toThrow('database unavailable');
      spy.mockRestore();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('3 of 4'));
      expect(await resolvesOnViewer(pages[0])).toBe(false);
      expect(await resolvesOnViewer(pages[1])).toBe(false);
      expect(await resolvesOnViewer(pages[3])).toBe(false);
      expect(await resolvesOnViewer(pages[2])).toBe(true);
      expect(await Artifact.countDocuments({ id: ARTIFACT_ID, deletedAt: null })).toBe(1);
    });
  });
});
