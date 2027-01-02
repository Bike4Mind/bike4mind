import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { AppBundlePathSchema } from '@bike4mind/common';
import { TOWN_CONTRACT, type TownOffer } from '@shared/town';

/** Where a server publishes the page, relative to its origin. */
export const TOWN_BUNDLE_PATH = '/assets/tavern/desktop/';
const MANIFEST_NAME = 'manifest.json';

export const TOWN_MAX_FILES = 5000;
export const TOWN_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const TOWN_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 15_000;
const FILE_TIMEOUT_MS = 120_000;
const DOWNLOAD_CONCURRENCY = 6;

/** Development only: an absolute folder holding a built page to serve instead of the server's. */
export const TOWN_DEV_BUNDLE_ENV = 'B4M_DESKTOP_TOWN_BUNDLE';

export function townDevDirectory(isPackaged: boolean, env: NodeJS.ProcessEnv = process.env): string | null {
  const directory = isPackaged ? undefined : env[TOWN_DEV_BUNDLE_ENV]?.trim();
  return directory && isAbsolute(directory) ? directory : null;
}

const townFileSchema = z.object({
  path: AppBundlePathSchema,
  size: z.int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type TownFile = z.infer<typeof townFileSchema>;

export const townManifestSchema = z
  .object({
    contract: z.literal(TOWN_CONTRACT),
    version: z.string().min(1).max(200),
    entry: AppBundlePathSchema.refine(path => /\.html?$/i.test(path), 'The entry must be an HTML document'),
    files: z.array(townFileSchema).min(1).max(TOWN_MAX_FILES),
  })
  .refine(manifest => new Set(manifest.files.map(file => file.path)).size === manifest.files.length, 'Repeated path')
  .refine(manifest => manifest.files.some(file => file.path === manifest.entry), 'The entry is not listed')
  .refine(
    manifest => manifest.files.reduce((total, file) => total + file.size, 0) <= TOWN_MAX_TOTAL_BYTES,
    'The bundle is too large'
  );
export type TownManifest = z.infer<typeof townManifestSchema>;

export interface TownBundle {
  /** Hash of the contract, entry and files, whatever the version is called: the same id is the same page. */
  readonly id: string;
  readonly manifest: TownManifest;
  readonly files: ReadonlyMap<string, TownFile>;
  /** Set for a development bundle, whose files are read from this folder rather than the cache. */
  readonly directory?: string;
}

export type TownManifestRead =
  | { status: 'ok'; bundle: TownBundle }
  /** Built for a page contract this app does not speak. */
  | { status: 'needs-update' }
  /** The server answered, and publishes no usable bundle. */
  | { status: 'absent' }
  | { status: 'unreachable' };

export type TownFileRead =
  | { status: 'ok'; bytes: Uint8Array<ArrayBuffer> }
  | { status: 'not_found' }
  /** The bytes no longer match the manifest; they are never served. */
  | { status: 'corrupt' };

/** `update` is set when the server publishes another bundle than the cached one returned. */
export type TownLoad =
  | (Extract<TownManifestRead, { status: 'ok' }> & { update?: TownOffer })
  | Exclude<TownManifestRead, { status: 'ok' }>
  /** No usable bundle on disk, and the published one was not agreed to. */
  | { status: 'ask'; offer: TownOffer };

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The page's files, per server: `<root>/<origin hash>/blobs/<sha256>` holds each file and
 * `current.json` the manifest it belongs to. The manifest is written last, after every file it
 * lists is on disk and verified, so its presence marks a complete bundle and a failed update
 * leaves the last good one in place. Every read hashes the bytes again before they are served.
 *
 * Only the manifest is fetched unasked. Its files are downloaded by a `load` given the id of that
 * exact page as `agreedId`, and by nothing else.
 */
export class TownBundleStore {
  private readonly loads = new Map<string, { signal?: AbortSignal; agreedId?: string; result: Promise<TownLoad> }>();

  constructor(
    private readonly root: string,
    private readonly fetch: Fetch,
    /** A local folder served instead of the server's bundle. Development builds only. */
    private readonly devDirectory: string | null = null
  ) {}

  /** What the server publishes now, else the cached bundle. Downloads the manifest and nothing else. */
  async peek(serverUrl: string, signal?: AbortSignal): Promise<TownManifestRead> {
    if (this.devDirectory) return this.readDevManifest(this.devDirectory);
    const origin = httpsOrigin(serverUrl);
    if (!origin) return { status: 'absent' };
    const published = await this.fetchManifest(origin, signal);
    if (published.status === 'ok' || signal?.aborted) return published;
    const cached = await this.readCached(origin);
    return cached ?? published;
  }

  /**
   * A bundle ready to serve, or the offer to ask about. Without `agreedId`, or when the server now
   * publishes another page than that, nothing but the manifest is downloaded.
   */
  load(serverUrl: string, signal?: AbortSignal, agreedId?: string): Promise<TownLoad> {
    if (this.devDirectory) return this.readDevManifest(this.devDirectory);
    const origin = httpsOrigin(serverUrl);
    if (!origin) return Promise.resolve({ status: 'absent' });
    const inFlight = this.loads.get(origin);
    if (inFlight && inFlight.signal === signal && inFlight.agreedId === agreedId) return inFlight.result;
    const result = this.loadAfter(inFlight?.result, origin, signal, agreedId).finally(() => {
      if (this.loads.get(origin)?.result === result) this.loads.delete(origin);
    });
    this.loads.set(origin, { signal, agreedId, result });
    return result;
  }

  async readFile(serverUrl: string, bundle: TownBundle, path: string): Promise<TownFileRead> {
    const file = bundle.files.get(path);
    if (!file) return { status: 'not_found' };
    const origin = httpsOrigin(serverUrl);
    const source = bundle.directory
      ? join(bundle.directory, ...path.split('/'))
      : origin && this.blobPath(origin, file.sha256);
    if (!source) return { status: 'not_found' };
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const info = await stat(source);
      if (!info.isFile() || info.size !== file.size) return { status: 'corrupt' };
      bytes = new Uint8Array(await readFile(source));
    } catch {
      return { status: 'not_found' };
    }
    return matches(file, bytes) ? { status: 'ok', bytes } : { status: 'corrupt' };
  }

  /** A new sign-in, or a different answer, waits for the previous write on this origin to settle. */
  private async loadAfter(
    previous: Promise<TownLoad> | undefined,
    origin: string,
    signal?: AbortSignal,
    agreedId?: string
  ): Promise<TownLoad> {
    if (previous) await previous;
    if (signal?.aborted) return { status: 'unreachable' };
    try {
      return await this.loadUncached(origin, signal, agreedId);
    } catch {
      console.warn('Town: could not save the bundle to the local cache.');
      return (await this.readCached(origin, true)) ?? { status: 'unreachable' };
    }
  }

  private async loadUncached(origin: string, signal?: AbortSignal, agreedId?: string): Promise<TownLoad> {
    const published = await this.fetchManifest(origin, signal);
    if (signal?.aborted) return { status: 'unreachable' };
    if (published.status !== 'ok') return (await this.readCached(origin, true)) ?? published;

    const { id, manifest } = published.bundle;
    const usable = await this.readCached(origin, true);
    if (signal?.aborted) return { status: 'unreachable' };
    if (usable?.bundle.id === id) return usable;

    const missing: TownFile[] = [];
    for (const file of manifest.files) {
      if (signal?.aborted) return { status: 'unreachable' };
      if (!(await this.hasBlob(origin, file, true))) missing.push(file);
    }
    if (agreedId !== id) {
      const bytes = missing.reduce((total, file) => total + file.size, 0);
      const offer = { id, server: new URL(origin).host, bytes };
      return usable ? { ...usable, update: offer } : { status: 'ask', offer };
    }

    const downloaded = await this.downloadAll(origin, missing, signal);
    if (signal?.aborted) return { status: 'unreachable' };
    if (!downloaded) return usable ?? { status: 'unreachable' };
    const cached = await this.readCached(origin);
    if (signal?.aborted) return { status: 'unreachable' };
    await writeAtomically(this.manifestPath(origin), JSON.stringify(manifest));
    // The replaced version's files stay one more round: a page opened on it may still ask for some.
    await this.prune(origin, [manifest, ...(cached ? [cached.bundle.manifest] : [])]);
    return published;
  }

  private async fetchManifest(origin: string, signal?: AbortSignal): Promise<TownManifestRead> {
    const bytes = await this.download(`${origin}${TOWN_BUNDLE_PATH}${MANIFEST_NAME}`, {
      limit: TOWN_MAX_MANIFEST_BYTES,
      timeoutMs: MANIFEST_TIMEOUT_MS,
      signal,
    });
    return bytes === 'unreachable' || bytes === 'refused'
      ? { status: bytes === 'refused' ? 'absent' : 'unreachable' }
      : readManifest(new TextDecoder().decode(bytes));
  }

  private async readDevManifest(directory: string): Promise<TownManifestRead> {
    try {
      const read = readManifest(await readFile(join(directory, MANIFEST_NAME), 'utf8'));
      return read.status === 'ok' ? { status: 'ok', bundle: { ...read.bundle, directory } } : read;
    } catch {
      return { status: 'absent' };
    }
  }

  /** Availability checks use metadata; a bundle chosen for serving also verifies every blob. */
  private async readCached(
    origin: string,
    verify = false
  ): Promise<Extract<TownManifestRead, { status: 'ok' }> | null> {
    let read: TownManifestRead;
    try {
      read = readManifest(await readFile(this.manifestPath(origin), 'utf8'));
    } catch {
      return null;
    }
    if (read.status !== 'ok') return null;
    for (const file of read.bundle.manifest.files) if (!(await this.hasBlob(origin, file, verify))) return null;
    return read;
  }

  private async downloadAll(origin: string, files: readonly TownFile[], signal?: AbortSignal): Promise<boolean> {
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && !signal?.aborted && next < files.length) {
        const file = files[next++];
        const url = new URL(TOWN_BUNDLE_PATH + file.path.split('/').map(encodeURIComponent).join('/'), origin);
        const bytes = await this.download(url.href, { limit: file.size, timeoutMs: FILE_TIMEOUT_MS, signal });
        if (signal?.aborted || typeof bytes === 'string' || !matches(file, bytes)) {
          failed = true;
          return;
        }
        try {
          await writeAtomically(this.blobPath(origin, file.sha256), bytes);
        } catch {
          console.warn('Town: could not write a bundle file to the local cache.');
          failed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, files.length) }, worker));
    return !failed;
  }

  /** `refused` is an answer that is not the file: an error status, or more bytes than allowed. */
  private async download(
    url: string,
    { limit, timeoutMs, signal }: { limit: number; timeoutMs: number; signal?: AbortSignal }
  ): Promise<Uint8Array<ArrayBuffer> | 'refused' | 'unreachable'> {
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await this.fetch(url, {
        // The files are public and same-origin: no cookie goes out, and any redirect is an error.
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status >= 500 ? 'unreachable' : 'refused';
      }
      return (await readAtMost(response, limit)) ?? 'refused';
    } catch {
      return 'unreachable';
    }
  }

  private async prune(origin: string, keep: readonly TownManifest[]): Promise<void> {
    const listed = new Set(keep.flatMap(manifest => manifest.files.map(file => file.sha256)));
    const directory = dirname(this.blobPath(origin, ''.padEnd(64, '0')));
    try {
      for (const name of await readdir(directory)) {
        if (!listed.has(name)) await rm(join(directory, name), { force: true });
      }
    } catch {
      // Left for the next update; stale files cost disk space and are never served.
    }
  }

  private async hasBlob(origin: string, file: TownFile, verify = false): Promise<boolean> {
    const path = this.blobPath(origin, file.sha256);
    try {
      const info = await stat(path);
      return info.isFile() && info.size === file.size && (!verify || matches(file, await readFile(path)));
    } catch {
      return false;
    }
  }

  private originDirectory(origin: string): string {
    return join(this.root, sha256(new TextEncoder().encode(origin)).slice(0, 32));
  }

  private manifestPath(origin: string): string {
    return join(this.originDirectory(origin), 'current.json');
  }

  private blobPath(origin: string, hash: string): string {
    return join(this.originDirectory(origin), 'blobs', hash);
  }
}

function readManifest(text: string): TownManifestRead {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: 'absent' };
  }
  const contract = z.object({ contract: z.number() }).safeParse(raw);
  if (contract.success && contract.data.contract !== TOWN_CONTRACT) return { status: 'needs-update' };
  const parsed = townManifestSchema.safeParse(raw);
  if (!parsed.success) return { status: 'absent' };
  const manifest = parsed.data;
  const files = manifest.files
    .map(({ path, size, sha256 }) => [path, size, sha256])
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const id = sha256(new TextEncoder().encode(JSON.stringify([manifest.contract, manifest.entry, files])));
  return { status: 'ok', bundle: { id, manifest, files: new Map(manifest.files.map(file => [file.path, file])) } };
}

function httpsOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function matches(file: TownFile, bytes: Uint8Array): boolean {
  return bytes.byteLength === file.size && sha256(bytes) === file.sha256;
}

/** The body, or null as soon as it exceeds `limit` bytes, whatever Content-Length claimed. */
export async function readAtMost(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function writeAtomically(path: string, contents: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => console.warn('Town: could not remove a temporary cache file.'));
    throw error;
  }
}
