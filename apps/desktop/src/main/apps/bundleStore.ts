import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AppBundlePathSchema,
  readAppBundle,
  type AppBundleDescriptor,
  type AppBundleFile,
  type AppBundlePath,
  type AppContentHash,
  type AppId,
} from '@bike4mind/common';
import { z } from 'zod';
import type { InstalledAppLaunchRefusal } from '@shared/installedApps';
import { BundleFileRejectedError, serverFailureOf, type InstalledAppsServer } from './serverClient';

/** A bundle whose descriptor matched its own hash and the install's pin. Only this is served. */
export type VerifiedAppBundle = {
  readonly hash: AppContentHash;
  readonly descriptor: AppBundleDescriptor;
  readonly files: ReadonlyMap<string, AppBundleFile>;
};

export type AppBundleLoad =
  { status: 'ok'; bundle: VerifiedAppBundle } | { status: 'refused'; refusal: InstalledAppLaunchRefusal };

export type AppBundleFileRead =
  | { status: 'ok'; file: AppBundleFile; bytes: Uint8Array }
  | { status: 'not_found' }
  /** The cached bytes no longer match the descriptor; they were discarded and are never served. */
  | { status: 'corrupt' };

// Lenient on `bundle` so readAppBundle sees the descriptor exactly as sent (see bundleHash.ts).
const BundleResponseEnvelopeSchema = z.object({
  bundle: z.unknown(),
  downloads: z.array(z.object({ path: AppBundlePathSchema, url: z.url({ protocol: /^https$/ }) })),
});

const DOWNLOAD_CONCURRENCY = 4;

/**
 * App bundles on disk, content-addressed: `descriptors/<bundle hash>.json` holds a descriptor as
 * received and `blobs/<file hash>` each file, so two bundles sharing a file store it once. A
 * descriptor is written only after every file it lists is on disk and verified, so its presence
 * marks a complete bundle. Every read re-checks the bytes against the descriptor: what reaches
 * the scheme handler always hashed to what the verified descriptor says.
 */
export class AppBundleStore {
  private readonly loads = new Map<AppContentHash, Promise<AppBundleLoad>>();

  constructor(
    private readonly root: string,
    private readonly server: Pick<InstalledAppsServer, 'fetchBundle' | 'downloadFile'>
  ) {}

  /** The verified bundle pinned at `pinnedHash`, from the cache or else from the server. */
  load(appId: AppId, pinnedHash: AppContentHash): Promise<AppBundleLoad> {
    const inFlight = this.loads.get(pinnedHash);
    if (inFlight) return inFlight;
    const load = this.loadUncached(appId, pinnedHash).finally(() => this.loads.delete(pinnedHash));
    this.loads.set(pinnedHash, load);
    return load;
  }

  async readFile(bundle: VerifiedAppBundle, path: string): Promise<AppBundleFileRead> {
    const file = bundle.files.get(path);
    if (!file) return { status: 'not_found' };
    const bytes = await this.readBlob(file.hash);
    if (bytes === null) return { status: 'not_found' };
    if (bytes.byteLength !== file.size || contentHash(bytes) !== file.hash) {
      await rm(this.blobPath(file.hash), { force: true });
      return { status: 'corrupt' };
    }
    return { status: 'ok', file, bytes };
  }

  /** Delete every cached bundle not in `keep`, then every file no remaining bundle lists. */
  async prune(keep: ReadonlySet<AppContentHash>): Promise<void> {
    // A load in flight may be writing blobs no descriptor lists yet; the next prune gets them.
    if (this.loads.size > 0) return;
    const referenced = new Set<string>();
    for (const name of await listDirectory(this.descriptorsDir)) {
      const hash = hashFromFileName(name.replace(/\.json$/, ''));
      if (hash !== null && keep.has(hash)) {
        const cached = await this.readCachedDescriptor(hash);
        if (cached) {
          for (const file of cached.descriptor.files) referenced.add(fileNameOf(file.hash));
          continue;
        }
      }
      await rm(join(this.descriptorsDir, name), { force: true });
    }
    for (const name of await listDirectory(this.blobsDir)) {
      if (!referenced.has(name)) await rm(join(this.blobsDir, name), { force: true });
    }
  }

  private async loadUncached(appId: AppId, pinnedHash: AppContentHash): Promise<AppBundleLoad> {
    const cached = await this.readCachedDescriptor(pinnedHash);
    if (cached && (await this.hasAllBlobs(cached))) return { status: 'ok', bundle: cached };
    return this.fetchAndStore(appId, pinnedHash);
  }

  private async fetchAndStore(appId: AppId, pinnedHash: AppContentHash): Promise<AppBundleLoad> {
    let response: unknown;
    try {
      response = await this.server.fetchBundle(appId);
    } catch (error) {
      return { status: 'refused', refusal: refusalForServerError(error) };
    }

    const envelope = BundleResponseEnvelopeSchema.safeParse(response);
    if (!envelope.success) return refused({ reason: 'unverifiable', detail: 'malformed' });

    const verified = await verifyDescriptor(envelope.data.bundle, pinnedHash);
    if (verified.status === 'refused') return verified;
    const { bundle } = verified;

    const urls = downloadUrlsFor(bundle.descriptor, envelope.data.downloads);
    if (!urls) return refused({ reason: 'unverifiable', detail: 'malformed' });

    const missing: AppBundleFile[] = [];
    for (const file of bundle.descriptor.files) {
      if (!(await this.hasBlob(file))) missing.push(file);
    }
    const failure = await runPooled(missing, DOWNLOAD_CONCURRENCY, file => this.download(file, urls.get(file.path)));
    if (failure) return refused(failure);

    await this.writeAtomically(this.descriptorPath(bundle.hash), JSON.stringify(envelope.data.bundle));
    return { status: 'ok', bundle };
  }

  private async download(file: AppBundleFile, url: string | undefined): Promise<InstalledAppLaunchRefusal | null> {
    if (url === undefined) return { reason: 'unverifiable', detail: 'malformed' };
    let bytes: Uint8Array;
    try {
      bytes = await this.server.downloadFile(url, { size: file.size });
    } catch (error) {
      if (error instanceof BundleFileRejectedError) return { reason: 'unverifiable', detail: error.detail };
      return refusalForServerError(error);
    }
    if (bytes.byteLength !== file.size || contentHash(bytes) !== file.hash) {
      return { reason: 'unverifiable', detail: 'file_mismatch' };
    }
    await this.writeAtomically(this.blobPath(file.hash), bytes);
    return null;
  }

  private async readCachedDescriptor(hash: AppContentHash): Promise<VerifiedAppBundle | null> {
    let text: string;
    try {
      text = await readFile(this.descriptorPath(hash), 'utf8');
    } catch {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      raw = undefined;
    }
    const verified = await verifyDescriptor(raw, hash);
    if (verified.status === 'ok') return verified.bundle;
    // A cached descriptor that no longer verifies (edited on disk, or written by a build that
    // understood more) is dropped and fetched again rather than trusted.
    await rm(this.descriptorPath(hash), { force: true });
    return null;
  }

  private async hasAllBlobs(bundle: VerifiedAppBundle): Promise<boolean> {
    for (const file of bundle.descriptor.files) {
      if (!(await this.hasBlob(file))) return false;
    }
    return true;
  }

  private async hasBlob(file: AppBundleFile): Promise<boolean> {
    const bytes = await this.readBlob(file.hash);
    return bytes !== null && bytes.byteLength === file.size && contentHash(bytes) === file.hash;
  }

  private async readBlob(hash: AppContentHash): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.blobPath(hash)));
    } catch {
      return null;
    }
  }

  private async writeAtomically(path: string, contents: string | Uint8Array): Promise<void> {
    await mkdir(join(path, '..'), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  }

  private get descriptorsDir(): string {
    return join(this.root, 'descriptors');
  }

  private get blobsDir(): string {
    return join(this.root, 'blobs');
  }

  private descriptorPath(hash: AppContentHash): string {
    return join(this.descriptorsDir, `${fileNameOf(hash)}.json`);
  }

  private blobPath(hash: AppContentHash): string {
    return join(this.blobsDir, fileNameOf(hash));
  }
}

async function verifyDescriptor(
  received: unknown,
  pinnedHash: AppContentHash
): Promise<{ status: 'ok'; bundle: VerifiedAppBundle } | { status: 'refused'; refusal: InstalledAppLaunchRefusal }> {
  const read = await readAppBundle(received);
  switch (read.status) {
    case 'ok':
      break;
    case 'unsupported':
      return refused({ reason: 'unsupported', detail: 'bundle' });
    case 'malformed':
    case 'hash_mismatch':
      return refused({ reason: 'unverifiable', detail: read.status });
  }
  // Intact but not the bundle this install pinned: serving it would run something the user did
  // not install.
  if (read.bundle.hash !== pinnedHash) return refused({ reason: 'unverifiable', detail: 'pin_mismatch' });
  const descriptor = read.bundle;
  return {
    status: 'ok',
    bundle: { hash: descriptor.hash, descriptor, files: new Map(descriptor.files.map(file => [file.path, file])) },
  };
}

/** Each bundle file's download URL, or null unless the downloads list every file exactly once. */
function downloadUrlsFor(
  descriptor: AppBundleDescriptor,
  downloads: readonly { path: AppBundlePath; url: string }[]
): Map<string, string> | null {
  const urls = new Map(downloads.map(download => [download.path, download.url]));
  if (urls.size !== downloads.length || urls.size !== descriptor.files.length) return null;
  return descriptor.files.every(file => urls.has(file.path)) ? urls : null;
}

export function refusalForServerError(error: unknown): InstalledAppLaunchRefusal {
  const failure = serverFailureOf(error);
  switch (failure.kind) {
    case 'signed_out':
      return { reason: 'signed_out' };
    case 'network':
      return { reason: 'unavailable', detail: failure.message };
    case 'http':
      return failure.status === 404
        ? { reason: 'not_installed' }
        : { reason: 'unavailable', detail: `Server answered ${failure.status}` };
  }
}

function refused(refusal: InstalledAppLaunchRefusal): { status: 'refused'; refusal: InstalledAppLaunchRefusal } {
  return { status: 'refused', refusal };
}

/** Run `task` over `items` with at most `limit` in flight; stops starting new ones after a failure. */
async function runPooled<T, F>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<F | null>
): Promise<F | null> {
  let next = 0;
  let failure: F | null = null;
  const worker = async () => {
    while (failure === null && next < items.length) {
      const result = await task(items[next++]);
      if (result !== null && failure === null) failure = result;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return failure;
}

export function contentHash(bytes: Uint8Array): AppContentHash {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

// `sha256:<hex>` is not a portable file name (the colon), so files are named `sha256-<hex>`.
function fileNameOf(hash: AppContentHash): string {
  return hash.replace(':', '-');
}

function hashFromFileName(name: string): AppContentHash | null {
  const match = /^sha256-([0-9a-f]{64})$/.exec(name);
  return match ? `sha256:${match[1]}` : null;
}

async function listDirectory(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}
