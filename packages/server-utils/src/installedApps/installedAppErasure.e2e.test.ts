import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  InstalledAppBundleModel,
  InstalledAppModel,
  installedAppBundleRepository,
  installedAppRepository,
  mongoose,
} from '@bike4mind/database';
import { APP_BRIDGE_API_VERSION, AppIdSchema, computeAppBundleHash, type AppBundleContent } from '@bike4mind/common';
import { installedAppService } from '@bike4mind/services';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import { DATA_HOLDER_REGISTRY } from '../dataSubject/registry/index';
import { SubjectErasureExecutor } from '../dataSubject/subjectErasureExecutor';
import type { DataHolderRegistry } from '../dataSubject/types';

// Erasure of a user's installed apps reaches both halves: the records (through the registry) and
// the bundle files in object storage (through the InstalledAppBundle beforeErasure hook).

const objects = vi.hoisted(() => new Map<string, Uint8Array>());

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));
vi.mock('../utils/storage', () => ({
  getPublishedArtifactsStorage: () => ({
    upload: async (body: Buffer, key: string) => {
      if (!objects.has(key)) objects.set(key, new Uint8Array(body));
      return key;
    },
    getSignedUrl: async (key: string) => `https://bucket.example.test/${key}`,
    deletePermanently: async (key: string) => {
      objects.delete(key);
    },
    deletePrefixPermanently: async (prefix: string) => {
      let deleted = 0;
      for (const key of [...objects.keys()]) {
        if (key.startsWith(prefix)) {
          objects.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    },
  }),
}));

const { BEFORE_ERASURE_HOOKS } = await import('../dataSubject/erasureRegistry');

const ME = '64a0000000000000000000a1';
const OTHER = '64a0000000000000000000b2';
const AT = new Date('2026-12-01T00:00:00.000Z');

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryReplSet | undefined;

beforeAll(async () => {
  mongoServer = await createMongoReplSet();
  await mongoose.connect(mongoServer.getUri());
  await settleAutoIndexBuilds(mongoose);
});

afterEach(async () => {
  objects.clear();
  await mongoose.connection.dropDatabase();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

const registry: DataHolderRegistry = {
  InstalledApp: DATA_HOLDER_REGISTRY.InstalledApp!,
  InstalledAppBundle: DATA_HOLDER_REGISTRY.InstalledAppBundle!,
};

let counter = 0;

async function seedInstall(ownerId: string, revokedBy?: string) {
  counter += 1;
  const artifactId = `artifact_html_app_${counter}_1`;
  const entryHash = `sha256:${counter.toString(16).padStart(64, '0')}` as const;
  const content: AppBundleContent = {
    manifest: {
      manifest_version: 1,
      api_version: APP_BRIDGE_API_VERSION,
      name: 'App',
      entry: 'index.html',
      capabilities: [],
    },
    files: [
      { path: 'index.html', size: 1, hash: entryHash, content_type: 'text/html; charset=utf-8' },
      { path: 'static/lib/react.js', size: 1, hash: `sha256:${'f'.repeat(64)}`, content_type: 'text/javascript' },
    ],
  };
  const hash = await computeAppBundleHash(content);
  await installedAppBundleRepository.insertIfAbsent(
    { ownerId, artifactId, artifactVersion: 1 },
    {
      hash,
      content: { manifest: content.manifest, files: [...content.files] },
      runtimePaths: ['static/lib/react.js'],
      generation: `gen${counter}`,
    },
    AT
  );
  objects.set(installedAppService.ownerFileKey(ownerId, `gen${counter}`, entryHash), new Uint8Array([1]));
  objects.set(installedAppService.runtimeFileKey(`sha256:${'f'.repeat(64)}`), new Uint8Array([2]));
  await installedAppRepository.insert({
    app_id: AppIdSchema.parse(`a${counter.toString(16).padStart(24, '0')}`),
    owner_id: ownerId,
    organization_id: null,
    artifact_id: artifactId,
    artifact_version: 1,
    bundle_hash: hash,
    name: 'App',
    grants: [],
    declined: [],
    status: revokedBy
      ? {
          state: 'revoked',
          reason: 'org_admin_request',
          revoked_at: AT.toISOString(),
          revoked_by: { kind: 'org_admin', user_id: revokedBy },
        }
      : { state: 'active' },
    created_at: AT.toISOString(),
    updated_at: AT.toISOString(),
  });
}

describe('installed-app erasure', () => {
  it("deletes the user's installs, bundles and stored files, and only those", async () => {
    await seedInstall(ME);
    await seedInstall(ME);
    await seedInstall(OTHER, ME);

    const hook = BEFORE_ERASURE_HOOKS.purgeUserInstalledAppFiles;
    expect(hook).toBeDefined();
    await hook!(ME);
    await new SubjectErasureExecutor({ userId: ME, emails: ['me@example.com'] }, async () => {}, registry).run();

    expect(await InstalledAppModel.countDocuments({ owner_id: ME })).toBe(0);
    expect(await InstalledAppBundleModel.countDocuments({ owner_id: ME })).toBe(0);
    expect([...objects.keys()].some(key => key.includes(`/owners/${ME}/`))).toBe(false);

    expect(await InstalledAppModel.countDocuments({ owner_id: OTHER })).toBe(1);
    expect(await InstalledAppBundleModel.countDocuments({ owner_id: OTHER })).toBe(1);
    expect([...objects.keys()].some(key => key.includes(`/owners/${OTHER}/`))).toBe(true);
    expect([...objects.keys()].some(key => key.startsWith('installed-apps/runtime/'))).toBe(true);

    const othersInstall = await InstalledAppModel.findOne({ owner_id: OTHER }).lean();
    expect(othersInstall?.status.revoked_by).toMatchObject({ kind: 'org_admin' });
    expect((othersInstall?.status.revoked_by as { user_id?: string }).user_id).not.toBe(ME);
  });

  it('names the file purge as a beforeErasure hook of the bundle holder', () => {
    const holder = DATA_HOLDER_REGISTRY.InstalledAppBundle;
    expect(holder?.kind === 'holder' ? holder.beforeErasure : undefined).toEqual(['purgeUserInstalledAppFiles']);
  });
});
