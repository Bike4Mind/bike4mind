import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DirectStepModes } from '@shared/directSteps';
import { MediaApiClient } from '../../media/MediaApiClient';
import type { LocalGenerationResult, LocalGenerator, LocalStepKey } from './LocalGenerator';
import { localGenerators, pickLocalGenerator } from './registry';

/**
 * What the production tools need to run a step locally (productionTools.ts `ProductionToolContext.local`).
 * Present only when the production has a step set to local; tests pass a fake.
 */
export interface LocalProductionContext {
  modes: DirectStepModes;
  pick(step: LocalStepKey): Promise<LocalGenerator | null>;
  makeWorkDir(): Promise<string>;
  removeWorkDir(dir: string): Promise<void>;
  /** Uploads a generated file to the user's Files and returns its id. */
  upload(result: LocalGenerationResult): Promise<string>;
  /** Downloads one of the user's Files into `workDir` and returns its path. */
  download(fileId: string, workDir: string): Promise<string>;
}

// Uploads read the whole file into memory; a local clip of a few seconds is far below this.
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
};

export function localProductionContext(
  api: ConstructorParameters<typeof MediaApiClient>[0],
  modes: DirectStepModes,
  generators: readonly LocalGenerator[] = localGenerators
): LocalProductionContext {
  const media = new MediaApiClient(api);
  return {
    modes,
    pick: step => pickLocalGenerator(step, generators),
    makeWorkDir: () => mkdtemp(join(tmpdir(), 'b4m-direct-')),
    removeWorkDir: dir => rm(dir, { recursive: true, force: true }),
    async upload(result) {
      const info = await lstat(result.path);
      if (!info.isFile() || info.size < 1 || info.size > MAX_UPLOAD_BYTES) {
        throw new Error('the local generator produced no usable file.');
      }
      const uploaded = await media.uploadFile(basename(result.path), result.mimeType, await readFile(result.path));
      return uploaded.id;
    },
    async download(fileId, workDir) {
      const file = await media.getFile(fileId);
      if (!file.download_url) throw new Error('the key frame is not downloadable yet; try again shortly.');
      const { bytes } = await media.fetchGenerated(file.download_url, 'Downloading the key frame');
      const path = join(workDir, `input-${fileId.replace(/[^A-Za-z0-9]/g, '')}${EXTENSIONS[file.mime_type] ?? ''}`);
      await writeFile(path, bytes);
      return path;
    },
  };
}
