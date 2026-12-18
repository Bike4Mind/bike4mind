import type {
  AppBundleContent,
  AppContentHash,
  AppId,
  IArtifactRepository,
  InstalledApp,
  InstalledAppState,
  InstalledAppStatus,
} from '@bike4mind/common';
import type { ScopedSettingsDb } from '../settings';

// The dependencies installedAppService takes, declared structurally so the service never imports
// a database or storage implementation. packages/server-utils/src/installedApps wires the real ones.

/** One install, or an owner's installs (optionally of one organization scope; `null` is personal). */
export type InstalledAppTarget =
  | { appId: AppId }
  | { ownerId: string; organizationId?: string | null }
  /** Every owner's installs of one artifact. */
  | { artifactId: string };
export type InstalledAppStatusMatch = { state: InstalledAppState; reason?: string };

/** Implemented by installedAppRepository in packages/database (InstalledAppModel.ts). */
export type InstalledAppStore = {
  insert(record: InstalledApp): Promise<'created' | 'duplicate'>;
  findByAppId(appId: AppId): Promise<InstalledApp | null>;
  findLiveByOwnerAndArtifact(ownerId: string, artifactId: string): Promise<InstalledApp | null>;
  listByOwner(
    ownerId: string,
    page: { afterId?: string; limit: number }
  ): Promise<{ items: InstalledApp[]; nextAfterId: string | null }>;
  /** One conditional update per record: moves installs in ANY of the `from` statuses to `to`. */
  transitionStatus(
    target: InstalledAppTarget,
    from: readonly InstalledAppStatusMatch[],
    to: InstalledAppStatus,
    at: Date
  ): Promise<number>;
  countLiveByOwner(ownerId: string): Promise<number>;
  hasLivePin(ownerId: string, artifactId: string, artifactVersion: number): Promise<boolean>;
  /** The organization scopes (`null` for personal) the owner has live installs in. */
  liveOrganizationScopes(ownerId: string): Promise<(string | null)[]>;
  /** Deletes the owner's revoked installs beyond the newest `keep`. */
  pruneRevoked(ownerId: string, keep: number): Promise<number>;
  /**
   * Moves the install, and the bundle hash its grants and declines record, from bundle `fromHash`
   * to `toHash`; nothing changes unless it still pins `fromHash`. Whether it changed.
   */
  repinBundle(appId: AppId, fromHash: AppContentHash, toHash: AppContentHash, at: Date): Promise<boolean>;
  /** Deletes one install record outright (an install attempt that failed after inserting it). */
  deleteByAppId(appId: AppId): Promise<boolean>;
};

/** Which owner's bundle of which artifact version. */
export type AppBundleSource = { ownerId: string; artifactId: string; artifactVersion: number };

/**
 * A stored bundle: its hash, hashed content, which paths are shared runtime scripts, and the
 * generation whose storage prefix holds its owner files (bundle.ts keys). Every build writes a fresh
 * generation, so two records never share an owner file key.
 */
export type StoredAppBundle = {
  hash: AppContentHash;
  content: AppBundleContent;
  runtimePaths: string[];
  generation: string;
};

/** `releasing`: a release has claimed the record and may be deleting its files; it is never served. */
export type AppBundleState = 'ready' | 'releasing';

export type AppBundleRecord = StoredAppBundle & { state: AppBundleState };

/** The state and generation a conditional bundle-record update requires the record to still have. */
export type AppBundleExpectation = { generation: string; state: AppBundleState };

/**
 * Implemented by installedAppBundleRepository in packages/database (InstalledAppBundleModel.ts).
 * One record per source; every write is a single-document conditional update, and the record itself
 * is the lock between a build and a release of the same source (bundle.ts).
 */
export type InstalledAppBundleStore = {
  findBySource(source: AppBundleSource): Promise<AppBundleRecord | null>;
  /** Stores `bundle` as ready unless the source has a record. Whether this call stored it. */
  insertIfAbsent(source: AppBundleSource, bundle: StoredAppBundle, at: Date): Promise<boolean>;
  /**
   * Swaps `bundle` (ready) in for a record of the source stored in an older bundle format, which
   * findBySource does not return. Null when there was none; otherwise the generation it held, null
   * when that record predates generations.
   */
  supersedeOutdated(
    source: AppBundleSource,
    bundle: StoredAppBundle,
    at: Date
  ): Promise<{ supersededGeneration: string | null } | null>;
  /** Replaces the source's record with `bundle` (ready) only while it still matches `expected`. */
  replace(source: AppBundleSource, expected: AppBundleExpectation, bundle: StoredAppBundle, at: Date): Promise<boolean>;
  /** ready -> releasing, only for this generation. There is no way back: see releaseAppBundle. */
  claim(source: AppBundleSource, generation: string): Promise<boolean>;
  /** Deletes the record only while it is this generation and releasing. */
  deleteClaimed(source: AppBundleSource, generation: string): Promise<boolean>;
  /** One page, oldest first, of the sources of any owner that have a bundle record of the artifact. */
  listSourcesByArtifact(
    artifactId: string,
    page: { afterId?: string; limit: number }
  ): Promise<{ sources: AppBundleSource[]; nextAfterId: string | null }>;
};

/** Object storage for bundle file bytes (keys in bundle.ts). */
export type AppFileStorage = {
  /** Writes the object unless one already exists at the key. Never overwrites. */
  putIfAbsent(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** A short-lived https GET URL that downloads the object as an attachment, never as a page. */
  signedDownloadUrl(key: string, expiresInSeconds: number): Promise<string>;
  /** Deletes the object; a missing object is not an error. */
  delete(key: string): Promise<void>;
  /** Deletes every object under the prefix. */
  deletePrefix(prefix: string): Promise<void>;
};

export type ArtifactSourceKind = 'html' | 'react';

/**
 * One file of an app bundle before it is hashed and stored. `runtime` marks a blessed platform
 * script: the same bytes for every tenant, so it is stored once in a shared location.
 */
export type AppSourceFile = { path: string; bytes: Uint8Array; contentType: string; runtime?: true };

/**
 * Turns a pinned artifact version into the files of its bundle, entry document first at
 * `entryPath`. Throws UnprocessableEntityError when the source cannot be built (for example, it
 * does not compile); any other error is a server-side build failure.
 */
export type AppSourceRenderer = (input: {
  kind: ArtifactSourceKind;
  source: string;
  title: string;
  entryPath: string;
}) => Promise<AppSourceFile[]>;

export type InstalledAppOrganizations = {
  /** Every organization the user is a member of. */
  findMembershipOrgIds(userId: string): Promise<string[]>;
  /** Whether the user may administer the organization (manage its members). */
  canAdminister(userId: string, organizationId: string): Promise<boolean>;
};

export type InstalledAppCoreAdapters = {
  db: {
    installedApps: InstalledAppStore;
    artifacts: Pick<IArtifactRepository, 'findOne' | 'find'>;
    settings: ScopedSettingsDb;
  };
  organizations: InstalledAppOrganizations;
  /** Injected for tests; defaults to the wall clock. */
  now?: () => Date;
};

export type InstalledAppBundleAdapters = {
  db: { installedAppBundles: InstalledAppBundleStore };
  storage: AppFileStorage;
};

export function currentTime(adapters: { now?: () => Date }): Date {
  return adapters.now ? adapters.now() : new Date();
}
