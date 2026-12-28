import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isStudioLocalFileId } from '@bike4mind/common';
import type { ClipVariants } from '@shared/clipVariants';
import type { DirectStepModes } from '@shared/directSteps';
import { MediaApiClient } from '../../media/MediaApiClient';
import type { ProductionMediaStore } from '../ProductionMediaStore';
import type { LocalGenerationResult, LocalGenerator, LocalStepKey } from './LocalGenerator';
import { localGenerators, pickLocalGenerator } from './registry';
import type { SceneAuthoring } from './sceneAuthoring';
import { hasSceneMark, type SceneOrigin } from './sceneMark';

/**
 * What the production tools need to run a step locally (productionTools.ts `ProductionToolContext.local`).
 * Present only when the production has a step set to local; tests pass a fake.
 */
export interface LocalProductionContext {
  modes: DirectStepModes;
  /** The Kokoro voice chosen for this production's local voiceover; absent uses the generator's default. */
  voice?: string;
  /** Set when clips are made here and a project folder is linked: the director may write the shots' scenes. */
  scenes?: SceneAuthoring;
  /** Why `scenes` is absent, for the result of a shot drawn from a template. */
  scenesOff?: string;
  pick(step: LocalStepKey): Promise<LocalGenerator | null>;
  makeWorkDir(): Promise<string>;
  removeWorkDir(dir: string): Promise<void>;
  /** Uploads a generated file to the user's Files and returns its id. */
  upload(result: LocalGenerationResult): Promise<string>;
  /**
   * Copies a generated file into the production's local media folder and returns its local file id. A stand-in is a
   * clip rendered from the shot's words because its chosen image was not downloadable; a later run replaces it.
   */
  keep(result: LocalGenerationResult, options?: { standIn?: boolean }): Promise<string>;
  /** Records which kept file shows a kept clip in each aspect ratio. */
  keepVariants(fileId: string, variants: ClipVariants): Promise<void>;
  /** The path of a kept local file of this production, or null when it is not on this computer. */
  locate(fileId: string): Promise<string | null>;
  /** True for a clip kept as a stand-in. */
  isStandIn(fileId: string): Promise<boolean>;
  /**
   * A shot's chosen take as a clip input: a kept local take is read in place, a Library take is downloaded into
   * `workDir` after waiting out a pending scan. No `path` means the clip renders the shot's scene instead: for a scene
   * key frame of this shot, or a Library image still not downloadable (said in `note`).
   */
  keyFrame(
    fileId: string,
    workDir: string,
    origin: SceneOrigin,
    signal?: AbortSignal
  ): Promise<{ path?: string; note?: string }>;
}

// A file just uploaded is scanned before it can be downloaded; a Library image is usually clean within seconds.
const SCAN_WAIT_MS = 60_000;
const SCAN_POLL_MS = 1_000;

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    if (signal?.aborted) finish();
    else signal?.addEventListener('abort', finish, { once: true });
  });

// Uploads read the whole file into memory; a local clip of a few seconds is far below this.
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
};

export function localProductionContext(
  api: ConstructorParameters<typeof MediaApiClient>[0],
  modes: DirectStepModes,
  generators: readonly LocalGenerator[] = localGenerators,
  voice?: string,
  kept?: { store: Pick<ProductionMediaStore, 'keep' | 'writeVariants' | 'locate' | 'isStandIn'>; productionId: string },
  authoring: { scenes?: SceneAuthoring; scenesOff?: string } = {}
): LocalProductionContext {
  const media = new MediaApiClient(api);
  const locate = async (fileId: string): Promise<string | null> =>
    kept ? ((await kept.store.locate(kept.productionId, fileId))?.path ?? null) : null;
  return {
    async keep(result, options) {
      if (!kept) throw new Error('local media cannot be kept on this computer.');
      return kept.store.keep(kept.productionId, result.path, result.mimeType, options);
    },
    async keepVariants(fileId, variants) {
      await kept?.store.writeVariants(kept.productionId, fileId, variants);
    },
    locate,
    async isStandIn(fileId) {
      return kept ? kept.store.isStandIn(kept.productionId, fileId) : false;
    },
    modes,
    ...(voice ? { voice } : {}),
    ...authoring,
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
    async keyFrame(fileId, workDir, origin, signal) {
      if (isStudioLocalFileId(fileId)) {
        const path = await locate(fileId);
        if (!path) throw new Error('the key frame is only on the computer that made it.');
        // Rendered from this shot's words (sceneMark.ts), so the clip renders the same scene again.
        return hasSceneMark(await readFile(path), origin) ? {} : { path };
      }
      let file = await media.getFile(fileId);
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
        return {
          note:
            "its chosen image is not downloadable yet, so its clip is rendered from the shot's words; call " +
            'production_generate_shot again later to animate the image.',
        };
      }
      const { bytes } = await media.fetchGenerated(file.download_url, 'Downloading the key frame');
      const path = join(workDir, `input-${fileId.replace(/[^A-Za-z0-9]/g, '')}${EXTENSIONS[file.mime_type] ?? ''}`);
      await writeFile(path, bytes);
      return { path };
    },
  };
}
