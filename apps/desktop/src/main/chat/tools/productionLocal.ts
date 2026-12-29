import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  STUDIO_COMPOSITION_LIMITS,
  directorStepOn,
  type StudioAudioClip,
  type StudioOutputAspectRatio,
  type StudioShot,
} from '@bike4mind/common';
import type { ClipVariants } from '@shared/clipVariants';
import { runsLocally } from '@shared/directSteps';
import { getLinkedFolder } from '../productions/linkedFolder';
import { requireLocalMediaSupport } from '../productions/ProductionsClient';
import type { LocalProductionContext } from '../productions/localGeneration/localContext';
import type {
  LocalGenerationRequest,
  LocalGenerationResult,
  LocalStepKey,
} from '../productions/localGeneration/LocalGenerator';
import { RENDERED_FRAMES_ID } from '../productions/localGeneration/renderedFrameGenerator';
import { markSceneKeyFrame } from '../productions/localGeneration/sceneMark';
import {
  DEFAULT_SHOT_DURATION_MS,
  VOICE_LEAD_IN_MS,
  directorClips,
  layoutShots,
  withDirectorTracks,
} from './productionLayout';
import type { ProductionComposition, ProductionToolContext } from './productionTools';

/**
 * Direct steps run on this computer (localGeneration/LocalGenerator.ts). Each result is kept in the production's
 * local media folder (ProductionMediaStore), never uploaded, and its local file id is written onto the shot or the
 * timeline the way the server's production actions write theirs, so production_assemble and the editor read it the
 * same. The music levels and fades mirror the server's
 * production/layout.ts; keep them in sync.
 */

const MUSIC_FADE_IN_MS = 300;
const MUSIC_FADE_OUT_MS = 1000;
const MUSIC_VOLUME_UNDER_VOICE = 0.35;
const MUSIC_VOLUME_ALONE = 0.8;
// A local effect is an accent: it plays at its own length, and never past half of its shot.
const SFX_MAX_MS = 2000;
const SFX_FADE_OUT_MS = 200;
const SFX_VOLUME_UNDER_VOICE = 0.6;
const SFX_VOLUME_ALONE = 0.9;

type LocalProduction = ProductionToolContext & { local: LocalProductionContext };

export const runsHere = (production: ProductionToolContext, step: LocalStepKey): production is LocalProduction =>
  !!production.local && runsLocally(production.local.modes, step);

/** A shot with a scene the director wrote takes its picture from that scene, free, whatever the Images step is set to. */
export const takesHere = (
  production: ProductionToolContext,
  shotId: string,
  authored: ReadonlySet<string>
): production is LocalProduction => runsHere(production, 'images') || (!!production.local && authored.has(shotId));

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs one local step once per remembered call; a failure is reported, an abort is rethrown. */
export async function localStep(
  steps: Map<string, { runId: string; done: boolean }>,
  key: string,
  signal: AbortSignal,
  work: () => Promise<void>,
  failed: (message: string) => void
): Promise<boolean> {
  if (steps.get(key)?.done) return true;
  try {
    await work();
    steps.set(key, { runId: '', done: true });
    return true;
  } catch (error) {
    if (signal.aborted) throw error;
    failed(errorText(error));
    return false;
  }
}

/** Every shape the production is made in, its first output's leading. */
export const aspectsOf = (composition: Pick<ProductionComposition, 'timeline'>): StudioOutputAspectRatio[] => {
  const ratios = [...new Set(composition.timeline.outputs.map(output => output.aspectRatio))];
  return ratios.length ? ratios : ['16:9'];
};

const shotSeconds = (shot: StudioShot): number => (shot.durationMs ?? DEFAULT_SHOT_DURATION_MS) / 1000;

type Ask = Omit<LocalGenerationRequest, 'productionId' | 'aspectRatio' | 'workDir' | 'signal'>;

/** A stand-in's chosen image that is still not downloadable, so the stand-in is kept. */
class KeyFrameUnavailable extends Error {}

/** The shot's own scene as a key frame or clip; throws why it must be drawn from a template. */
async function fromScene(
  { local, compositionId: productionId }: LocalProduction,
  shot: StudioShot,
  step: LocalStepKey,
  aspectRatio: string,
  workDir: string,
  signal: AbortSignal,
  onStart: () => void
): Promise<LocalGenerationResult> {
  if (!local.scenes) throw new Error(local.scenesOff ?? 'no project folder is linked.');
  const scene = await local.scenes.prepare(shot, aspectRatio, workDir);
  if ('reason' in scene) throw new Error(scene.reason);
  onStart();
  try {
    if (step === 'clips') return { path: await scene.render(signal), mimeType: 'video/mp4' };
    const path = join(workDir, 'scene-keyframe.png');
    await writeFile(path, markSceneKeyFrame(await scene.frame(signal), { productionId, shotId: shot.id }));
    return { path, mimeType: 'image/png' };
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error(`its scene could not be rendered: ${errorText(error)}`, { cause: error });
  }
}

type Rendered = {
  made: { ratio: StudioOutputAspectRatio; result: LocalGenerationResult }[];
  failed: { ratio: StudioOutputAspectRatio; error: unknown }[];
};

/** Renders one shape after another, since each render already uses most of the machine. */
async function renderEach(
  ratios: readonly StudioOutputAspectRatio[],
  signal: AbortSignal,
  render: (ratio: StudioOutputAspectRatio) => Promise<LocalGenerationResult>,
  firstOnly = false
): Promise<Rendered> {
  const rendered: Rendered = { made: [], failed: [] };
  for (const ratio of ratios) {
    signal.throwIfAborted();
    try {
      rendered.made.push({ ratio, result: await render(ratio) });
      if (firstOnly) break;
    } catch (error) {
      if (signal.aborted) throw error;
      rendered.failed.push({ ratio, error });
    }
  }
  signal.throwIfAborted();
  return rendered;
}

/** What a caller hears while a local clip is made. */
export interface ClipReport {
  /** Why the shot was drawn from a fixed template instead of a scene of its own. */
  template?(reason: string): void;
  ratio?(aspectRatio: string, position: number, count: number): void;
  /** Some shapes failed while others were kept. */
  missing?(message: string): void;
}

const MISSING_REASON_MAX_CHARS = 300;

const missingMessage = ({ made, failed }: Rendered): string | undefined =>
  failed.length && made.length
    ? `its clip was not made in ${failed.map(({ ratio, error }) => `${ratio} (${errorText(error).slice(0, MISSING_REASON_MAX_CHARS)})`).join(', ')}; there ` +
      `the ${made[0]!.ratio} picture is shown whole over a blurred background. To try again, first submit its scene with ` +
      'studio_scene if it was not written for that aspect ratio, then call production_generate_shot with reanimate: ' +
      'true for this shot. Tell the user at the end about any that are still missing'
    : undefined;

/**
 * One generation in a work dir of its own, removed afterwards; returns the kept file and its measured length. A clip is
 * made once per shape of the production: the first is the file returned, the others are kept as its variants.
 */
async function make(
  production: LocalProduction,
  composition: ProductionComposition,
  ask: Ask,
  signal: AbortSignal,
  inputFile?: { fileId: string; required?: boolean },
  sceneOf?: StudioShot,
  onRatio?: ClipReport['ratio']
): Promise<{
  fileId: string;
  durationMs?: number;
  note?: string;
  assetId?: string;
  template?: string;
  missing?: string;
}> {
  requireLocalMediaSupport(composition);
  const { local, compositionId: productionId } = production;
  const workDir = await local.makeWorkDir();
  const origin = { productionId, shotId: ask.shotId };
  try {
    const input = inputFile ? await local.keyFrame(inputFile.fileId, workDir, origin, signal) : {};
    if (inputFile?.required && input.note) throw new KeyFrameUnavailable(input.note);
    const ratios = aspectsOf(composition);
    const clips = ask.step === 'clips';
    const dirFor = (ratio: string) => (clips ? join(workDir, ratio.replace(':', 'x')) : workDir);
    const announce = (ratio: StudioOutputAspectRatio) => onRatio?.(ratio, ratios.indexOf(ratio) + 1, ratios.length);
    let reason: string | undefined;
    let rendered: Rendered | undefined;
    // A picture the user or a model made is animated as it is; only a scene's own key frame has no path.
    if (sceneOf && !input.path && !input.note) {
      rendered = await renderEach(
        ratios,
        signal,
        ratio => fromScene(production, sceneOf, ask.step, ratio, dirFor(ratio), signal, () => announce(ratio)),
        !clips
      );
      if (!rendered.made.length) {
        reason = errorText(rendered.failed[0]?.error);
        rendered = undefined;
        // Falling back here would make a step the user set to credits.
        if (!runsHere(production, ask.step)) throw new Error(reason);
      }
    }
    let generatorId: string | undefined;
    if (!rendered) {
      const generator = await local.pick(ask.step);
      if (!generator) {
        throw new Error(
          `no local ${ask.step} generator is usable on this computer; choose Bike4Mind in the Direct dialog to make it with credits.`
        );
      }
      generatorId = generator.id;
      rendered = await renderEach(clips ? ratios : ratios.slice(0, 1), signal, ratio => {
        announce(ratio);
        return generator.generate({
          ...ask,
          ...(input.path ? { inputPath: input.path } : {}),
          productionId,
          aspectRatio: ratio,
          workDir: dirFor(ratio),
          signal,
        });
      });
    }
    const [first, ...others] = rendered.made;
    if (!first) throw rendered.failed[0]?.error;
    const { result } = first;
    const fileId = await local.keep(result, input.note ? { standIn: true } : undefined);
    if (others.length) {
      const variants: ClipVariants = { [first.ratio]: fileId };
      for (const other of others) variants[other.ratio] = await local.keep(other.result);
      await local.keepVariants(fileId, variants);
    }
    signal.throwIfAborted();
    const missing = clips ? missingMessage(rendered) : undefined;
    return {
      fileId,
      ...(input.note ? { note: input.note } : {}),
      ...(result.assetId ? { assetId: result.assetId } : {}),
      ...(reason && (clips || generatorId === RENDERED_FRAMES_ID) ? { template: reason } : {}),
      ...(missing ? { missing } : {}),
      ...(result.durationSeconds && result.durationSeconds > 0
        ? { durationMs: Math.round(result.durationSeconds * 1000) }
        : {}),
    };
  } finally {
    await local.removeWorkDir(workDir).catch(() => undefined);
  }
}

/** Adds a file, evicting the oldest one that is neither the pick nor the clip once the shot is full (as the server). */
function withFile(shot: Pick<StudioShot, 'fileIds' | 'chosenFileId' | 'clipFileId'>, fileId: string): string[] {
  if (shot.fileIds.includes(fileId)) return [...shot.fileIds];
  const files = [...shot.fileIds, fileId];
  if (files.length <= STUDIO_COMPOSITION_LIMITS.shotFilesMax) return files;
  const evict = files.findIndex(id => id !== shot.chosenFileId && id !== shot.clipFileId && id !== fileId);
  return files.filter((_, index) => index !== evict);
}

async function patchShot(
  production: ProductionToolContext,
  shotId: string,
  patch: (shot: StudioShot) => StudioShot,
  action: string,
  signal: AbortSignal
): Promise<void> {
  const current = await production.client.get(production.compositionId);
  requireLocalMediaSupport(current);
  const shots = current.shots.map(shot => (shot.id === shotId ? patch(shot) : shot));
  // Stop must leave the production as it was, even when it lands during the upload or the read above.
  signal.throwIfAborted();
  await production.client.updateContent(production.compositionId, { shots }, action);
}

/** The words a rendered scene lays out, and the shot's place in the cut that picks its template. */
function sceneOptions(composition: ProductionComposition, shot: StudioShot): Record<string, unknown> {
  const index = composition.shots.findIndex(entry => entry.id === shot.id);
  const { colors, fontFamily, logoFileId, productFileIds } = composition.brandKit;
  return {
    title: shot.title,
    description: shot.description,
    intent: shot.intent,
    captions: directorStepOn(composition.directorSteps, 'captions'),
    // The linked folder fills what the kit lacks, and its page is captured at the first output's aspect ratio.
    brandRevision: JSON.stringify([
      colors,
      fontFamily,
      logoFileId,
      productFileIds,
      getLinkedFolder(composition.id),
      aspectsOf(composition)[0],
    ]),
    ...(index >= 0 && { shotIndex: index, shotCount: composition.shots.length }),
    // Every shot's words, so product screens are shared out across the cut (screenChoice.ts).
    storyboard: composition.shots.map(({ title, intent, description, prompt, voiceLine }) => ({
      title,
      intent,
      description,
      prompt,
      line: voiceLine,
    })),
  };
}

/**
 * A new key frame, chosen at once; the shot's old clip no longer matches it, so it is dropped. `onTemplate` hears why
 * the shot was drawn from a fixed template instead of a scene of its own.
 */
export async function localTake(
  production: LocalProduction,
  composition: ProductionComposition,
  shot: StudioShot,
  signal: AbortSignal,
  onTemplate?: (reason: string) => void
): Promise<void> {
  const { fileId, template } = await make(
    production,
    composition,
    {
      step: 'images',
      shotId: shot.id,
      prompt: shot.prompt,
      ...(shot.voiceLine ? { line: shot.voiceLine } : {}),
      // A rendered key frame lays out these words; a diffusion backend uses only the prompt.
      options: sceneOptions(composition, shot),
      durationSeconds: shotSeconds(shot),
    },
    signal,
    undefined,
    shot
  );
  if (template) onTemplate?.(template);
  await patchShot(
    production,
    shot.id,
    ({ clipFileId: _dropped, ...rest }) => ({ ...rest, fileIds: withFile(rest, fileId), chosenFileId: fileId }),
    'Saving a local take',
    signal
  );
}

/**
 * Returns a note when the clip is a stand-in rendered from the shot's words because its chosen take is not
 * downloadable yet. Replacing a stand-in keeps it until the take downloads, rather than rendering it again.
 */
export async function localClip(
  production: LocalProduction,
  composition: ProductionComposition,
  shot: StudioShot,
  signal: AbortSignal,
  replacingStandIn = false,
  report: ClipReport = {}
): Promise<string | undefined> {
  let made: Awaited<ReturnType<typeof make>>;
  try {
    // With no chosen take the clip is rendered as a scene from the shot's words and the brand kit.
    made = await make(
      production,
      composition,
      {
        step: 'clips',
        shotId: shot.id,
        ...(shot.voiceLine ? { line: shot.voiceLine } : {}),
        options: sceneOptions(composition, shot),
        durationSeconds: shotSeconds(shot),
      },
      signal,
      shot.chosenFileId ? { fileId: shot.chosenFileId, required: replacingStandIn } : undefined,
      shot,
      report.ratio
    );
  } catch (error) {
    if (error instanceof KeyFrameUnavailable) return error.message;
    throw error;
  }
  const { fileId, note, template, missing } = made;
  if (template) report.template?.(template);
  if (missing) report.missing?.(missing);
  await patchShot(
    production,
    shot.id,
    entry => ({ ...entry, fileIds: withFile({ ...entry, clipFileId: fileId }, fileId), clipFileId: fileId }),
    'Saving a local clip',
    signal
  );
  return note;
}

const audioClip = (
  id: string,
  fileId: string,
  startMs: number,
  durationMs: number,
  extra: Partial<Pick<StudioAudioClip, 'volume' | 'fadeInMs' | 'fadeOutMs'>> = {}
): StudioAudioClip => ({
  id,
  fileId,
  startMs,
  durationMs: Math.max(1, Math.round(durationMs)),
  trimStartMs: 0,
  volume: 1,
  fadeInMs: 0,
  fadeOutMs: 0,
  ...extra,
});

type AudioLane = 'voice' | 'music' | 'sfx';

async function writeLane(
  production: ProductionToolContext,
  lane: AudioLane,
  clips: StudioAudioClip[],
  totalMs: number,
  action: string,
  signal: AbortSignal
): Promise<void> {
  const current = await production.client.get(production.compositionId);
  requireLocalMediaSupport(current);
  const timeline = withDirectorTracks(current.timeline, { [lane]: clips }, totalMs);
  signal.throwIfAborted();
  await production.client.updateContent(production.compositionId, { timeline }, action);
}

/** Every result failed: report them all as the part's failure rather than claiming it was added. */
function requireSome(made: number, failures: string[]): void {
  if (made === 0 && failures.length > 0) throw new Error(failures.join(' '));
}

async function localVoiceover(
  production: LocalProduction,
  composition: ProductionComposition,
  signal: AbortSignal
): Promise<string[]> {
  const { slots, totalMs } = layoutShots(composition.shots);
  const notes: string[] = [];
  const failures: string[] = [];
  const made: { shotId: string; fileId: string; startMs: number; durationMs: number }[] = [];
  for (const { shot, startMs, durationMs } of slots) {
    if (!shot.voiceLine) continue;
    try {
      const result = await make(
        production,
        composition,
        {
          step: 'voiceover',
          shotId: shot.id,
          line: shot.voiceLine,
          durationSeconds: durationMs / 1000,
          ...(production.local.voice ? { options: { voice: production.local.voice } } : {}),
        },
        signal
      );
      made.push({
        shotId: shot.id,
        fileId: result.fileId,
        startMs: startMs + VOICE_LEAD_IN_MS,
        durationMs: result.durationMs ?? durationMs,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      failures.push(`${shot.id} voiceover failed: ${errorText(error)}`);
    }
  }
  requireSome(made.length, failures);
  const clips = made.flatMap((line, index) => {
    const roomMs = (made[index + 1]?.startMs ?? totalMs) - line.startMs;
    if (roomMs <= 0) return [];
    if (line.durationMs > roomMs) {
      notes.push(`${line.shotId}'s line runs ${((line.durationMs - roomMs) / 1000).toFixed(1)}s long and was cut.`);
    }
    return [audioClip(`${line.shotId}-voice`, line.fileId, line.startMs, Math.min(line.durationMs, roomMs))];
  });
  await writeLane(production, 'voice', clips, totalMs, 'Placing the local voiceover', signal);
  return [...notes, ...failures];
}

function readEffects(input: Record<string, unknown>): { shotId: string; prompt: string }[] {
  if (!Array.isArray(input.soundEffects)) return [];
  return input.soundEffects.flatMap(entry => {
    const value = entry as Record<string, unknown> | null;
    return value && typeof value.shotId === 'string' && typeof value.prompt === 'string'
      ? [{ shotId: value.shotId, prompt: value.prompt }]
      : [];
  });
}

async function localSoundEffects(
  production: LocalProduction,
  composition: ProductionComposition,
  input: Record<string, unknown>,
  signal: AbortSignal
): Promise<string[]> {
  const { slots, totalMs } = layoutShots(composition.shots);
  const failures: string[] = [];
  const clips: StudioAudioClip[] = [];
  const seen = new Set<string>();
  const usedAssetIds: string[] = [];
  const { timeline } = await production.client.get(production.compositionId);
  const volume = directorClips(timeline, 'voice').length > 0 ? SFX_VOLUME_UNDER_VOICE : SFX_VOLUME_ALONE;
  for (const effect of readEffects(input)) {
    const slot = slots.find(candidate => candidate.shot.id === effect.shotId);
    if (!slot || seen.has(effect.shotId)) {
      failures.push(`${effect.shotId}: ${slot ? 'only one effect per shot' : 'no such shot'}.`);
      continue;
    }
    seen.add(effect.shotId);
    const maxMs = Math.min(SFX_MAX_MS, slot.durationMs / 2);
    try {
      const result = await make(
        production,
        composition,
        {
          step: 'soundEffects',
          shotId: effect.shotId,
          prompt: effect.prompt,
          options: { usedAssetIds: [...usedAssetIds] },
          durationSeconds: maxMs / 1000,
        },
        signal
      );
      if (result.assetId) usedAssetIds.push(result.assetId);
      const lengthMs = result.durationMs ?? maxMs;
      clips.push(
        audioClip(`${effect.shotId}-sfx`, result.fileId, slot.startMs, Math.min(lengthMs, maxMs), {
          volume,
          fadeOutMs: lengthMs > maxMs ? Math.min(SFX_FADE_OUT_MS, Math.floor(maxMs / 2)) : 0,
        })
      );
    } catch (error) {
      if (signal.aborted) throw error;
      failures.push(`${effect.shotId} sound effect failed: ${errorText(error)}`);
    }
  }
  requireSome(clips.length, failures);
  await writeLane(production, 'sfx', clips, totalMs, 'Placing the local sound effects', signal);
  return failures;
}

async function localMusic(
  production: LocalProduction,
  composition: ProductionComposition,
  input: Record<string, unknown>,
  signal: AbortSignal
): Promise<string[]> {
  const { totalMs } = layoutShots(composition.shots);
  const music = input.music as { prompt?: unknown } | undefined;
  const prompt = typeof music?.prompt === 'string' ? music.prompt : undefined;
  const result = await make(
    production,
    composition,
    { step: 'music', prompt, durationSeconds: totalMs / 1000 },
    signal
  );
  const current = await production.client.get(production.compositionId);
  requireLocalMediaSupport(current);
  signal.throwIfAborted();
  const durationMs = Math.min(result.durationMs ?? totalMs, totalMs);
  const fadeOutMs = Math.min(MUSIC_FADE_OUT_MS, Math.floor(durationMs / 2));
  const clip = audioClip('music-bed', result.fileId, 0, durationMs, {
    volume: directorClips(current.timeline, 'voice').length > 0 ? MUSIC_VOLUME_UNDER_VOICE : MUSIC_VOLUME_ALONE,
    fadeInMs: Math.min(MUSIC_FADE_IN_MS, durationMs - fadeOutMs),
    fadeOutMs,
  });
  await writeLane(production, 'music', [clip], totalMs, 'Placing the local music', signal);
  return [];
}

/** Makes one audio part locally and places it on its director track; returns notes for the director. */
export function localAudio(
  part: 'voiceover' | 'music' | 'soundEffects',
  production: LocalProduction,
  composition: ProductionComposition,
  input: Record<string, unknown>,
  signal: AbortSignal
): Promise<string[]> {
  if (part === 'voiceover') return localVoiceover(production, composition, signal);
  if (part === 'soundEffects') return localSoundEffects(production, composition, input, signal);
  return localMusic(production, composition, input, signal);
}
