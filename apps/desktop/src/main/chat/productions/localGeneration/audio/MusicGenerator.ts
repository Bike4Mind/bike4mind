import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalGenerator,
  LocalGeneratorAvailability,
} from '../LocalGenerator';
import { audioLibrary, type AudioLibrary } from './library';
import { parsePromptTags, selectAsset } from './selection';
import { decodeWav, durationOf, encodeWav, levelTo, trimWithFadeOut } from './wav';

const LOOP_CROSSFADE_SECONDS = 0.05;
// The beds are mastered up to 20 dB apart, and the timeline sets one volume for all of them.
const MUSIC_RMS_DB = -18;
const MUSIC_PEAK_DB = -1;

function cutPoints(options: Record<string, unknown> | undefined): number[] {
  const raw = options?.cutPointsSeconds;
  return Array.isArray(raw) ? raw.filter((value): value is number => typeof value === 'number' && value >= 0) : [];
}

export function createMusicGenerator(library: AudioLibrary = audioLibrary): LocalGenerator {
  return {
    id: 'local-music-library',
    step: 'music',
    async probe(): Promise<LocalGeneratorAvailability> {
      if (!library.manifest.assets.some(asset => asset.kind === 'music')) {
        return { available: false, reason: 'The local music library has no tracks yet.' };
      }
      // generate() downloads missing files on first use, so listing is enough to be usable.
      return { available: true };
    },
    async generate(request: LocalGenerationRequest): Promise<LocalGenerationResult> {
      request.signal.throwIfAborted();
      const asset = selectAsset(library.manifest.assets, 'music', parsePromptTags(request.prompt), {
        cuts: cutPoints(request.options),
        seed: [request.productionId, request.prompt].join('\0'),
      });
      if (!asset) throw new Error('No music track is available in the local library.');
      const source = await library.ensureAsset(asset, request.signal);
      request.signal.throwIfAborted();
      const decoded = decodeWav(await readFile(source));
      const loopEnd = asset.kind === 'music' ? asset.loopEndSeconds : undefined;
      const bed =
        loopEnd !== undefined && request.durationSeconds > loopEnd
          ? trimWithFadeOut(decoded, loopEnd, { fadeOutSeconds: 0, loop: false })
          : decoded;
      const trimmed = trimWithFadeOut(bed, request.durationSeconds, {
        fadeOutSeconds: 0,
        loopCrossfadeSeconds: LOOP_CROSSFADE_SECONDS,
        loop: true,
      });
      request.signal.throwIfAborted();
      const path = join(request.workDir, `music-${asset.id}.wav`);
      await writeFile(path, encodeWav(levelTo(trimmed, MUSIC_RMS_DB, MUSIC_PEAK_DB)));
      return { path, mimeType: 'audio/wav', durationSeconds: durationOf(trimmed), assetId: asset.id };
    },
  };
}

export const musicGenerator = createMusicGenerator();
