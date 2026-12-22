import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DirectStepModes } from '@shared/directSteps';
import { MediaApiClient } from '../../media/MediaApiClient';
import type { LocalGenerationResult, LocalGenerator, LocalStepKey } from './LocalGenerator';
import { localGenerators, pickLocalGenerator } from './registry';
import { hasSceneMark, type SceneOrigin } from './sceneMark';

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
  upload(result: LocalGenerationResult, origin: SceneOrigin, options?: { standIn?: boolean }): Promise<string>;
  /** True for a clip uploaded as a stand-in, which a later run replaces once the shot's chosen image downloads. */
  isStandIn(fileId: string): Promise<boolean>;
  /**
   * A shot's chosen take as a clip input, downloaded into `workDir` after waiting out a pending scan. No `path` means
   * the clip renders the shot's scene instead: for a scene key frame, or an outside image still not downloadable
   * (said in `note`).
   */
  keyFrame(
    fileId: string,
    workDir: string,
    origin: SceneOrigin,
    signal?: AbortSignal
  ): Promise<{ path?: string; note?: string }>;
}

/** Upload name prefix of a clip rendered from the shot's words because its chosen image was not downloadable. */
export const STAND_IN_CLIP_PREFIX = 'standin-clip-';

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
  voice?: string
): LocalProductionContext {
  const media = new MediaApiClient(api);
  const uploadedScenes = new Map<string, SceneOrigin>();
  return {
    modes,
    ...(voice ? { voice } : {}),
    pick: step => pickLocalGenerator(step, generators),
    makeWorkDir: () => mkdtemp(join(tmpdir(), 'b4m-direct-')),
    removeWorkDir: dir => rm(dir, { recursive: true, force: true }),
    async upload(result, origin, options) {
      const info = await lstat(result.path);
      if (!info.isFile() || info.size < 1 || info.size > MAX_UPLOAD_BYTES) {
        throw new Error('the local generator produced no usable file.');
      }
      const bytes = await readFile(result.path);
      const name = `${options?.standIn ? STAND_IN_CLIP_PREFIX : ''}${basename(result.path)}`;
      const uploaded = await media.uploadFile(name, result.mimeType, bytes);
      if (result.mimeType === 'image/png' && hasSceneMark(bytes, origin)) uploadedScenes.set(uploaded.id, origin);
      return uploaded.id;
    },
    async isStandIn(fileId) {
      const file = await media.getFile(fileId).catch(() => null);
      return !!file?.file_name.startsWith(STAND_IN_CLIP_PREFIX);
    },
    async keyFrame(fileId, workDir, origin, signal) {
      let file = await media.getFile(fileId);
      // A scene uploaded for this shot in this run can be rendered again without waiting for its PNG.
      const uploaded = uploadedScenes.get(fileId);
      if (
        file.moderation_status !== 'blocked' &&
        uploaded?.productionId === origin.productionId &&
        uploaded.shotId === origin.shotId
      ) {
        return {};
      }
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
