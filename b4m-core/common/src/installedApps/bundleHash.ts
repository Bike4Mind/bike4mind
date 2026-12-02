import { z } from 'zod';
import { AppBundleDescriptorSchema, type AppBundleDescriptor, type AppBundleFile, type AppContentHash } from './bundle';
import type { AppManifest } from './manifest';

/**
 * The one derivation of an app bundle's content hash, shared by the bundle builder and the
 * desktop verifier: sha256 over a canonical JSON document of the manifest and the file entries,
 * each taken whole, as JSON. Identical content always hashes the same, whatever the artifact, the
 * file order, or the order of keys and capabilities.
 *
 * The hash covers every field of the manifest and file entries as SENT, including fields this
 * build does not know. A client therefore verifies the descriptor it received (readAppBundle),
 * never one it parsed first: parsing strips unknown fields and would hash a different document.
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

// The shape the hash input needs, and nothing more: fields are kept whole, unknown ones included.
const HashableContentSchema = z.object({
  manifest: z.looseObject({ capabilities: z.array(z.looseObject({ kind: z.string() })) }),
  files: z.array(z.looseObject({ path: z.string() })),
});

type HashableContent = z.infer<typeof HashableContentSchema>;

function hashInput({ manifest, files }: HashableContent): string {
  return canonicalJson({
    format: APP_BUNDLE_HASH_INPUT_FORMAT,
    manifest: {
      ...manifest,
      capabilities: [...manifest.capabilities].sort((a, b) => compareCodeUnits(a.kind, b.kind)),
    },
    files: [...files].sort((a, b) => compareCodeUnits(a.path, b.path)),
  });
}

/** The exact string computeAppBundleHash digests. Exposed so a mismatch can be diagnosed. */
export function appBundleHashInput(content: AppBundleContent): string {
  return hashInput(HashableContentSchema.parse(content));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The content hash of a bundle the builder produced. Uses WebCrypto: same result on every runtime. */
export async function computeAppBundleHash(content: AppBundleContent): Promise<AppContentHash> {
  return `sha256:${await sha256Hex(appBundleHashInput(content))}`;
}

/**
 * The outcome of reading a bundle descriptor received from the server. Only `ok` may be served;
 * every other outcome is a refusal the caller can branch on, never a throw.
 *  - `malformed`: not a descriptor at all.
 *  - `hash_mismatch`: the content does not match its hash (tampered or corrupted).
 *  - `unsupported`: intact, but uses something this client does not know (a newer format,
 *    capability kind or field value), so it cannot run here.
 */
export type AppBundleRead =
  | { status: 'ok'; bundle: AppBundleDescriptor }
  | { status: 'malformed' | 'hash_mismatch' | 'unsupported'; issues: string[] };

const ReceivedDescriptorSchema = HashableContentSchema.extend({ hash: z.string() });

function describeIssues(error: z.ZodError): string[] {
  return error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
}

/** Verify a received descriptor against its hash, then parse it. Never throws on bad input. */
export async function readAppBundle(received: unknown): Promise<AppBundleRead> {
  const shape = ReceivedDescriptorSchema.safeParse(received);
  if (!shape.success) return { status: 'malformed', issues: describeIssues(shape.error) };

  let input: string;
  try {
    input = hashInput(shape.data);
  } catch (error) {
    // Only a non-JSON value (a bigint, a function, NaN) gets here; it cannot be a real descriptor.
    return { status: 'malformed', issues: [error instanceof Error ? error.message : String(error)] };
  }
  const actual = `sha256:${await sha256Hex(input)}`;
  if (actual !== shape.data.hash) {
    return { status: 'hash_mismatch', issues: [`hash: expected ${shape.data.hash}, content hashes to ${actual}`] };
  }

  const parsed = AppBundleDescriptorSchema.safeParse(received);
  if (!parsed.success) return { status: 'unsupported', issues: describeIssues(parsed.error) };
  return { status: 'ok', bundle: parsed.data };
}
