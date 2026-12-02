import {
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
  type AppSourceFile,
  type AppSourceRenderer,
  type ArtifactSourceKind,
  type InstalledAppBundleAdapters,
} from './adapters';

export const APP_ENTRY_PATH = 'index.html';

const MANIFEST_NAME_MAX = 80;
const MANIFEST_DESCRIPTION_MAX = 500;
const FALLBACK_APP_NAME = 'Untitled app';

/** Object-storage key of a bundle file's bytes. Keyed by content alone, so equal bytes are stored once. */
export function bundleFileKey(hash: AppContentHash): string {
  return `installed-apps/files/${hash.replace(':', '/')}`;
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
}

type HashedFile = { entry: AppBundleFile; bytes: Uint8Array };

async function hashFile(file: AppSourceFile): Promise<HashedFile> {
  return {
    entry: {
      path: file.path,
      size: file.bytes.byteLength,
      hash: await sha256Of(file.bytes),
      content_type: file.contentType,
    },
    bytes: file.bytes,
  };
}

async function storeFiles(files: readonly HashedFile[], adapters: InstalledAppBundleAdapters): Promise<void> {
  const unique = new Map(files.map(file => [file.entry.hash, file]));
  await Promise.all(
    [...unique.values()].map(file =>
      adapters.storage.putIfAbsent(bundleFileKey(file.entry.hash), file.bytes, file.entry.content_type)
    )
  );
}

export type BuiltAppBundle = { hash: AppContentHash; content: AppBundleContent };

export type BuildAppBundleAdapters = InstalledAppBundleAdapters & {
  renderSource: AppSourceRenderer;
  now?: () => Date;
};

/**
 * Builds the immutable bundle for one artifact version and stores it content-addressed. Idempotent:
 * the same source always yields the same hash, and content already stored is not written again.
 * Files are stored before the bundle record, so a stored bundle never names a missing file.
 */
export async function buildAppBundle(
  input: { kind: ArtifactSourceKind; source: string; title: string; description?: string | null },
  adapters: BuildAppBundleAdapters
): Promise<BuiltAppBundle> {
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
  const hash = await computeAppBundleHash(content);

  if (await adapters.db.installedAppBundles.findContentByHash(hash)) return { hash, content };
  await storeFiles(files, adapters);
  await adapters.db.installedAppBundles.insertIfAbsent(hash, content, currentTime(adapters));
  return { hash, content };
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
