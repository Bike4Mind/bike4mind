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
  type InstalledApp,
} from '@bike4mind/common';
import {
  currentTime,
  type AppBundleRecord,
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

function safeSegment(value: string, what: string): string {
  if (!SAFE_KEY_SEGMENT.test(value)) throw new Error(`${what} is not a safe storage key segment`);
  return value;
}

/** Every stored file of one owner lives under this prefix, so erasure can remove them in one sweep. */
export function ownerFilesPrefix(ownerId: string): string {
  return `installed-apps/owners/${safeSegment(ownerId, 'Owner id')}/`;
}

/** Every owner file of one bundle generation lives under this prefix; a release deletes exactly it. */
export function generationFilesPrefix(ownerId: string, generation: string): string {
  return `${ownerFilesPrefix(ownerId)}bundles/${safeSegment(generation, 'Bundle generation')}/`;
}

function hexOf(hash: AppContentHash): string {
  return hash.slice(hash.indexOf(':') + 1);
}

/** Object-storage key of one of the owner's bundle files, within its bundle generation. */
export function ownerFileKey(ownerId: string, generation: string, hash: AppContentHash): string {
  return `${generationFilesPrefix(ownerId, generation)}${hexOf(hash)}`;
}

/** Object-storage key of a blessed runtime script: identical for every tenant, so stored once. */
export function runtimeFileKey(hash: AppContentHash): string {
  return `installed-apps/runtime/${hash.replace(':', '/')}`;
}

/** Where a bundle file's bytes are stored. */
export function bundleFileKey(ownerId: string, bundle: StoredAppBundle, file: AppBundleFile): string {
  return bundle.runtimePaths.includes(file.path)
    ? runtimeFileKey(file.hash)
    : ownerFileKey(ownerId, bundle.generation, file.hash);
}

function mintGeneration(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The artifact types that build into an app bundle. */
export function buildableKind(type: string): ArtifactSourceKind | null {
  return type === 'html' || type === 'react' ? type : null;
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

async function storeFiles(
  ownerId: string,
  generation: string,
  files: readonly HashedFile[],
  adapters: InstalledAppBundleAdapters
): Promise<void> {
  const keyOf = (file: HashedFile) =>
    file.runtime ? runtimeFileKey(file.entry.hash) : ownerFileKey(ownerId, generation, file.entry.hash);
  const unique = new Map(files.map(file => [keyOf(file), file]));
  // allSettled, so no write is still in flight when a failed store deletes the generation's prefix.
  const results = await Promise.allSettled(
    [...unique].map(([key, file]) => adapters.storage.putIfAbsent(key, file.bytes, file.entry.content_type))
  );
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) throw failure.reason;
}

export type BuildAppBundleAdapters = InstalledAppBundleAdapters & {
  renderSource: AppSourceRenderer;
  now?: () => Date;
};

export type AppBundleInput = { kind: ArtifactSourceKind; source: string; title: string; description?: string | null };

/** Renders, hashes and stores the files of a new bundle generation. Writes no bundle record. */
async function renderGeneration(
  ownerId: string,
  input: AppBundleInput,
  manifest: AppManifest,
  adapters: BuildAppBundleAdapters
): Promise<StoredAppBundle> {
  assertWithinByteCap(new TextEncoder().encode(input.source).byteLength);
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
    generation: mintGeneration(),
  };
  try {
    await storeFiles(ownerId, built.generation, files, adapters);
  } catch (error) {
    // No record names this generation yet, so nothing else would ever delete what landed.
    try {
      await adapters.storage.deletePrefix(generationFilesPrefix(ownerId, built.generation));
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Storing the bundle failed and its files could not be removed');
    }
    throw error;
  }
  return built;
}

/** Whether a stored bundle was built from the same title and description the input would use. */
function manifestMatches(stored: StoredAppBundle, manifest: AppManifest): boolean {
  return stored.content.manifest.name === manifest.name && stored.content.manifest.description === manifest.description;
}

function withoutState(record: AppBundleRecord): StoredAppBundle {
  const { state: _state, ...bundle } = record;
  return bundle;
}

/** Each attempt loses only to another writer of the same record, so a few always settle in practice. */
const MAX_BUILD_ATTEMPTS = 5;

/**
 * The owner's ready bundle of one artifact version, built and stored when there is none. A ready
 * bundle built from the same title and description is returned without rendering, so repeat
 * installs cost a lookup; one built from an older title or description, or the generation named by
 * `discardGeneration` (a stored bundle that failed verification), is replaced. A new bundle's files
 * are written under a fresh generation before its record, so a ready record never names a missing
 * file; the record is then inserted, or swapped in for the record it replaces with a conditional
 * update. Whoever takes a generation out of the record deletes its files. Source or output over
 * APP_BUNDLE_MAX_TOTAL_BYTES is a 422.
 */
export async function buildAppBundle(
  source: AppBundleSource,
  input: AppBundleInput,
  adapters: BuildAppBundleAdapters,
  options: { discardGeneration?: string } = {}
): Promise<StoredAppBundle> {
  const store = adapters.db.installedAppBundles;
  const manifest = deriveAppManifest(input);
  let built: StoredAppBundle | null = null;
  try {
    for (let attempt = 0; attempt < MAX_BUILD_ATTEMPTS; attempt += 1) {
      const existing = await store.findBySource(source);
      const reusable =
        existing?.state === 'ready' &&
        existing.generation !== options.discardGeneration &&
        manifestMatches(existing, manifest);
      if (existing && reusable) return withoutState(existing);

      built ??= await renderGeneration(source.ownerId, input, manifest, adapters);
      const at = currentTime(adapters);
      // A record in an older bundle format is invisible to findBySource but still holds the source's
      // unique key; it is superseded like a stale bundle rather than blocking every insert.
      const outdated = existing ? null : await store.supersedeOutdated(source, built, at);
      const stored =
        outdated !== null ||
        (existing
          ? await store.replace(source, { generation: existing.generation, state: existing.state }, built, at)
          : await store.insertIfAbsent(source, built, at));
      if (stored) {
        const kept = built;
        built = null;
        const replacedGeneration = existing?.generation ?? outdated?.supersededGeneration ?? null;
        if (replacedGeneration) {
          try {
            await adapters.storage.deletePrefix(generationFilesPrefix(source.ownerId, replacedGeneration));
          } catch {
            // The swap is committed; the replaced files are unreferenced and go with the owner purge.
          }
        }
        return kept;
      }
      // Another build or a release changed the record first; look again.
    }
    throw new Error(`The bundle of ${source.artifactId}@${source.artifactVersion} kept changing while building it`);
  } finally {
    if (built) await adapters.storage.deletePrefix(generationFilesPrefix(source.ownerId, built.generation));
  }
}

export type ReleaseAppBundleAdapters = InstalledAppBundleAdapters & {
  db: { installedApps: Pick<InstalledAppStore, 'hasLivePin'> };
};

/**
 * Deletes the owner's bundle of an artifact version, record and owner files, once no live install of
 * the owner pins it. Called when an install stops being live (revoked) and when an install attempt
 * fails. Shared runtime scripts are never deleted here.
 *
 * Why a racing reinstall can never end up pinning deleted files: this claims the record (ready ->
 * releasing) BEFORE it checks for a live pin, and install inserts its pin BEFORE it re-validates that
 * the record it built is still ready in the same generation (install.ts). So either this pin check
 * sees the new install and hands the record back, or the install's re-validation sees the claim and
 * builds a fresh generation, whose file keys this release never touches. Files are only deleted
 * under a claim, taken here or inherited by re-claiming a leftover releasing record, and only within
 * the claimed generation's prefix.
 */
export async function releaseAppBundle(source: AppBundleSource, adapters: ReleaseAppBundleAdapters): Promise<void> {
  const store = adapters.db.installedAppBundles;
  const pinned = () => adapters.db.installedApps.hasLivePin(source.ownerId, source.artifactId, source.artifactVersion);
  if (await pinned()) return;
  const record = await store.findBySource(source);
  if (!record) return;
  // A leftover claim means an earlier release failed; take it over by re-claiming, never delete under it.
  if (record.state === 'releasing' && !(await store.unclaim(source, record.generation))) return;
  if (!(await store.claim(source, record.generation))) return;
  // A false unclaim means a build replaced the claimed record; its generation is then unreferenced.
  if ((await pinned()) && (await store.unclaim(source, record.generation))) return;
  await adapters.storage.deletePrefix(generationFilesPrefix(source.ownerId, record.generation));
  await store.deleteClaimed(source, record.generation);
}

/**
 * Points an install at `bundle` when it pins a different hash of the same artifact version (a
 * rebuild after its bundle was released or replaced). The consent it holds moves with it: the
 * bundle comes from the same source, so its capability requests are the same. Returns the install as
 * it now stands, which a concurrent repin may have pointed elsewhere.
 */
export async function repinInstall(
  record: InstalledApp,
  bundle: StoredAppBundle,
  adapters: { db: { installedApps: Pick<InstalledAppStore, 'repinBundle' | 'findByAppId'> }; now?: () => Date }
): Promise<InstalledApp> {
  if (record.bundle_hash === bundle.hash) return record;
  await adapters.db.installedApps.repinBundle(record.app_id, record.bundle_hash, bundle.hash, currentTime(adapters));
  const current = await adapters.db.installedApps.findByAppId(record.app_id);
  if (!current) throw new Error(`Install ${record.app_id} disappeared while repinning its bundle`);
  return current;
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
