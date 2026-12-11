import {
  SettingScopeLevel,
  UnprocessableEntityError,
  type IArtifactDocument,
  type InstalledApp,
  type IScopedSetting,
  type ScopeRef,
} from '@bike4mind/common';
import { invalidateScopedSettingsCache, invalidateSettingsCache } from '@bike4mind/utils';
import type {
  AppBundleExpectation,
  AppBundleRecord,
  AppBundleSource,
  AppFileStorage,
  AppSourceRenderer,
  InstalledAppBundleStore,
  InstalledAppStore,
  StoredAppBundle,
} from '../adapters';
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
  const store: InstalledAppStore & {
    rows: typeof rows;
    forceDuplicate: boolean;
    /** Runs before an insert checks for a clash, so a test can interleave another flow there. */
    beforeInsert?: () => Promise<void>;
  } = {
    rows,
    forceDuplicate: false,
    async insert(record) {
      if (store.beforeInsert) await store.beforeInsert();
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
          'appId' in target
            ? row.record.app_id === target.appId
            : 'artifactId' in target
              ? row.record.artifact_id === target.artifactId
              : row.record.owner_id === target.ownerId &&
                (target.organizationId === undefined || row.record.organization_id === target.organizationId);
        const status = row.record.status as { state: string; reason?: string };
        const matchesStatus = from.some(
          match => status.state === match.state && (match.reason === undefined || status.reason === match.reason)
        );
        if (!matchesTarget || !matchesStatus) continue;
        row.record = { ...row.record, status: structuredClone(to), updated_at: at.toISOString() };
        changed += 1;
      }
      return changed;
    },
    async countLiveByOwner(ownerId) {
      return rows.filter(row => row.record.owner_id === ownerId && LIVE.has(row.record.status.state)).length;
    },
    async hasLivePin(ownerId, artifactId, artifactVersion) {
      return rows.some(
        row =>
          row.record.owner_id === ownerId &&
          row.record.artifact_id === artifactId &&
          row.record.artifact_version === artifactVersion &&
          LIVE.has(row.record.status.state)
      );
    },
    async liveOrganizationScopes(ownerId) {
      const live = rows.filter(row => row.record.owner_id === ownerId && LIVE.has(row.record.status.state));
      return [...new Set(live.map(row => row.record.organization_id))];
    },
    async pruneRevoked(ownerId, keep) {
      const revoked = rows
        .filter(row => row.record.owner_id === ownerId && row.record.status.state === 'revoked')
        .sort((a, b) => b.record.updated_at.localeCompare(a.record.updated_at) || b.seq - a.seq);
      const stale = new Set(revoked.slice(keep));
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (stale.has(rows[index]!)) rows.splice(index, 1);
      }
      return stale.size;
    },
    async repinBundle(appId, fromHash, toHash, at) {
      const row = rows.find(
        candidate => candidate.record.app_id === appId && candidate.record.bundle_hash === fromHash
      );
      if (!row) return false;
      row.record = {
        ...row.record,
        bundle_hash: toHash,
        grants: row.record.grants.map(grant => ({ ...grant, bundle_hash: toHash })),
        declined: row.record.declined.map(decline => ({ ...decline, bundle_hash: toHash })),
        updated_at: at.toISOString(),
      };
      return true;
    },
    async deleteByAppId(appId) {
      const index = rows.findIndex(row => row.record.app_id === appId);
      if (index < 0) return false;
      rows.splice(index, 1);
      return true;
    },
  };
  return store;
}

export const sourceKey = (source: AppBundleSource) =>
  `${source.ownerId}|${source.artifactId}|${source.artifactVersion}`;

type Hook = () => Promise<void>;
type BundleStoreOp =
  | 'findBySource'
  | 'insertIfAbsent'
  | 'supersedeOutdated'
  | 'replace'
  | 'claim'
  | 'deleteClaimed'
  | 'listSourcesByArtifact';

/** A promise the test resolves by hand, to hold one flow at a hook while another runs. */
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(settle => {
    resolve = settle;
  });
  return { promise, resolve };
}

export function createBundleStore() {
  const bundles = new Map<string, AppBundleRecord & { ownerId: string }>();
  /** Records stored in an older bundle format, by source key: findBySource does not return them. */
  const outdated = new Map<string, { generation: string | null }>();
  /** Insertion order of each source's record, standing in for its Mongo _id. */
  const ids = new Map<string, number>();
  let nextId = 0;
  /** Runs before the named operation reads or writes, so a test can interleave another flow there. */
  const before: Partial<Record<BundleStoreOp, Hook>> = {};
  const hook = async (op: BundleStoreOp) => {
    const run = before[op];
    if (run) await run();
  };
  const matches = (key: string, expected: AppBundleExpectation) => {
    const current = bundles.get(key);
    return current !== undefined && current.generation === expected.generation && current.state === expected.state;
  };
  const ready = (source: AppBundleSource, bundle: StoredAppBundle) => ({
    ...structuredClone(bundle),
    state: 'ready' as const,
    ownerId: source.ownerId,
  });
  const store: InstalledAppBundleStore & {
    bundles: typeof bundles;
    outdated: typeof outdated;
    inserts: number;
    before: typeof before;
  } = {
    bundles,
    outdated,
    inserts: 0,
    before,
    async findBySource(source) {
      await hook('findBySource');
      const stored = bundles.get(sourceKey(source));
      if (!stored) return null;
      const { ownerId: _ownerId, ...record } = structuredClone(stored);
      return record;
    },
    async insertIfAbsent(source, bundle) {
      await hook('insertIfAbsent');
      store.inserts += 1;
      const key = sourceKey(source);
      if (bundles.has(key) || outdated.has(key)) return false;
      bundles.set(key, ready(source, bundle));
      ids.set(key, (nextId += 1));
      return true;
    },
    async supersedeOutdated(source, bundle) {
      await hook('supersedeOutdated');
      const key = sourceKey(source);
      const previous = outdated.get(key);
      if (!previous) return null;
      outdated.delete(key);
      bundles.set(key, ready(source, bundle));
      ids.set(key, (nextId += 1));
      return { supersededGeneration: previous.generation };
    },
    async replace(source, expected, bundle) {
      await hook('replace');
      const key = sourceKey(source);
      if (!matches(key, expected)) return false;
      bundles.set(key, ready(source, bundle));
      return true;
    },
    async claim(source, generation) {
      await hook('claim');
      const key = sourceKey(source);
      if (!matches(key, { generation, state: 'ready' })) return false;
      bundles.get(key)!.state = 'releasing';
      return true;
    },
    async deleteClaimed(source, generation) {
      await hook('deleteClaimed');
      const key = sourceKey(source);
      if (!matches(key, { generation, state: 'releasing' })) return false;
      bundles.delete(key);
      ids.delete(key);
      return true;
    },
    async listSourcesByArtifact(artifactId, page) {
      await hook('listSourcesByArtifact');
      const after = page.afterId === undefined ? 0 : Number(page.afterId);
      const rows = [...bundles.keys()]
        .filter(key => key.split('|')[1] === artifactId)
        .map(key => ({ key, id: ids.get(key)! }))
        .filter(row => row.id > after)
        .sort((a, b) => a.id - b.id)
        .slice(0, page.limit);
      return {
        sources: rows.map(({ key }) => {
          const [ownerId, id, version] = key.split('|');
          return { ownerId: ownerId!, artifactId: id!, artifactVersion: Number(version) };
        }),
        nextAfterId: rows.length === page.limit ? String(rows.at(-1)!.id) : null,
      };
    },
  };
  return store;
}

export type SignedDownload = { key: string; expiresInSeconds: number };

export function createFileStorage() {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  const signed: SignedDownload[] = [];
  const storage: AppFileStorage & {
    objects: typeof objects;
    puts: number;
    signed: typeof signed;
    /** Runs before a prefix delete removes anything, so a test can interleave another flow there. */
    beforeDeletePrefix?: (prefix: string) => Promise<void>;
    /** Makes the write of a matching key fail after the other writes of the batch land. */
    failPut?: (key: string) => boolean;
  } = {
    objects,
    puts: 0,
    signed,
    async putIfAbsent(key, body, contentType) {
      storage.puts += 1;
      if (storage.failPut?.(key)) throw new Error(`Storage write failed: ${key}`);
      if (!objects.has(key)) objects.set(key, { body, contentType });
    },
    async signedDownloadUrl(key, expiresInSeconds) {
      if (!objects.has(key)) throw new Error(`Signing a missing object: ${key}`);
      signed.push({ key, expiresInSeconds });
      return `https://files.example.test/${key}?expires=${expiresInSeconds}`;
    },
    async delete(key) {
      objects.delete(key);
    },
    async deletePrefix(prefix) {
      if (storage.beforeDeletePrefix) await storage.beforeDeletePrefix(prefix);
      for (const key of [...objects.keys()]) if (key.startsWith(prefix)) objects.delete(key);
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
    {
      path: 'static/lib/react@18.x.js',
      bytes: encoder.encode('/* react */'),
      contentType: 'text/javascript',
      runtime: true,
    },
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
  // The shipped default is off (settings.ts); tests start with it on and turn it off where they test that.
  const platform: Record<string, string> = { EnableInstalledApps: 'true' };
  const overrides: Array<Partial<IScopedSetting>> = [];
  let now = T0;
  invalidateSettingsCache();
  invalidateScopedSettingsCache();

  const installedApps = createInstalledAppStore();
  const installedAppBundles = createBundleStore();
  const storage = createFileStorage();

  function artifactDocument(id: string): IArtifactDocument | null {
    const fixture = artifacts.get(id);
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
  }

  const adapters: InstallAppAdapters = {
    db: {
      installedApps,
      installedAppBundles,
      artifacts: {
        findOne: async (filter: { id?: string }) => (filter.id === undefined ? null : artifactDocument(filter.id)),
        find: async (filter: { id?: { $in?: string[] } }) =>
          (filter.id?.$in ?? []).flatMap(id => {
            const document = artifactDocument(id);
            return document ? [document] : [];
          }),
      } as unknown as InstallAppAdapters['db']['artifacts'],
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
    setPlatformSetting(value: boolean | undefined) {
      if (value === undefined) delete platform.EnableInstalledApps;
      else platform.EnableInstalledApps = String(value);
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
