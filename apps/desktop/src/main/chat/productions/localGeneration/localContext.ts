import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isStudioLocalFileId } from '@bike4mind/common';
import type { DirectStepModes } from '@shared/directSteps';
import { MediaApiClient } from '../../media/MediaApiClient';
import type { ProductionMediaStore } from '../ProductionMediaStore';
import type { LocalGenerationResult, LocalGenerator, LocalStepKey } from './LocalGenerator';
import { localGenerators, pickLocalGenerator } from './registry';
import { hasSceneMark } from './sceneMark';
import { SCENE_KEYFRAME_PREFIX, isSceneKeyFrame } from './sceneStyle';

/**
 * What the production tools need to run a step locally (productionTools.ts `ProductionToolContext.local`).
 * Present only when the production has a step set to local; tests pass a fake.
 */
export interface LocalProductionContext {
  modes: DirectStepModes;
  /** The Kokoro voice chosen for this production's local voiceover; absent uses the generator's default. */
  voice?: string;
  pick(step: LocalStepKey): Promise<LocalGenerator | null>;
  makeWorkDir(): Promise<string>;
  removeWorkDir(dir: string): Promise<void>;
  /** Uploads a generated file to the user's Files and returns its id. */
  upload(result: LocalGenerationResult): Promise<string>;
  /** Copies a generated file into the production's local media folder and returns its local file id. */
  keep(result: LocalGenerationResult): Promise<string>;
  /** The path of a kept local file of this production, or null when it is not on this computer. */
  locate(fileId: string): Promise<string | null>;
  /**
   * A shot's chosen take as a clip input: a kept local take is read in place, a Library take is downloaded into
   * `workDir` after waiting out a pending scan. No `path` means the clip renders the shot's scene instead: for a scene
   * key frame, or a Library image still not downloadable (said in `note`).
   */
  keyFrame(fileId: string, workDir: string, signal?: AbortSignal): Promise<{ path?: string; note?: string }>;
}

// A file just uploaded is scanned before it can be downloaded; a take made a moment ago is usually clean within seconds.
const SCAN_WAIT_MS = 60_000;
const SCAN_POLL_MS = 1_000;

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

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
  generators: readonly LocalGenerator[] = localGenerators,
  voice?: string,
  kept?: { store: Pick<ProductionMediaStore, 'keep' | 'locate'>; productionId: string }
): LocalProductionContext {
  const media = new MediaApiClient(api);
  return {
    async keep(result) {
      if (!kept) throw new Error('local media cannot be kept on this computer.');
      return kept.store.keep(kept.productionId, result.path, result.mimeType);
    },
    async locate(fileId) {
      return kept ? ((await kept.store.locate(kept.productionId, fileId))?.path ?? null) : null;
    },
    modes,
    ...(voice ? { voice } : {}),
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
    async keyFrame(fileId, workDir, signal) {
      if (isStudioLocalFileId(fileId)) {
        const path = kept ? ((await kept.store.locate(kept.productionId, fileId))?.path ?? null) : null;
        if (!path) throw new Error('the key frame is only on the computer that made it.');
        // Kept under a local id, so only its bytes still say it was rendered from the scene (sceneMark.ts).
        return hasSceneMark(await readFile(path)) ? {} : { path };
      }
      let file = await media.getFile(fileId);
      // Rendered from the shot's words, so the clip renders the same scene again; its upload may still be scanning.
      if (isSceneKeyFrame(file.file_name)) return {};
      const deadline = Date.now() + SCAN_WAIT_MS;
      while (
        !file.download_url &&
        (file.moderation_status === 'pending' || file.moderation_status === 'scanning') &&
        Date.now() < deadline
      ) {
        await wait(SCAN_POLL_MS, signal);
        signal?.throwIfAborted();
        file = await media.getFile(fileId);
      }
      if (file.moderation_status === 'blocked') throw new Error('the key frame was blocked and cannot be animated.');
      if (!file.download_url) {
        return { note: "its key frame is not downloadable yet, so the clip was rendered from the shot's words." };
      }
      const { bytes } = await media.fetchGenerated(file.download_url, 'Downloading the key frame');
      // A scene key frame uploaded under another name; the clip step knows it by this prefix (hyperframesClipGenerator.ts).
      const marker = hasSceneMark(bytes) ? SCENE_KEYFRAME_PREFIX : '';
      const path = join(
        workDir,
        `${marker}input-${fileId.replace(/[^A-Za-z0-9]/g, '')}${EXTENSIONS[file.mime_type] ?? ''}`
      );
      await writeFile(path, bytes);
      return { path };
    },
  };
}
