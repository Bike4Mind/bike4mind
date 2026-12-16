import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AudioAsset, AudioManifest } from './manifest';
import { bundledAudioManifest } from './manifest';

export type AudioLibrary = {
  manifest: AudioManifest;
  /** True when the manifest lists assets of `kind` and every one of them is already on disk. */
  isPresent(kind: 'music' | 'sfx'): Promise<boolean>;
  /** Local path of the asset, downloading and checksum-verifying it first when it is missing. */
  ensureAsset(asset: AudioAsset, signal?: AbortSignal): Promise<string>;
};

export type AudioLibraryOptions = {
  manifest?: AudioManifest;
  resolveDir?: () => Promise<string>;
  fetchImpl?: typeof fetch;
};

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

export function createAudioLibrary(options: AudioLibraryOptions = {}): AudioLibrary {
  const manifest = options.manifest ?? bundledAudioManifest;
  const resolveDir = options.resolveDir ?? defaultDir;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    manifest,
    async isPresent(kind) {
      const assets = manifest.assets.filter(asset => asset.kind === kind);
      if (assets.length === 0) return false;
      const dir = await resolveDir();
      return (await Promise.all(assets.map(asset => exists(join(dir, asset.file))))).every(Boolean);
    },
    async ensureAsset(asset, signal) {
      const dir = await resolveDir();
      const target = join(dir, asset.file);
      if (await exists(target)) {
        if (sha256Hex(await readFile(target)) === asset.sha256) return target;
      }
      signal?.throwIfAborted();
      const response = await fetchImpl(asset.url, { signal });
      if (!response.ok) throw new Error(`Could not download ${asset.id}: HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (sha256Hex(bytes) !== asset.sha256) throw new Error(`Downloaded ${asset.id} does not match its checksum`);
      await mkdir(dir, { recursive: true });
      const partial = `${target}.part`;
      await writeFile(partial, bytes);
      await rename(partial, target);
      return target;
    },
  };
}

export const audioLibrary = createAudioLibrary();
