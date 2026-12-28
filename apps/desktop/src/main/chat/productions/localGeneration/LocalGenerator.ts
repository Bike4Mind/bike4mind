/**
 * The seam a Direct production step uses to make its asset on the user's machine instead of through the server's
 * credit-spending production actions. productionTools.ts routes a step whose mode is local to the generator
 * registry.ts picks for it, uploads the file it returns to the user's Files, and writes it onto the shot (or the
 * timeline, for whole-cut music), so production_assemble and the editor see it like a cloud result.
 *
 * A generator:
 * - handles exactly one step;
 * - answers probe() quickly and without side effects (cache anything slow, such as a CLI version check), with a
 *   short user-facing reason when unavailable, e.g. "HyperFrames CLI not found";
 * - writes only inside request.workDir, which the caller creates per run and deletes afterwards;
 * - stops promptly and rejects when request.signal aborts (the Direct turn was stopped);
 * - rejects with an Error whose message is user-facing; the caller reports it for that shot and goes on.
 */

export type LocalStepKey = 'images' | 'clips' | 'voiceover' | 'music' | 'soundEffects';

export interface LocalGenerationRequest {
  productionId: string;
  step: LocalStepKey;
  shotId?: string; // absent for whole-cut music
  prompt?: string; // image prompt, motion move name, or sfx/music tags
  line?: string; // voiceover text
  durationSeconds: number;
  aspectRatio: '16:9' | '9:16' | '1:1' | string;
  inputPath?: string; // local key frame for clips
  options?: Record<string, unknown>; // generator-specific, e.g. { voice: 'af_heart' } or { usedAssetIds: [...] }
  workDir: string; // per-run temp dir the generator may write into
  signal: AbortSignal;
}

export interface LocalGenerationResult {
  path: string; // absolute file inside workDir
  mimeType: string;
  durationSeconds?: number; // measured, for audio and video
  assetId?: string; // the library asset it was made from
}

export interface LocalGeneratorAvailability {
  available: boolean;
  reason?: string;
}

export interface LocalGenerator {
  readonly id: string;
  readonly step: LocalStepKey;
  probe(): Promise<LocalGeneratorAvailability>;
  generate(request: LocalGenerationRequest): Promise<LocalGenerationResult>;
}
