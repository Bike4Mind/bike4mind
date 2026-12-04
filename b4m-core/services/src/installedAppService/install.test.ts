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
} from '@bike4mind/common';
import { ALICE, BOB, createHarness, ORG_A, ORG_B, sourceKey, T0, type Harness } from './__tests__/harness';
import { bundleFileKey, toBundleDescriptor } from './bundle';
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

    it('keeps the bundle when a reinstall lands between a release pin check and its delete', async () => {
      h.addArtifact({ id: ART, userId: ALICE });
      const first = await installAs(ALICE, ART);
      const hasLivePin = h.installedApps.hasLivePin.bind(h.installedApps);
      let reinstall: ReturnType<typeof installAs> | undefined;
      h.installedApps.hasLivePin = async (...args) => {
        const live = await hasLivePin(...args);
        if (!reinstall) {
          reinstall = installAs(ALICE, ART);
          await reinstall;
        }
        return live;
      };
      await revoke(ALICE, first.app_id, h.adapters);
      const second = await reinstall!;
      const stored = await h.installedAppBundles.findBySource({ ownerId: ALICE, artifactId: ART, artifactVersion: 1 });
      expect(stored?.hash).toBe(second.bundle_hash);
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
      // One stored object per owner: Alice's two bundles share her copy of the bytes.
      const keys = [...h.storage.objects.keys()];
      expect(keys.filter(key => key.startsWith(`installed-apps/owners/${ALICE}/`))).toHaveLength(1);
      expect(keys.filter(key => key.startsWith(`installed-apps/owners/${BOB}/`))).toHaveLength(1);
      expect(keys).toHaveLength(2);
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
