import { beforeEach, describe, expect, it } from 'vitest';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InstalledAppSchema,
  isAppId,
  NotFoundError,
  readAppBundle,
  UnprocessableEntityError,
  type AppGrantedCapability,
  type InstalledApp,
  type InstalledAppStatus,
} from '@bike4mind/common';
import { ALICE, BOB, createHarness, deferred, ORG_A, ORG_B, sourceKey, T0, type Harness } from './__tests__/harness';
import { bundleFileKey, generationFilesPrefix, releaseAppBundle, toBundleDescriptor } from './bundle';
import { getBundle } from './getBundle';
import { install, MAX_LIVE_INSTALLS_PER_USER } from './install';
import { revoke } from './revoke';

const ART = 'art-own';
const RUN_PROGRAMS: AppGrantedCapability = { kind: 'run_programs', scope: { type: 'unrestricted' } };

let h: Harness;

beforeEach(() => {
  h = createHarness();
});

const installAs = (userId: string, artifactId: string, grants: AppGrantedCapability[] = [], version = 1) =>
  install(userId, { artifact_id: artifactId, artifact_version: version, grants }, h.adapters);

describe('install', () => {
  it('records an active, personal, browser-tier install that pins the version and its bundle', async () => {
    h.addArtifact({ id: ART, userId: ALICE, title: '  Pomodoro  ', description: 'Focus timer' });

    const record = await installAs(ALICE, ART);

    expect(InstalledAppSchema.parse(record)).toEqual(record);
    expect(isAppId(record.app_id)).toBe(true);
    expect(record).toMatchObject({
      owner_id: ALICE,
      organization_id: null,
      artifact_id: ART,
      artifact_version: 1,
      name: 'Pomodoro',
      grants: [],
      declined: [],
      status: { state: 'active' },
      created_at: T0.toISOString(),
      updated_at: T0.toISOString(),
    });
    expect(await h.installedApps.findByAppId(record.app_id)).toEqual(record);
  });

  it("stores the owner's bundle and the stored descriptor verifies against its hash", async () => {
    h.addArtifact({ id: ART, userId: ALICE, type: 'react', versions: { 1: 'export default () => null' } });

    const record = await installAs(ALICE, ART);

    const stored = h.installedAppBundles.bundles.get(
      sourceKey({ ownerId: ALICE, artifactId: ART, artifactVersion: 1 })
    );
    expect(stored?.hash).toBe(record.bundle_hash);
    const content = stored!.content;
    expect(content.manifest).toMatchObject({ entry: 'index.html', capabilities: [] });
    expect(content.files.map(file => file.path)).toEqual(['index.html', 'static/lib/react@18.x.js']);
    for (const file of content.files) {
      const object = h.storage.objects.get(bundleFileKey(ALICE, stored!, file));
      expect(object?.body.byteLength).toBe(file.size);
      expect(object?.contentType).toBe(file.content_type);
    }
    const read = await readAppBundle(toBundleDescriptor(record, content));
    expect(read.status).toBe('ok');
  });

  it("places an install of the caller's organization's artifact in that organization", async () => {
    h.joinOrg(ALICE, ORG_A);
    h.addArtifact({ id: ART, userId: BOB, organizationId: ORG_A, canRead: [ALICE] });

    expect((await installAs(ALICE, ART)).organization_id).toBe(ORG_A);
  });

  it('keeps an install personal when the artifact belongs to an organization the caller is not in', async () => {
    h.joinOrg(ALICE, ORG_B);
    h.addArtifact({ id: ART, userId: BOB, organizationId: ORG_A, visibility: 'public' });

    expect((await installAs(ALICE, ART)).organization_id).toBeNull();
  });

  it('uses the chosen name and icon, and the name in the manifest', async () => {
    h.addArtifact({ id: ART, userId: ALICE, title: 'Pomodoro' });

    const record = await install(
      ALICE,
      { artifact_id: ART, artifact_version: 1, grants: [], name: 'Focus', icon: '\u{1F680}' },
      h.adapters
    );

    expect(record).toMatchObject({ name: 'Focus', icon: '\u{1F680}' });
    expect(await h.installedApps.findByAppId(record.app_id)).toEqual(record);
    const stored = h.installedAppBundles.bundles.get(
      sourceKey({ ownerId: ALICE, artifactId: ART, artifactVersion: 1 })
    );
    expect(stored?.content.manifest.name).toBe('Focus');
  });

  describe('who may install which artifact', () => {
    it('lets anyone install a public artifact and a reader install one shared with them', async () => {
      h.addArtifact({ id: 'pub', userId: BOB, visibility: 'public' });
      h.addArtifact({ id: 'shared', userId: BOB, canRead: [ALICE] });

      await expect(installAs(ALICE, 'pub')).resolves.toMatchObject({ status: { state: 'active' } });
      await expect(installAs(ALICE, 'shared')).resolves.toMatchObject({ status: { state: 'active' } });
    });

    it.each([
      ["another user's private artifact", { id: 'x', userId: BOB }],
      [
        'an artifact private to an organization the caller is in',
        { id: 'x', userId: BOB, organizationId: ORG_A, visibility: 'organization' as const },
      ],
      ['a deleted artifact', { id: 'x', userId: ALICE, deletedAt: new Date('2026-11-30T00:00:00Z') }],
    ])('answers 404 for %s', async (_name, fixture) => {
      h.joinOrg(ALICE, ORG_A);
      h.addArtifact(fixture);
      await expect(installAs(ALICE, 'x')).rejects.toThrow(new NotFoundError('Artifact version not found'));
    });

    it('answers the same 404 for a missing artifact and a missing version', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      await expect(installAs(ALICE, 'nope')).rejects.toThrow(NotFoundError);
      await expect(installAs(ALICE, ART, [], 7)).rejects.toThrow(new NotFoundError('Artifact version not found'));
    });
  });

  describe('machine-tier capabilities', () => {
    it('refuses them for a public artifact of another user (403)', async () => {
      h.addArtifact({ id: ART, userId: BOB, visibility: 'public' });
      await expect(installAs(ALICE, ART, [RUN_PROGRAMS])).rejects.toThrow(ForbiddenError);
    });

    it('refuses them for an artifact shared from another organization (403)', async () => {
      h.joinOrg(ALICE, ORG_B);
      h.addArtifact({ id: ART, userId: BOB, organizationId: ORG_A, canRead: [ALICE] });
      const fileGrant: AppGrantedCapability = {
        kind: 'file_system',
        access: 'read',
        roots: [{ root_id: 'r1', label: 'Documents' }],
      };
      await expect(installAs(ALICE, ART, [fileGrant])).rejects.toThrow(ForbiddenError);
    });

    it.each([
      ['own artifact', { id: ART, userId: ALICE }],
      ["same organization's artifact", { id: ART, userId: BOB, organizationId: ORG_A, canRead: [ALICE] }],
    ])(
      'passes the tier rule for an %s, then fails only because the manifest does not request it (400)',
      async (_n, fixture) => {
        h.joinOrg(ALICE, ORG_A);
        h.addArtifact(fixture);
        await expect(installAs(ALICE, ART, [RUN_PROGRAMS])).rejects.toThrow(BadRequestError);
      }
    );

    it('does not apply the tier rule to abilities-tier grants (400, not 403)', async () => {
      h.addArtifact({ id: ART, userId: BOB, visibility: 'public' });
      await expect(installAs(ALICE, ART, [{ kind: 'notifications' }])).rejects.toThrow(BadRequestError);
    });
  });

  describe('already installed', () => {
    it('answers 409 while an active or a disabled install of the artifact exists', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      const first = await installAs(ALICE, ART);
      await expect(installAs(ALICE, ART)).rejects.toThrow(ConflictError);

      await h.installedApps.transitionStatus(
        { appId: first.app_id },
        [{ state: 'active' }],
        { state: 'disabled', reason: 'access_lost', disabled_at: T0.toISOString(), disabled_by: { kind: 'system' } },
        T0
      );
      await expect(installAs(ALICE, ART)).rejects.toThrow(ConflictError);
    });

    it('allows a fresh install, with a new app id, after a revoke', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      const first = await installAs(ALICE, ART);
      await revoke(ALICE, first.app_id, h.adapters);

      const second = await installAs(ALICE, ART);
      expect(second.app_id).not.toBe(first.app_id);
    });

    it('answers 409 once the caller holds the maximum number of live installs', async () => {
      for (let index = 0; index < MAX_LIVE_INSTALLS_PER_USER; index += 1) {
        h.addArtifact({ id: `art-${index}`, userId: ALICE });
        await installAs(ALICE, `art-${index}`);
      }
      h.addArtifact({ id: ART, userId: ALICE });
      await expect(installAs(ALICE, ART)).rejects.toThrow(ConflictError);
      expect(h.installedAppBundles.bundles.size).toBe(MAX_LIVE_INSTALLS_PER_USER);
    });

    it('counts per owner: another user may install the same artifact', async () => {
      h.addArtifact({ id: ART, userId: ALICE, visibility: 'public' });
      await installAs(ALICE, ART);
      await expect(installAs(BOB, ART)).resolves.toMatchObject({ owner_id: BOB });
    });

    it('answers 409 when a concurrent install wins the race at the store, releasing the bundle it built', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      h.installedApps.forceDuplicate = true;
      await expect(installAs(ALICE, ART)).rejects.toThrow(ConflictError);
      expect(h.installedAppBundles.bundles.size).toBe(0);
      expect(h.storage.objects.size).toBe(0);
    });

    it('restores the bundle when a release removed it between lookup and insert', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      const insert = h.installedApps.insert.bind(h.installedApps);
      h.installedApps.insert = async record => {
        h.installedAppBundles.bundles.clear();
        return insert(record);
      };
      const record = await installAs(ALICE, ART);
      const stored = await h.installedAppBundles.findBySource({ ownerId: ALICE, artifactId: ART, artifactVersion: 1 });
      expect(stored?.hash).toBe(record.bundle_hash);
    });

    it('deletes its record and releases the bundle when a step after the insert fails, so a retry succeeds', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      let failRevalidation = false;
      h.installedApps.beforeInsert = async () => {
        failRevalidation = true;
      };
      h.installedAppBundles.before.findBySource = async () => {
        if (!failRevalidation) return;
        failRevalidation = false;
        throw new Error('bundle store unreachable');
      };
      await expect(installAs(ALICE, ART)).rejects.toThrow('bundle store unreachable');

      h.installedApps.beforeInsert = undefined;
      h.installedAppBundles.before.findBySource = undefined;
      expect(h.installedApps.rows).toHaveLength(0);
      expect(h.installedAppBundles.bundles.size).toBe(0);
      expect(h.storage.objects.size).toBe(0);

      const retried = await installAs(ALICE, ART);
      expect(retried.status).toEqual({ state: 'active' });
      await expect(getBundle(ALICE, retried.app_id, h.adapters)).resolves.toHaveProperty('bundle');
    });
  });

  describe('racing a release of the same version', () => {
    const source = { ownerId: ALICE, artifactId: ART, artifactVersion: 1 };

    /** Revokes without releasing, so the test can run the release at a chosen point. */
    async function revokeHoldingRelease(appId: InstalledApp['app_id']) {
      const revoked: InstalledAppStatus = {
        state: 'revoked',
        reason: 'user_request',
        revoked_at: T0.toISOString(),
        revoked_by: { kind: 'user', user_id: ALICE },
      };
      await h.installedApps.transitionStatus({ appId }, [{ state: 'active' }], revoked, T0);
    }

    async function expectLaunchable(record: InstalledApp) {
      const stored = await h.installedAppBundles.findBySource(source);
      expect(stored).toMatchObject({ state: 'ready', hash: record.bundle_hash });
      const response = await getBundle(ALICE, record.app_id, h.adapters);
      expect(response.bundle.hash).toBe(record.bundle_hash);
      for (const download of response.downloads) {
        expect(h.storage.objects.has(new URL(download.url).pathname.slice(1))).toBe(true);
      }
    }

    beforeEach(() => h.addArtifact({ id: ART, userId: ALICE, type: 'react', versions: { 1: 'export default 1' } }));

    it('claims before the pin lands and deletes files after the reinstall wrote its own', async () => {
      const first = await installAs(ALICE, ART);
      await revokeHoldingRelease(first.app_id);
      const old = (await h.installedAppBundles.findBySource(source))!;

      const claimed = deferred();
      const reinstalled = deferred();
      const oldPrefix = generationFilesPrefix(ALICE, old.generation);
      let release: Promise<void> | undefined;
      let releaseDeletes = 0;
      h.installedApps.beforeInsert = async () => {
        h.installedApps.beforeInsert = undefined;
        // The release claims the bundle the reinstall just reused, finds no pin, and is held at its delete.
        release = releaseAppBundle(source, h.adapters);
        await claimed.promise;
      };
      h.storage.beforeDeletePrefix = async prefix => {
        if (prefix !== oldPrefix || releaseDeletes++ > 0) return;
        claimed.resolve();
        await reinstalled.promise;
      };

      const second = await installAs(ALICE, ART);
      const writtenBeforeDelete = [...h.storage.objects.keys()].filter(key => !key.startsWith(oldPrefix));
      reinstalled.resolve();
      await release;

      expect(writtenBeforeDelete.some(key => key.includes(`/owners/${ALICE}/bundles/`))).toBe(true);
      expect((await h.installedAppBundles.findBySource(source))?.generation).not.toBe(old.generation);
      await expectLaunchable(second);
    });

    it('checks for pins after claiming, so a pin that landed first keeps the files until a launch rebuilds', async () => {
      const first = await installAs(ALICE, ART);
      await revokeHoldingRelease(first.app_id);
      const old = (await h.installedAppBundles.findBySource(source))!;

      let second: InstalledApp | undefined;
      h.installedAppBundles.before.claim = async () => {
        h.installedAppBundles.before.claim = undefined;
        second = await installAs(ALICE, ART);
      };
      await releaseAppBundle(source, h.adapters);

      if (!second) throw new Error('The reinstall did not run');
      expect(await h.installedAppBundles.findBySource(source)).toMatchObject({
        state: 'releasing',
        generation: old.generation,
      });
      expect(
        [...h.storage.objects.keys()].some(key => key.startsWith(generationFilesPrefix(ALICE, old.generation)))
      ).toBe(true);
      await getBundle(ALICE, second.app_id, h.adapters);
      expect((await h.installedAppBundles.findBySource(source))?.generation).not.toBe(old.generation);
      await expectLaunchable(second);
    });

    it('never makes a claimed generation ready again while an earlier release may still delete it', async () => {
      const first = await installAs(ALICE, ART);
      await revokeHoldingRelease(first.app_id);
      const old = (await h.installedAppBundles.findBySource(source))!;
      const oldPrefix = generationFilesPrefix(ALICE, old.generation);

      // The first release claims, finds no pin, and is held at its delete.
      const held = deferred();
      const resume = deferred();
      let heldOnce = false;
      h.storage.beforeDeletePrefix = async prefix => {
        if (prefix !== oldPrefix || heldOnce) return;
        heldOnce = true;
        held.resolve();
        await resume.promise;
      };
      const firstRelease = releaseAppBundle(source, h.adapters);
      await held.promise;

      let handedBack = false;
      const watch = async () => {
        const current = h.installedAppBundles.bundles.get(sourceKey(source));
        if (current?.state === 'ready' && current.generation === old.generation) handedBack = true;
      };
      for (const op of [
        'findBySource',
        'insertIfAbsent',
        'supersedeOutdated',
        'replace',
        'claim',
        'deleteClaimed',
      ] as const) {
        h.installedAppBundles.before[op] = watch;
      }

      // A second release overlaps it, and a reinstall lands while the first delete is still pending.
      await releaseAppBundle(source, h.adapters);
      const second = await installAs(ALICE, ART);
      resume.resolve();
      await firstRelease;

      expect(handedBack).toBe(false);
      expect((await h.installedAppBundles.findBySource(source))?.generation).not.toBe(old.generation);
      await expectLaunchable(second);
    });

    it('pins the hash of the bundle it stored when the title changed since the last build', async () => {
      h.updateArtifact(ART, { title: 'First title' });
      const first = await installAs(ALICE, ART);
      await revokeHoldingRelease(first.app_id);
      h.updateArtifact(ART, { title: 'Second title' });

      const second = await installAs(ALICE, ART);

      expect(second.bundle_hash).not.toBe(first.bundle_hash);
      expect(second.name).toBe('Second title');
      await expectLaunchable(second);
    });

    it('pins the hash of the bundle it stored when the title changed and a revoke released the old one', async () => {
      h.updateArtifact(ART, { title: 'First title' });
      const first = await installAs(ALICE, ART);
      await revoke(ALICE, first.app_id, h.adapters);
      h.updateArtifact(ART, { title: 'Second title' });

      const second = await installAs(ALICE, ART);

      expect(second.bundle_hash).not.toBe(first.bundle_hash);
      await expectLaunchable(second);
    });
  });

  describe('setting', () => {
    beforeEach(() => h.addArtifact({ id: ART, userId: ALICE }));

    it('is off by default: with no platform value, installs are refused', async () => {
      h.setPlatformSetting(undefined);
      await expect(installAs(ALICE, ART)).rejects.toThrow(new ForbiddenError('Installed apps are turned off'));
      expect(h.installedApps.rows).toHaveLength(0);
    });

    it('refuses every install when the platform turns the feature off', async () => {
      h.setPlatformSetting(false);
      await expect(installAs(ALICE, ART)).rejects.toThrow(ForbiddenError);
      expect(h.installedApps.rows).toHaveLength(0);
    });

    it('refuses every install when the platform turns Artifacts off', async () => {
      h.setArtifactsEnabled(false);
      await expect(installAs(ALICE, ART)).rejects.toThrow(ForbiddenError);
      expect(h.installedApps.rows).toHaveLength(0);
    });

    it("refuses an install of an organization's artifact when that organization turns it off", async () => {
      h.joinOrg(ALICE, ORG_A);
      h.addArtifact({ id: 'org-art', userId: BOB, organizationId: ORG_A, canRead: [ALICE] });
      h.setOrgSetting(ORG_A, false);
      await expect(installAs(ALICE, 'org-art')).rejects.toThrow(
        new ForbiddenError('Installed apps are turned off for this organization')
      );
    });

    it("does not let one organization's switch reach a personal install or another organization's", async () => {
      h.joinOrg(ALICE, ORG_A);
      h.joinOrg(ALICE, ORG_B);
      h.setOrgSetting(ORG_B, false);
      h.addArtifact({ id: 'org-a-art', userId: BOB, organizationId: ORG_A, canRead: [ALICE] });

      await expect(installAs(ALICE, ART)).resolves.toMatchObject({ organization_id: null });
      await expect(installAs(ALICE, 'org-a-art')).resolves.toMatchObject({ organization_id: ORG_A });
    });

    it('lets an organization turn it on for its artifacts over a platform default of off', async () => {
      h.setPlatformSetting(false);
      h.joinOrg(ALICE, ORG_A);
      h.setOrgSetting(ORG_A, true);
      h.addArtifact({ id: 'org-art', userId: BOB, organizationId: ORG_A, canRead: [ALICE] });
      await expect(installAs(ALICE, 'org-art')).resolves.toMatchObject({ status: { state: 'active' } });
      await expect(installAs(ALICE, ART)).rejects.toThrow(ForbiddenError);
    });
  });

  describe('bundle build', () => {
    it.each(['svg', 'python', 'mermaid'])('answers 422 for a %s artifact', async type => {
      h.addArtifact({ id: ART, userId: ALICE, type });
      await expect(installAs(ALICE, ART)).rejects.toThrow(UnprocessableEntityError);
    });

    it('answers 422 when the source does not compile, and stores nothing', async () => {
      h.addArtifact({ id: ART, userId: ALICE, type: 'react', versions: { 1: 'BROKEN' } });
      await expect(installAs(ALICE, ART)).rejects.toThrow(UnprocessableEntityError);
      expect(h.installedApps.rows).toHaveLength(0);
      expect(h.storage.objects.size).toBe(0);
    });

    it('lets a server-side build failure surface as itself (a 500), not a 422', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      h.adapters.renderSource = async () => {
        throw new Error('transpiler unreachable');
      };
      await expect(installAs(ALICE, ART)).rejects.toThrow('transpiler unreachable');
    });

    it('keeps one bundle per owner and version: equal content hashes alike but is never shared', async () => {
      const source = '<!doctype html><html><body>same</body></html>';
      h.addArtifact({ id: 'one', userId: ALICE, title: 'Same', versions: { 1: source } });
      h.addArtifact({ id: 'two', userId: BOB, title: 'Same', visibility: 'public', versions: { 4: source } });

      const first = await installAs(ALICE, 'one');
      const second = await installAs(ALICE, 'two', [], 4);
      const third = await installAs(BOB, 'two', [], 4);

      expect(new Set([first.bundle_hash, second.bundle_hash, third.bundle_hash]).size).toBe(1);
      expect(h.installedAppBundles.bundles.size).toBe(3);
      // One stored object per bundle: each build writes its own generation, so no two share a key.
      const keys = [...h.storage.objects.keys()];
      expect(keys.filter(key => key.startsWith(`installed-apps/owners/${ALICE}/`))).toHaveLength(2);
      expect(keys.filter(key => key.startsWith(`installed-apps/owners/${BOB}/`))).toHaveLength(1);
      expect(keys).toHaveLength(3);
    });

    it('builds a different bundle for a different version', async () => {
      h.addArtifact({
        id: ART,
        userId: ALICE,
        versions: { 1: '<p>one</p>', 2: '<p>two</p>' },
      });
      const first = await installAs(ALICE, ART, [], 1);
      await revoke(ALICE, first.app_id, h.adapters);
      const second = await installAs(ALICE, ART, [], 2);
      expect(second.bundle_hash).not.toBe(first.bundle_hash);
      expect(second.artifact_version).toBe(2);
    });
  });
});
