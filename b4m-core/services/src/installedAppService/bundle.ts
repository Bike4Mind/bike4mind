import {
  UnprocessableEntityError,
  APP_BRIDGE_API_VERSION,
  APP_BUNDLE_FORMAT_VERSION,
  APP_BUNDLE_MAX_FILES,
  APP_MANIFEST_VERSION,
  AppBundleDescriptorSchema,
  AppBundlePathSchema,
  computeAppBundleHash,
  type AppBundleContent,
  type AppBundleDescriptor,
  type AppBundleFile,
  type AppContentHash,
  type AppManifest,
} from '@bike4mind/common';
import {
  currentTime,
  type AppBundleSource,
  type AppSourceFile,
  type AppSourceRenderer,
  type ArtifactSourceKind,
  type InstalledAppBundleAdapters,
  type InstalledAppStore,
  type StoredAppBundle,
} from './adapters';

export const APP_ENTRY_PATH = 'index.html';

/** Largest total size of a bundle's files, and of the source it is built from, in bytes. */
export const APP_BUNDLE_MAX_TOTAL_BYTES = 20 * 1024 * 1024;

const MANIFEST_NAME_MAX = 80;
const MANIFEST_DESCRIPTION_MAX = 500;
const FALLBACK_APP_NAME = 'Untitled app';
const SAFE_KEY_SEGMENT = /^[A-Za-z0-9_-]+$/;

function ownerSegment(ownerId: string): string {
  if (!SAFE_KEY_SEGMENT.test(ownerId)) throw new Error('Owner id is not a safe storage key segment');
  return ownerId;
}

/** Every stored file of one owner lives under this prefix, so erasure can remove them in one sweep. */
export function ownerFilesPrefix(ownerId: string): string {
  return `installed-apps/owners/${ownerSegment(ownerId)}/`;
}

/** Object-storage key of one of the owner's bundle files. */
export function ownerFileKey(ownerId: string, hash: AppContentHash): string {
  return `${ownerFilesPrefix(ownerId)}files/${hash.replace(':', '/')}`;
}

/** Object-storage key of a blessed runtime script: identical for every tenant, so stored once. */
export function runtimeFileKey(hash: AppContentHash): string {
  return `installed-apps/runtime/${hash.replace(':', '/')}`;
}

/** Where a bundle file's bytes are stored. */
export function bundleFileKey(ownerId: string, bundle: StoredAppBundle, file: AppBundleFile): string {
  return bundle.runtimePaths.includes(file.path) ? runtimeFileKey(file.hash) : ownerFileKey(ownerId, file.hash);
}

/**
 * The manifest built into an artifact's bundle. Artifacts declare no capability requests today, so
 * every app is browser tier; capabilities arrive with a declaration format on the artifact side.
 */
export function deriveAppManifest(artifact: { title: string; description?: string | null }): AppManifest {
  const name = artifact.title.trim().slice(0, MANIFEST_NAME_MAX).trim();
  const description = artifact.description?.trim().slice(0, MANIFEST_DESCRIPTION_MAX).trim();
  return {
    manifest_version: APP_MANIFEST_VERSION,
    api_version: APP_BRIDGE_API_VERSION,
    name: name || FALLBACK_APP_NAME,
    ...(description ? { description } : {}),
    entry: APP_ENTRY_PATH,
    capabilities: [],
  };
}

async function sha256Of(bytes: Uint8Array): Promise<AppContentHash> {
  // Copied into a plain ArrayBuffer: WebCrypto does not accept a view over a SharedArrayBuffer.
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

/** The renderer is ours, so a file list that breaks the bundle rules is a server bug, not bad input. */
function assertRenderedFiles(files: readonly AppSourceFile[]): void {
  if (files.length === 0 || files.length > APP_BUNDLE_MAX_FILES) {
    throw new Error(`App source rendered ${files.length} files; expected 1 to ${APP_BUNDLE_MAX_FILES}`);
  }
  const paths = new Set<string>();
  for (const file of files) {
    AppBundlePathSchema.parse(file.path);
    if (paths.has(file.path)) throw new Error(`App source rendered ${file.path} twice`);
    paths.add(file.path);
  }
  if (!paths.has(APP_ENTRY_PATH)) throw new Error(`App source rendered no ${APP_ENTRY_PATH}`);
  assertWithinByteCap(files.reduce((total, file) => total + file.bytes.byteLength, 0));
}

function assertWithinByteCap(bytes: number): void {
  if (bytes > APP_BUNDLE_MAX_TOTAL_BYTES) {
    throw new UnprocessableEntityError(
      `This artifact is too large to install as an app (limit ${APP_BUNDLE_MAX_TOTAL_BYTES} bytes)`
    );
  }
}

type HashedFile = { entry: AppBundleFile; bytes: Uint8Array; runtime: boolean };

async function hashFile(file: AppSourceFile): Promise<HashedFile> {
  return {
    entry: {
      path: file.path,
      size: file.bytes.byteLength,
      hash: await sha256Of(file.bytes),
      content_type: file.contentType,
    },
    bytes: file.bytes,
    runtime: file.runtime === true,
  };
}

function storageKey(ownerId: string, file: HashedFile): string {
  return file.runtime ? runtimeFileKey(file.entry.hash) : ownerFileKey(ownerId, file.entry.hash);
}

async function storeFiles(
  ownerId: string,
  files: readonly HashedFile[],
  adapters: InstalledAppBundleAdapters
): Promise<void> {
  const unique = new Map(files.map(file => [storageKey(ownerId, file), file]));
  await Promise.all(
    [...unique].map(([key, file]) => adapters.storage.putIfAbsent(key, file.bytes, file.entry.content_type))
  );
}

export type BuildAppBundleAdapters = InstalledAppBundleAdapters & {
  renderSource: AppSourceRenderer;
  now?: () => Date;
};

/**
 * The owner's bundle of one artifact version, built and stored on first use. An existing bundle is
 * returned without rendering, so repeat installs cost a lookup. Files are stored before the bundle
 * record, so a stored bundle never names a missing file. Source or output over
 * APP_BUNDLE_MAX_TOTAL_BYTES is a 422.
 */
export async function buildAppBundle(
  source: AppBundleSource,
  input: { kind: ArtifactSourceKind; source: string; title: string; description?: string | null },
  adapters: BuildAppBundleAdapters
): Promise<StoredAppBundle> {
  const existing = await adapters.db.installedAppBundles.findBySource(source);
  if (existing) return existing;
  assertWithinByteCap(new TextEncoder().encode(input.source).byteLength);

  const manifest = deriveAppManifest(input);
  const rendered = await adapters.renderSource({
    kind: input.kind,
    source: input.source,
    title: manifest.name,
    entryPath: APP_ENTRY_PATH,
  });
  assertRenderedFiles(rendered);
  const files = await Promise.all(rendered.map(hashFile));
  const content: AppBundleContent = { manifest, files: files.map(file => file.entry) };
  const built: StoredAppBundle = {
    hash: await computeAppBundleHash(content),
    content,
    runtimePaths: files.filter(file => file.runtime).map(file => file.entry.path),
  };

  await storeFiles(source.ownerId, files, adapters);
  await adapters.db.installedAppBundles.insertIfAbsent(source, built, currentTime(adapters));
  // A concurrent build of the same version may have stored first; serve the stored one.
  return (await adapters.db.installedAppBundles.findBySource(source)) ?? built;
}

export type ReleaseAppBundleAdapters = InstalledAppBundleAdapters & {
  db: { installedApps: Pick<InstalledAppStore, 'hasLivePin'> };
  now?: () => Date;
};

/**
 * Deletes the owner's bundle of an artifact version, and the stored files no other bundle of the
 * owner lists, once no live install of the owner pins it. Called when an install stops being live
 * (revoked) and when an install attempt fails after building. Shared runtime scripts are never
 * deleted here. An install racing this release rebuilds its bundle (install.ts), so file deletion
 * is skipped whenever a live pin reappears.
 */
export async function releaseAppBundle(source: AppBundleSource, adapters: ReleaseAppBundleAdapters): Promise<void> {
  const pinned = () => adapters.db.installedApps.hasLivePin(source.ownerId, source.artifactId, source.artifactVersion);
  if (await pinned()) return;
  const removed = await adapters.db.installedAppBundles.deleteBySource(source);
  if (!removed) return;
  if (await pinned()) {
    // A reinstall may have read this record before the delete; put it back so its pin resolves.
    await adapters.db.installedAppBundles.insertIfAbsent(source, removed, currentTime(adapters));
    return;
  }
  const ownerFiles = removed.content.files.filter(file => !removed.runtimePaths.includes(file.path));
  const hashes = [...new Set(ownerFiles.map(file => file.hash))];
  for (const hash of hashes) {
    if (await adapters.db.installedAppBundles.ownerReferencesFile(source.ownerId, hash)) continue;
    await adapters.storage.delete(ownerFileKey(source.ownerId, hash));
  }
}

/** Removes every bundle file the owner has stored (erasure). Bundle records go with the registry. */
export async function purgeOwnerBundleFiles(ownerId: string, storage: InstalledAppBundleAdapters['storage']) {
  await storage.deletePrefix(ownerFilesPrefix(ownerId));
}

/** The descriptor an install serves: its pinned artifact version plus the stored content. */
export function toBundleDescriptor(
  pin: { artifact_id: string; artifact_version: number; bundle_hash: AppContentHash },
  content: AppBundleContent
): AppBundleDescriptor {
  return AppBundleDescriptorSchema.parse({
    format_version: APP_BUNDLE_FORMAT_VERSION,
    hash: pin.bundle_hash,
    artifact_id: pin.artifact_id,
    artifact_version: pin.artifact_version,
    manifest: content.manifest,
    files: content.files,
  });
}
