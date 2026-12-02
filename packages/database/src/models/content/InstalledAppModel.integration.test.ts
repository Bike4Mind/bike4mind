import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  APP_BRIDGE_API_VERSION,
  AppIdSchema,
  computeAppBundleHash,
  type AppBundleContent,
  type InstalledApp,
  type InstalledAppStatus,
} from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
import { InstalledAppBundleModel, installedAppBundleRepository } from './InstalledAppBundleModel';
import { InstalledAppModel, installedAppRepository } from './InstalledAppModel';

const OWNER = '64a0000000000000000000a1';
const OTHER = '64a0000000000000000000b2';
const HASH = `sha256:${'b'.repeat(64)}` as const;
const AT = new Date('2026-12-01T00:00:00.000Z');

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
  await InstalledAppModel.init();
  await InstalledAppBundleModel.init();
}, 60000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
}, 60000);

afterEach(async () => {
  await InstalledAppModel.deleteMany({});
  await InstalledAppBundleModel.deleteMany({});
});

let counter = 0;

function record(overrides: Partial<InstalledApp> = {}): InstalledApp {
  counter += 1;
  return {
    app_id: AppIdSchema.parse(`a${counter.toString(16).padStart(24, '0')}`),
    owner_id: OWNER,
    organization_id: null,
    artifact_id: `artifact-${counter}`,
    artifact_version: 1,
    bundle_hash: HASH,
    name: 'App',
    grants: [
      {
        capability: { kind: 'notifications' },
        granted_at: AT.toISOString(),
        granted_by: { kind: 'user', user_id: OWNER },
        bundle_hash: HASH,
      },
    ],
    declined: [{ capability: { kind: 'tray' }, declined_at: AT.toISOString(), bundle_hash: HASH }],
    status: { state: 'active' },
    created_at: AT.toISOString(),
    updated_at: AT.toISOString(),
    ...overrides,
  };
}

const revokedStatus: InstalledAppStatus = {
  state: 'revoked',
  reason: 'user_request',
  revoked_at: AT.toISOString(),
  revoked_by: { kind: 'user', user_id: OWNER },
};

describe('installedAppRepository', () => {
  it('round-trips a record exactly in its contract shape', async () => {
    const app = record({ organization_id: '64a00000000000000000a0a0' });
    expect(await installedAppRepository.insert(app)).toBe('created');
    expect(await installedAppRepository.findByAppId(app.app_id)).toEqual(app);
  });

  it('refuses a second live install of the same artifact by the same owner, at the index', async () => {
    const first = record({ artifact_id: 'same' });
    await installedAppRepository.insert(first);

    expect(await installedAppRepository.insert(record({ artifact_id: 'same' }))).toBe('duplicate');
    expect(await installedAppRepository.insert(record({ artifact_id: 'same', owner_id: OTHER }))).toBe('created');

    await installedAppRepository.transitionStatus({ appId: first.app_id }, { state: 'active' }, revokedStatus, AT);
    expect(await installedAppRepository.insert(record({ artifact_id: 'same' }))).toBe('created');
  });

  it('settles concurrent installs of one artifact to exactly one live record', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => installedAppRepository.insert(record({ artifact_id: 'race' })))
    );
    expect(outcomes.filter(outcome => outcome === 'created')).toHaveLength(1);
    expect(await InstalledAppModel.countDocuments({ artifact_id: 'race' })).toBe(1);
  });

  it('finds only a live install by owner and artifact', async () => {
    const app = record({ artifact_id: 'live' });
    await installedAppRepository.insert(app);
    expect((await installedAppRepository.findLiveByOwnerAndArtifact(OWNER, 'live'))?.app_id).toBe(app.app_id);

    await installedAppRepository.transitionStatus({ appId: app.app_id }, { state: 'active' }, revokedStatus, AT);
    expect(await installedAppRepository.findLiveByOwnerAndArtifact(OWNER, 'live')).toBeNull();
  });

  it("pages through an owner's installs newest first", async () => {
    const apps = [record(), record(), record()];
    for (const app of apps) await installedAppRepository.insert(app);
    await installedAppRepository.insert(record({ owner_id: OTHER }));

    const first = await installedAppRepository.listByOwner(OWNER, { limit: 2 });
    expect(first.items.map(item => item.app_id)).toEqual([apps[2]!.app_id, apps[1]!.app_id]);
    const second = await installedAppRepository.listByOwner(OWNER, {
      limit: 2,
      afterId: first.nextAfterId ?? undefined,
    });
    expect(second.items.map(item => item.app_id)).toEqual([apps[0]!.app_id]);
    expect(second.nextAfterId).toBeNull();
  });

  it('transitions only records in the expected status and reason', async () => {
    const at = new Date('2026-12-02T00:00:00.000Z');
    const orgOff: InstalledAppStatus = {
      state: 'disabled',
      reason: 'organization_setting',
      disabled_at: at.toISOString(),
      disabled_by: { kind: 'system' },
    };
    const active = record();
    const revoked = record({ status: revokedStatus });
    await installedAppRepository.insert(active);
    await installedAppRepository.insert(revoked);

    expect(await installedAppRepository.transitionStatus({ ownerId: OWNER }, { state: 'active' }, orgOff, at)).toBe(1);
    expect(await installedAppRepository.findByAppId(active.app_id)).toMatchObject({
      status: orgOff,
      updated_at: at.toISOString(),
    });
    expect((await installedAppRepository.findByAppId(revoked.app_id))?.status).toEqual(revokedStatus);

    const restore = { state: 'disabled' as const, reason: 'access_lost' };
    expect(await installedAppRepository.transitionStatus({ ownerId: OWNER }, restore, { state: 'active' }, at)).toBe(0);
    const matching = { state: 'disabled' as const, reason: 'organization_setting' };
    expect(await installedAppRepository.transitionStatus({ ownerId: OWNER }, matching, { state: 'active' }, at)).toBe(
      1
    );
  });

  it('fails loudly on a stored record that no longer matches the contract', async () => {
    const app = record();
    await installedAppRepository.insert(app);
    await InstalledAppModel.collection.updateOne({ app_id: app.app_id }, { $set: { 'status.state': 'paused' } });
    await expect(installedAppRepository.findByAppId(app.app_id)).rejects.toThrow();
  });
});

describe('installedAppBundleRepository', () => {
  const content: AppBundleContent = {
    manifest: {
      manifest_version: 1,
      api_version: APP_BRIDGE_API_VERSION,
      name: 'App',
      entry: 'index.html',
      capabilities: [],
    },
    files: [{ path: 'index.html', size: 3, hash: HASH, content_type: 'text/html; charset=utf-8' }],
  };

  it('stores content once per hash, also under concurrent writes, and returns it unchanged', async () => {
    const hash = await computeAppBundleHash(content);
    await Promise.all(Array.from({ length: 4 }, () => installedAppBundleRepository.insertIfAbsent(hash, content, AT)));

    expect(await InstalledAppBundleModel.countDocuments({ hash })).toBe(1);
    const stored = await installedAppBundleRepository.findContentByHash(hash);
    expect(stored).toEqual(content);
    expect(await computeAppBundleHash(stored!)).toBe(hash);
  });

  it('never overwrites stored content', async () => {
    const hash = await computeAppBundleHash(content);
    await installedAppBundleRepository.insertIfAbsent(hash, content, AT);
    await installedAppBundleRepository.insertIfAbsent(
      hash,
      { ...content, manifest: { ...content.manifest, name: 'Other' } },
      AT
    );
    expect((await installedAppBundleRepository.findContentByHash(hash))?.manifest.name).toBe('App');
  });

  it('returns null for an unknown hash', async () => {
    expect(await installedAppBundleRepository.findContentByHash(HASH)).toBeNull();
  });
});
