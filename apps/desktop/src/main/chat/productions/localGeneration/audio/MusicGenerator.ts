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
import { decodeWav, durationOf, encodeWav, trimWithFadeOut } from './wav';

const LOOP_CROSSFADE_SECONDS = 0.05;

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
      return (await library.isPresent('music'))
        ? { available: true }
        : { available: false, reason: 'The local music library is not downloaded yet.' };
    },
    async generate(request: LocalGenerationRequest): Promise<LocalGenerationResult> {
      request.signal.throwIfAborted();
      const asset = selectAsset(
        library.manifest.assets,
        'music',
        parsePromptTags(request.prompt),
        cutPoints(request.options)
      );
      if (!asset) throw new Error('No music track is available in the local library.');
      const source = await library.ensureAsset(asset, request.signal);
      request.signal.throwIfAborted();
      const trimmed = trimWithFadeOut(decodeWav(await readFile(source)), request.durationSeconds, {
        fadeOutSeconds: 0,
        loopCrossfadeSeconds: LOOP_CROSSFADE_SECONDS,
        loop: true,
      });
      request.signal.throwIfAborted();
      const path = join(request.workDir, `music-${asset.id}.wav`);
      await writeFile(path, encodeWav(trimmed));
      return { path, mimeType: 'audio/wav', durationSeconds: durationOf(trimmed) };
    },
  };
}

export const musicGenerator = createMusicGenerator();
