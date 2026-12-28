import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AudioAsset, AudioManifest } from './manifest';
import { bundledAudioManifest } from './manifest';

export type AudioLibrary = {
  manifest: AudioManifest;
  /** True when the manifest lists assets of `kind` and every one of them is already on disk. */
  isPresent(kind: 'music' | 'sfx'): Promise<boolean>;
  /** Local path of the asset, checksum-verified; one with a `url` is downloaded first when it is missing. */
  ensureAsset(asset: AudioAsset, signal?: AbortSignal): Promise<string>;
};

export type AudioLibraryOptions = {
  manifest?: AudioManifest;
  resolveDir?: () => Promise<string>;
  /** Where the effects that ship with the app are. */
  bundledDir?: () => string;
  fetchImpl?: typeof fetch;
  downloadTimeoutMs?: number;
};

// A music bed is up to 15 MB and its host can be slow.
const DOWNLOAD_TIMEOUT_MS = 180_000;
const SIZE_SLACK_BYTES = 1024 * 1024;

// Assets carry no byte size, so bound by the longest plausible PCM encoding of their duration.
const maxBytesFor = (asset: AudioAsset) => Math.ceil(asset.durationSeconds * 48_000 * 2 * 4) + SIZE_SLACK_BYTES;

async function readCapped(response: Response, asset: AudioAsset, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () =>
    new Error(`Could not download ${asset.id}: the file is larger than expected, so it was not saved`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw tooLarge();
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function defaultDir(): Promise<string> {
  const { app } = await import('electron');
  return join(app.getPath('userData'), 'audio-library');
}

/** electron.vite.config.ts copies vendor/local-sfx beside the main bundle; tests run from source. */
function defaultBundledDir(): string {
  const built = join(__dirname, 'local-sfx');
  return existsSync(built) ? built : join(__dirname, '../../../../../../vendor/local-sfx');
}

export function createAudioLibrary(options: AudioLibraryOptions = {}): AudioLibrary {
  const manifest = options.manifest ?? bundledAudioManifest;
  const resolveDir = options.resolveDir ?? defaultDir;
  const bundledDir = options.bundledDir ?? defaultBundledDir;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const verified = new Set<string>();

  const ensureBundled = async (asset: AudioAsset): Promise<string> => {
    const path = join(bundledDir(), asset.file);
    const key = `${path}\0${asset.sha256}`;
    if (verified.has(key)) return path;
    const bytes = await readFile(path).catch(() => {
      throw new Error(`The sound effect ${asset.id} is missing from this copy of the app`);
    });
    if (sha256Hex(bytes) !== asset.sha256) throw new Error(`The sound effect ${asset.id} does not match its checksum`);
    verified.add(key);
    return path;
  };

  return {
    manifest,
    async isPresent(kind) {
      const assets = manifest.assets.filter(asset => asset.kind === kind);
      if (assets.length === 0) return false;
      const dir = await resolveDir();
      const paths = assets.map(asset => join(asset.url ? dir : bundledDir(), asset.file));
      return (await Promise.all(paths.map(exists))).every(Boolean);
    },
    async ensureAsset(asset, signal) {
      const { url } = asset;
      if (!url) return ensureBundled(asset);
      const dir = await resolveDir();
      const target = join(dir, asset.file);
      const verifiedKey = `${target}\0${asset.sha256}`;
      if (await exists(target)) {
        if (verified.has(verifiedKey)) return target;
        if (sha256Hex(await readFile(target)) === asset.sha256) {
          verified.add(verifiedKey);
          return target;
        }
      }
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const partial = `${target}.${process.pid}.${randomUUID()}.part`;
      try {
        let bytes: Uint8Array;
        try {
          const response = await fetchImpl(url, { signal: combined });
          if (!response.ok) throw new Error(`Could not download ${asset.id}: HTTP ${response.status}`);
          bytes = await readCapped(response, asset, maxBytesFor(asset));
        } catch (error) {
          if (timeout.aborted && !signal?.aborted)
            throw new Error(`Could not download ${asset.id}: the download timed out. Check your connection and retry.`);
          throw error;
        }
        if (sha256Hex(bytes) !== asset.sha256) throw new Error(`Downloaded ${asset.id} does not match its checksum`);
        await mkdir(dir, { recursive: true });
        await writeFile(partial, bytes);
        await rename(partial, target);
        verified.add(verifiedKey);
      } catch (error) {
        await rm(partial, { force: true });
        throw error;
      }
      return target;
    },
  };
}

export const audioLibrary = createAudioLibrary();
