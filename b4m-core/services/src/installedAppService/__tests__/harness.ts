import {
  SettingScopeLevel,
  UnprocessableEntityError,
  type AppBundleContent,
  type AppContentHash,
  type IArtifactDocument,
  type InstalledApp,
  type IScopedSetting,
  type ScopeRef,
} from '@bike4mind/common';
import { invalidateScopedSettingsCache, invalidateSettingsCache } from '@bike4mind/utils';
import type { AppFileStorage, AppSourceRenderer, InstalledAppBundleStore, InstalledAppStore } from '../adapters';
import type { InstallAppAdapters } from '../install';

// In-memory stand-ins with the same semantics as the Mongo repositories (InstalledAppModel.ts,
// InstalledAppBundleModel.ts), whose own integration tests pin those semantics against Mongo.

export const ALICE = '64a0000000000000000000a1';
export const BOB = '64a0000000000000000000b2';
export const CAROL = '64a0000000000000000000c3';
export const ORG_A = '64a00000000000000000a0a0';
export const ORG_B = '64a00000000000000000b0b0';

export const T0 = new Date('2026-12-01T00:00:00.000Z');

const LIVE = new Set(['active', 'disabled']);

export function createInstalledAppStore() {
  const rows: Array<{ seq: number; record: InstalledApp }> = [];
  let seq = 0;
  const copy = (record: InstalledApp): InstalledApp => structuredClone(record);
  const store: InstalledAppStore & { rows: typeof rows; forceDuplicate: boolean } = {
    rows,
    forceDuplicate: false,
    async insert(record) {
      const clash = rows.some(
        row =>
          row.record.owner_id === record.owner_id &&
          row.record.artifact_id === record.artifact_id &&
          LIVE.has(row.record.status.state)
      );
      if (clash || store.forceDuplicate) return 'duplicate';
      rows.push({ seq: ++seq, record: copy(record) });
      return 'created';
    },
    async findByAppId(appId) {
      const row = rows.find(candidate => candidate.record.app_id === appId);
      return row ? copy(row.record) : null;
    },
    async findLiveByOwnerAndArtifact(ownerId, artifactId) {
      const row = rows.find(
        candidate =>
          candidate.record.owner_id === ownerId &&
          candidate.record.artifact_id === artifactId &&
          LIVE.has(candidate.record.status.state)
      );
      return row ? copy(row.record) : null;
    },
    async listByOwner(ownerId, page) {
      const owned = rows
        .filter(row => row.record.owner_id === ownerId)
        .filter(row => page.afterId === undefined || row.seq < Number(page.afterId))
        .sort((a, b) => b.seq - a.seq);
      const items = owned.slice(0, page.limit);
      const last = items.at(-1);
      return {
        items: items.map(row => copy(row.record)),
        nextAfterId: owned.length > page.limit && last ? String(last.seq) : null,
      };
    },
    async transitionStatus(target, from, to, at) {
      let changed = 0;
      for (const row of rows) {
        const matchesTarget =
          'appId' in target ? row.record.app_id === target.appId : row.record.owner_id === target.ownerId;
        const status = row.record.status as { state: string; reason?: string };
        const matchesStatus =
          status.state === from.state && (from.reason === undefined || status.reason === from.reason);
        if (!matchesTarget || !matchesStatus) continue;
        row.record = { ...row.record, status: structuredClone(to), updated_at: at.toISOString() };
        changed += 1;
      }
      return changed;
    },
  };
  return store;
}

export function createBundleStore() {
  const bundles = new Map<AppContentHash, AppBundleContent>();
  const store: InstalledAppBundleStore & { bundles: typeof bundles; inserts: number } = {
    bundles,
    inserts: 0,
    async findContentByHash(hash) {
      const content = bundles.get(hash);
      return content ? structuredClone(content) : null;
    },
    async insertIfAbsent(hash, content) {
      store.inserts += 1;
      if (!bundles.has(hash)) bundles.set(hash, structuredClone(content));
    },
  };
  return store;
}

export function createFileStorage() {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  const storage: AppFileStorage & { objects: typeof objects; puts: number } = {
    objects,
    puts: 0,
    async putIfAbsent(key, body, contentType) {
      storage.puts += 1;
      if (!objects.has(key)) objects.set(key, { body, contentType });
    },
    async signedGetUrl(key, expiresInSeconds) {
      if (!objects.has(key)) throw new Error(`Signing a missing object: ${key}`);
      return `https://files.example.test/${key}?expires=${expiresInSeconds}`;
    },
  };
  return storage;
}

/** HTML becomes its own document; React adds one runtime script; `BROKEN` does not compile. */
export const fakeRenderSource: AppSourceRenderer = async ({ kind, source, entryPath }) => {
  if (source === 'BROKEN') throw new UnprocessableEntityError('Unexpected token');
  const encoder = new TextEncoder();
  const entry = { path: entryPath, bytes: encoder.encode(source), contentType: 'text/html; charset=utf-8' };
  if (kind === 'html') return [entry];
  return [
    entry,
    { path: 'static/lib/react@18.x.js', bytes: encoder.encode('/* react */'), contentType: 'text/javascript' },
  ];
};

export type ArtifactFixture = {
  id: string;
  userId: string;
  type?: string;
  title?: string;
  description?: string;
  organizationId?: string | null;
  visibility?: 'private' | 'project' | 'organization' | 'public';
  canRead?: string[];
  deletedAt?: Date | null;
  versions?: Record<number, string>;
};

export function createHarness() {
  const artifacts = new Map<string, ArtifactFixture>();
  const memberships = new Map<string, string[]>();
  const admins = new Map<string, string[]>();
  const platform: Record<string, string> = {};
  const overrides: Array<Partial<IScopedSetting>> = [];
  let now = T0;
  invalidateSettingsCache();
  invalidateScopedSettingsCache();

  const installedApps = createInstalledAppStore();
  const installedAppBundles = createBundleStore();
  const storage = createFileStorage();

  const adapters: InstallAppAdapters = {
    db: {
      installedApps,
      installedAppBundles,
      artifacts: {
        findOne: async (filter: { id?: string }) => {
          const fixture = filter.id === undefined ? undefined : artifacts.get(filter.id);
          if (!fixture) return null;
          return {
            id: fixture.id,
            userId: fixture.userId,
            type: fixture.type ?? 'html',
            title: fixture.title ?? 'Pomodoro',
            description: fixture.description,
            organizationId: fixture.organizationId ?? undefined,
            visibility: fixture.visibility ?? 'private',
            permissions: { canRead: fixture.canRead ?? [], canWrite: [], canDelete: [], isPublic: false },
            deletedAt: fixture.deletedAt ?? undefined,
          } as unknown as IArtifactDocument;
        },
      } as InstallAppAdapters['db']['artifacts'],
      artifactContents: {
        findByArtifactVersion: async (artifactId: string, version: number) => {
          const content = artifacts.get(artifactId)?.versions?.[version];
          return content === undefined
            ? null
            : ({ artifactId, version, content } as Awaited<
                ReturnType<InstallAppAdapters['db']['artifactContents']['findByArtifactVersion']>
              >);
        },
      },
      settings: {
        adminSettings: {
          findAll: async () =>
            Object.entries(platform).map(([settingName, settingValue]) => ({ settingName, settingValue })),
          findBySettingNames: async (names: string[]) =>
            names
              .filter(name => platform[name] != null)
              .map(name => ({ settingName: name, settingValue: platform[name] })),
        } as unknown as InstallAppAdapters['db']['settings']['adminSettings'],
        scopedSettings: {
          findOverrides: async (scopes: ScopeRef[], names: string[]) =>
            overrides.filter(
              row =>
                names.includes(row.settingName as string) &&
                scopes.some(scope => scope.scopeLevel === row.scopeLevel && scope.scopeId === row.scopeId)
            ) as IScopedSetting[],
        },
      },
    },
    organizations: {
      findMembershipOrgIds: async userId => memberships.get(userId) ?? [],
      canAdminister: async (userId, organizationId) => (admins.get(organizationId) ?? []).includes(userId),
    },
    storage,
    renderSource: fakeRenderSource,
    now: () => now,
  };

  return {
    adapters,
    installedApps,
    installedAppBundles,
    storage,
    addArtifact(fixture: ArtifactFixture) {
      artifacts.set(fixture.id, { versions: { 1: '<!doctype html><html><body>v1</body></html>' }, ...fixture });
    },
    updateArtifact(id: string, patch: Partial<ArtifactFixture>) {
      const current = artifacts.get(id);
      if (!current) throw new Error(`No artifact ${id}`);
      artifacts.set(id, { ...current, ...patch });
    },
    joinOrg(userId: string, organizationId: string) {
      memberships.set(userId, [...(memberships.get(userId) ?? []), organizationId]);
    },
    makeAdmin(userId: string, organizationId: string) {
      admins.set(organizationId, [...(admins.get(organizationId) ?? []), userId]);
    },
    setArtifactsEnabled(value: boolean) {
      platform.EnableArtifacts = String(value);
      invalidateSettingsCache();
      invalidateScopedSettingsCache();
    },
    setPlatformSetting(value: boolean) {
      platform.EnableInstalledApps = String(value);
      invalidateSettingsCache();
      invalidateScopedSettingsCache();
    },
    setOrgSetting(organizationId: string, value: boolean) {
      const existing = overrides.findIndex(row => row.scopeId === organizationId);
      if (existing >= 0) overrides.splice(existing, 1);
      overrides.push({
        scopeLevel: SettingScopeLevel.Organization as IScopedSetting['scopeLevel'],
        scopeId: organizationId,
        settingName: 'EnableInstalledApps',
        settingValue: String(value),
      });
      invalidateSettingsCache();
      invalidateScopedSettingsCache();
    },
    advance(milliseconds: number) {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

export type Harness = ReturnType<typeof createHarness>;
