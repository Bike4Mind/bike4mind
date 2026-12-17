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

const FADE_OUT_SECONDS = 0.05;

export function createSoundEffectsGenerator(library: AudioLibrary = audioLibrary): LocalGenerator {
  return {
    id: 'local-sfx-library',
    step: 'soundEffects',
    async probe(): Promise<LocalGeneratorAvailability> {
      if (!library.manifest.assets.some(asset => asset.kind === 'sfx')) {
        return { available: false, reason: 'The local sound-effect library has no effects yet.' };
      }
      return (await library.isPresent('sfx'))
        ? { available: true }
        : { available: false, reason: 'The local sound-effect library is not downloaded yet.' };
    },
    async generate(request: LocalGenerationRequest): Promise<LocalGenerationResult> {
      request.signal.throwIfAborted();
      const asset = selectAsset(library.manifest.assets, 'sfx', parsePromptTags(request.prompt));
      if (!asset) throw new Error('No matching sound effect is available in the local library.');
      const source = await library.ensureAsset(asset, request.signal);
      request.signal.throwIfAborted();
      const shot = (request.shotId ?? 'shot').replace(/[^A-Za-z0-9_-]/g, '_');
      const path = join(request.workDir, `sfx-${shot}-${asset.id}.wav`);
      const bytes = await readFile(source);
      const decoded = decodeWav(bytes);
      if (request.durationSeconds > 0 && request.durationSeconds < durationOf(decoded)) {
        const trimmed = trimWithFadeOut(decoded, request.durationSeconds, {
          fadeOutSeconds: FADE_OUT_SECONDS,
          loop: false,
        });
        await writeFile(path, encodeWav(trimmed));
        return { path, mimeType: 'audio/wav', durationSeconds: durationOf(trimmed) };
      }
      await writeFile(path, bytes);
      return { path, mimeType: 'audio/wav', durationSeconds: durationOf(decoded) };
    },
  };
}

export const soundEffectsGenerator = createSoundEffectsGenerator();
