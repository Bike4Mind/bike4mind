import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
  it('persists the chosen icon', async () => {
    const withIcon = record({ icon: '\u{1F680}' });
    await installedAppRepository.insert(withIcon);
    expect(await installedAppRepository.findByAppId(withIcon.app_id)).toEqual(withIcon);
  });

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

    await installedAppRepository.transitionStatus({ appId: first.app_id }, [{ state: 'active' }], revokedStatus, AT);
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

    await installedAppRepository.transitionStatus({ appId: app.app_id }, [{ state: 'active' }], revokedStatus, AT);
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

    expect(await installedAppRepository.transitionStatus({ ownerId: OWNER }, [{ state: 'active' }], orgOff, at)).toBe(
      1
    );
    expect(await installedAppRepository.findByAppId(active.app_id)).toMatchObject({
      status: orgOff,
      updated_at: at.toISOString(),
    });
    expect((await installedAppRepository.findByAppId(revoked.app_id))?.status).toEqual(revokedStatus);

    const restore = { state: 'disabled' as const, reason: 'access_lost' };
    expect(await installedAppRepository.transitionStatus({ ownerId: OWNER }, [restore], { state: 'active' }, at)).toBe(
      0
    );
    const matching = { state: 'disabled' as const, reason: 'organization_setting' };
    expect(await installedAppRepository.transitionStatus({ ownerId: OWNER }, [matching], { state: 'active' }, at)).toBe(
      1
    );
  });

  it('moves a record from any of several states in one update, and from none outside them', async () => {
    const disabled: InstalledAppStatus = {
      state: 'disabled',
      reason: 'access_lost',
      disabled_at: AT.toISOString(),
      disabled_by: { kind: 'system' },
    };
    const app = record({ status: disabled });
    await installedAppRepository.insert(app);
    const live = [{ state: 'active' as const }, { state: 'disabled' as const }];

    expect(await installedAppRepository.transitionStatus({ appId: app.app_id }, live, revokedStatus, AT)).toBe(1);
    expect(await installedAppRepository.transitionStatus({ appId: app.app_id }, live, { state: 'active' }, AT)).toBe(0);
    expect((await installedAppRepository.findByAppId(app.app_id))?.status).toEqual(revokedStatus);
  });

  it('never lets a concurrent restore leave a revoke without a revoked record', async () => {
    const disabled: InstalledAppStatus = {
      state: 'disabled',
      reason: 'access_lost',
      disabled_at: AT.toISOString(),
      disabled_by: { kind: 'system' },
    };
    for (let round = 0; round < 10; round += 1) {
      const app = record({ status: disabled });
      await installedAppRepository.insert(app);
      const [revokedCount] = await Promise.all([
        installedAppRepository.transitionStatus(
          { appId: app.app_id },
          [{ state: 'active' }, { state: 'disabled' }],
          revokedStatus,
          AT
        ),
        installedAppRepository.transitionStatus(
          { appId: app.app_id },
          [{ state: 'disabled', reason: 'access_lost' }],
          { state: 'active' },
          AT
        ),
      ]);
      expect(revokedCount).toBe(1);
      expect((await installedAppRepository.findByAppId(app.app_id))?.status.state).toBe('revoked');
    }
  });

  it('scopes an owner transition to one organization, or to personal installs with null', async () => {
    const personal = record();
    const orgA = record({ organization_id: '64a00000000000000000a0a0' });
    await installedAppRepository.insert(personal);
    await installedAppRepository.insert(orgA);
    const off: InstalledAppStatus = {
      state: 'disabled',
      reason: 'organization_setting',
      disabled_at: AT.toISOString(),
      disabled_by: { kind: 'system' },
    };

    expect(
      await installedAppRepository.transitionStatus(
        { ownerId: OWNER, organizationId: '64a00000000000000000a0a0' },
        [{ state: 'active' }],
        off,
        AT
      )
    ).toBe(1);
    expect((await installedAppRepository.findByAppId(personal.app_id))?.status.state).toBe('active');
    expect(await installedAppRepository.liveOrganizationScopes(OWNER)).toEqual(
      expect.arrayContaining([null, '64a00000000000000000a0a0'])
    );
  });

  it("revokes every owner's live installs of one artifact, and nothing else", async () => {
    const mine = record({ artifact_id: 'shared' });
    const theirs = record({
      owner_id: OTHER,
      artifact_id: 'shared',
      status: {
        state: 'disabled',
        reason: 'access_lost',
        disabled_at: AT.toISOString(),
        disabled_by: { kind: 'system' },
      },
    });
    const unrelated = record();
    for (const each of [mine, theirs, unrelated]) await installedAppRepository.insert(each);
    const deleted: InstalledAppStatus = {
      state: 'revoked',
      reason: 'artifact_deleted',
      revoked_at: AT.toISOString(),
      revoked_by: { kind: 'system' },
    };

    expect(
      await installedAppRepository.transitionStatus(
        { artifactId: 'shared' },
        [{ state: 'active' }, { state: 'disabled' }],
        deleted,
        AT
      )
    ).toBe(2);
    expect((await installedAppRepository.findByAppId(theirs.app_id))?.status).toEqual(deleted);
    expect((await installedAppRepository.findByAppId(unrelated.app_id))?.status.state).toBe('active');
  });

  it('round-trips the pinned description, and its absence', async () => {
    const described = record({ description: 'Notes' });
    const plain = record();
    await installedAppRepository.insert(described);
    await installedAppRepository.insert(plain);

    expect(await installedAppRepository.findByAppId(described.app_id)).toEqual(described);
    expect(await installedAppRepository.findByAppId(plain.app_id)).not.toHaveProperty('description');
  });

  it('counts live installs, finds a live pin, and prunes the oldest revoked records', async () => {
    const live = record({ artifact_id: 'pinned', artifact_version: 2 });
    await installedAppRepository.insert(live);
    const revoked = Array.from({ length: 4 }, (_, index) =>
      record({ status: revokedStatus, updated_at: new Date(AT.getTime() + index * 1000).toISOString() })
    );
    for (const app of revoked) await installedAppRepository.insert(app);

    expect(await installedAppRepository.countLiveByOwner(OWNER)).toBe(1);
    expect(await installedAppRepository.hasLivePin(OWNER, 'pinned', 2)).toBe(true);
    expect(await installedAppRepository.hasLivePin(OWNER, 'pinned', 1)).toBe(false);

    expect(await installedAppRepository.pruneRevoked(OWNER, 2)).toBe(2);
    const remaining = await InstalledAppModel.find({ 'status.state': 'revoked' }).lean();
    expect(remaining.map(document => document.app_id).sort()).toEqual([revoked[2]!.app_id, revoked[3]!.app_id].sort());
    expect(await installedAppRepository.findByAppId(live.app_id)).not.toBeNull();
  });

  it('repins a record and its consent only from the hash it still pins', async () => {
    const app = record();
    await installedAppRepository.insert(app);
    const next = `sha256:${'c'.repeat(64)}` as const;
    const later = new Date(AT.getTime() + 1000);

    expect(await installedAppRepository.repinBundle(app.app_id, next, HASH, later)).toBe(false);
    expect(await installedAppRepository.repinBundle(app.app_id, HASH, next, later)).toBe(true);
    const repinned = await installedAppRepository.findByAppId(app.app_id);
    expect(repinned).toMatchObject({ bundle_hash: next, updated_at: later.toISOString() });
    expect(repinned?.grants.map(grant => grant.bundle_hash)).toEqual([next]);
    expect(repinned?.declined.map(decline => decline.bundle_hash)).toEqual([next]);
    expect(await installedAppRepository.repinBundle(app.app_id, HASH, next, later)).toBe(false);
  });

  it('deletes one record by app id, freeing the live slot for a fresh install', async () => {
    const app = record({ artifact_id: 'slot' });
    await installedAppRepository.insert(app);
    expect(await installedAppRepository.insert(record({ artifact_id: 'slot' }))).toBe('duplicate');

    expect(await installedAppRepository.deleteByAppId(app.app_id)).toBe(true);
    expect(await installedAppRepository.deleteByAppId(app.app_id)).toBe(false);
    expect(await installedAppRepository.insert(record({ artifact_id: 'slot' }))).toBe('created');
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
  const source = { ownerId: OWNER, artifactId: 'artifact_html_app_1_1', artifactVersion: 1 };

  async function stored(generation = 'gen1') {
    return { hash: await computeAppBundleHash(content), content, runtimePaths: [], generation };
  }

  it('stores one bundle per owner and version, also under concurrent writes, and returns it ready', async () => {
    const bundle = await stored();
    const results = await Promise.all(
      Array.from({ length: 4 }, (_, index) =>
        installedAppBundleRepository.insertIfAbsent(source, { ...bundle, generation: `gen${index}` }, AT)
      )
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await installedAppBundleRepository.insertIfAbsent({ ...source, ownerId: OTHER }, bundle, AT)).toBe(true);

    expect(await InstalledAppBundleModel.countDocuments({ hash: bundle.hash })).toBe(2);
    const found = await installedAppBundleRepository.findBySource(source);
    expect(found).toEqual({ ...bundle, generation: `gen${results.indexOf(true)}`, state: 'ready' });
    expect(await computeAppBundleHash(found!.content)).toBe(bundle.hash);
  });

  it('never overwrites a stored bundle on insert', async () => {
    const bundle = await stored();
    await installedAppBundleRepository.insertIfAbsent(source, bundle, AT);
    const other = {
      ...bundle,
      generation: 'gen2',
      content: { ...content, manifest: { ...content.manifest, name: 'Other' } },
    };
    expect(await installedAppBundleRepository.insertIfAbsent(source, other, AT)).toBe(false);
    expect((await installedAppBundleRepository.findBySource(source))?.content.manifest.name).toBe('App');
  });

  it('claims and deletes a record only in the expected generation and state', async () => {
    await installedAppBundleRepository.insertIfAbsent(source, await stored('gen1'), AT);

    expect(await installedAppBundleRepository.claim(source, 'gen2')).toBe(false);
    expect(await installedAppBundleRepository.deleteClaimed(source, 'gen1')).toBe(false);

    expect(await installedAppBundleRepository.claim(source, 'gen1')).toBe(true);
    expect(await installedAppBundleRepository.claim(source, 'gen1')).toBe(false);
    expect((await installedAppBundleRepository.findBySource(source))?.state).toBe('releasing');

    expect(await installedAppBundleRepository.deleteClaimed(source, 'gen2')).toBe(false);
    expect(await installedAppBundleRepository.deleteClaimed(source, 'gen1')).toBe(true);
    expect(await installedAppBundleRepository.findBySource(source)).toBeNull();
  });

  it('supersedes a record stored in an older bundle format, which findBySource does not return', async () => {
    await installedAppBundleRepository.insertIfAbsent(source, await stored('gen1'), AT);
    await InstalledAppBundleModel.updateOne({ owner_id: OWNER }, { $set: { format_version: 0 } });
    const fresh = await stored('gen2');

    expect(await installedAppBundleRepository.findBySource(source)).toBeNull();
    expect(await installedAppBundleRepository.insertIfAbsent(source, fresh, AT)).toBe(false);
    expect(await installedAppBundleRepository.supersedeOutdated(source, fresh, AT)).toEqual({
      supersededGeneration: 'gen1',
    });
    expect(await installedAppBundleRepository.findBySource(source)).toEqual({ ...fresh, state: 'ready' });
    expect(await installedAppBundleRepository.supersedeOutdated(source, await stored('gen3'), AT)).toBeNull();
    expect(await InstalledAppBundleModel.countDocuments({})).toBe(1);
  });

  it('supersedes an older-format record that predates generations', async () => {
    await InstalledAppBundleModel.collection.insertOne({
      owner_id: OWNER,
      artifact_id: source.artifactId,
      artifact_version: source.artifactVersion,
      hash: 'sha256:old',
      format_version: 0,
      manifest: {},
      files: [],
      created_at: AT,
    });

    expect(await installedAppBundleRepository.supersedeOutdated(source, await stored('gen2'), AT)).toEqual({
      supersededGeneration: null,
    });
    expect((await installedAppBundleRepository.findBySource(source))?.generation).toBe('gen2');
  });

  it('replaces a record, releasing or ready, only while it is still the expected one', async () => {
    await installedAppBundleRepository.insertIfAbsent(source, await stored('gen1'), AT);
    await installedAppBundleRepository.claim(source, 'gen1');
    const fresh = await stored('gen2');

    expect(await installedAppBundleRepository.replace(source, { generation: 'gen1', state: 'ready' }, fresh, AT)).toBe(
      false
    );
    expect(
      await installedAppBundleRepository.replace(source, { generation: 'gen1', state: 'releasing' }, fresh, AT)
    ).toBe(true);
    expect(await installedAppBundleRepository.findBySource(source)).toEqual({ ...fresh, state: 'ready' });

    // The release that held the claim on gen1 can no longer delete the new record.
    expect(await installedAppBundleRepository.deleteClaimed(source, 'gen1')).toBe(false);
    expect(
      await installedAppBundleRepository.replace(
        source,
        { generation: 'gen2', state: 'ready' },
        await stored('gen3'),
        AT
      )
    ).toBe(true);
    expect((await installedAppBundleRepository.findBySource(source))?.generation).toBe('gen3');
    expect(await InstalledAppBundleModel.countDocuments({})).toBe(1);
  });

  it('absorbs only a duplicate on the one-record-per-source index', async () => {
    const bundle = await stored();
    const otherDuplicate = Object.assign(new Error('E11000 duplicate key error index: some_other_index'), {
      code: 11000,
      keyPattern: { other: 1 },
    });
    const sourceDuplicate = Object.assign(
      new Error(
        'E11000 duplicate key error collection: installed_app_bundles index: installed_app_bundle_owner_source'
      ),
      { code: 11000 }
    );
    const updateOne = vi.spyOn(InstalledAppBundleModel, 'updateOne');
    try {
      updateOne.mockRejectedValueOnce(otherDuplicate);
      await expect(installedAppBundleRepository.insertIfAbsent(source, bundle, AT)).rejects.toBe(otherDuplicate);
      updateOne.mockRejectedValueOnce(sourceDuplicate);
      await expect(installedAppBundleRepository.insertIfAbsent(source, bundle, AT)).resolves.toBe(false);
    } finally {
      updateOne.mockRestore();
    }
  });

  it('returns null for an unknown source', async () => {
    expect(await installedAppBundleRepository.findBySource(source)).toBeNull();
  });

  it("pages through every owner's bundles of one artifact, oldest first", async () => {
    const owners = ['64a0000000000000000000c1', '64a0000000000000000000c2', '64a0000000000000000000c3'];
    for (const ownerId of owners) {
      await installedAppBundleRepository.insertIfAbsent({ ...source, ownerId }, await stored(), AT);
    }
    await installedAppBundleRepository.insertIfAbsent({ ...source, artifactId: 'other' }, await stored(), AT);

    const first = await installedAppBundleRepository.listSourcesByArtifact(source.artifactId, { limit: 2 });
    expect(first.sources).toEqual(owners.slice(0, 2).map(ownerId => ({ ...source, ownerId })));
    expect(first.nextAfterId).not.toBeNull();

    const second = await installedAppBundleRepository.listSourcesByArtifact(source.artifactId, {
      limit: 2,
      afterId: first.nextAfterId!,
    });
    expect(second).toEqual({ sources: [{ ...source, ownerId: owners[2] }], nextAfterId: null });
  });
});
