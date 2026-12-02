import type { AppBundleDescriptor, AppBundleFile, AppContentHash } from './bundle';
import type { AppManifest } from './manifest';

/**
 * The one derivation of an app bundle's content hash, shared by the bundle builder and the
 * desktop verifier: sha256 over a canonical JSON document of the manifest and the files' path,
 * size, content type and hash. Identical content always hashes the same, whatever the artifact,
 * the file order or the order of keys and capabilities.
 *
 * Changing anything here changes every bundle hash: bump APP_BUNDLE_HASH_INPUT_FORMAT and keep
 * the old derivation for verifying bundles built with it.
 */
export const APP_BUNDLE_HASH_INPUT_FORMAT = 'b4m-app-bundle/1';

export type AppBundleContent = { manifest: AppManifest; files: readonly AppBundleFile[] };

function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** JSON with object keys sorted by code unit, no whitespace, and undefined members omitted. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Cannot canonicalize a non-finite number: ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([a], [b]) => compareCodeUnits(a, b))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`);
    return `{${members.join(',')}}`;
  }
  throw new Error(`Cannot canonicalize a ${typeof value}`);
}

/** The exact string computeAppBundleHash digests. Exposed so a mismatch can be diagnosed. */
export function appBundleHashInput({ manifest, files }: AppBundleContent): string {
  return canonicalJson({
    format: APP_BUNDLE_HASH_INPUT_FORMAT,
    manifest: {
      ...manifest,
      capabilities: [...manifest.capabilities].sort((a, b) => compareCodeUnits(a.kind, b.kind)),
    },
    files: [...files]
      .sort((a, b) => compareCodeUnits(a.path, b.path))
      .map(({ path, size, content_type, hash }) => ({ path, size, content_type, hash })),
  });
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The content hash of a bundle. Uses WebCrypto, so it runs the same on server, desktop and web. */
export async function computeAppBundleHash(content: AppBundleContent): Promise<AppContentHash> {
  return `sha256:${await sha256Hex(appBundleHashInput(content))}`;
}

/** Whether a descriptor's `hash` matches its manifest and files. */
export async function verifyAppBundleHash(bundle: AppBundleDescriptor): Promise<boolean> {
  return (await computeAppBundleHash(bundle)) === bundle.hash;
}
