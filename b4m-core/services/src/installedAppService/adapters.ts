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

export type InstalledAppTarget = { appId: AppId } | { ownerId: string };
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
  transitionStatus(
    target: InstalledAppTarget,
    from: InstalledAppStatusMatch,
    to: InstalledAppStatus,
    at: Date
  ): Promise<number>;
};

/** Implemented by installedAppBundleRepository in packages/database (InstalledAppBundleModel.ts). */
export type InstalledAppBundleStore = {
  findContentByHash(hash: AppContentHash): Promise<AppBundleContent | null>;
  insertIfAbsent(hash: AppContentHash, content: AppBundleContent, at: Date): Promise<void>;
};

/** Object storage for bundle file bytes, keyed by the bytes' own hash. */
export type AppFileStorage = {
  /** Writes the object unless one already exists at the key. Never overwrites. */
  putIfAbsent(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** A short-lived https GET URL for the object. */
  signedGetUrl(key: string, expiresInSeconds: number, contentType: string): Promise<string>;
};

export type ArtifactSourceKind = 'html' | 'react';

/** One file of an app bundle before it is hashed and stored. */
export type AppSourceFile = { path: string; bytes: Uint8Array; contentType: string };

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
    artifacts: Pick<IArtifactRepository, 'findOne'>;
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
