import {
  DIRECTOR_AD_SHOTS,
  DIRECTOR_MAX_SHOT_SECONDS,
  MUSIC_MODEL_CATALOG,
  MusicModelIdSchema,
  STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS,
  TTS_DEFAULT_MODEL,
  VIDEO_MODEL_CATALOG,
  VideoModelIdSchema,
  directorStepOn,
  estimateMusicCostCredits,
  estimateSoundCreditCost,
  estimateTtsCreditCost,
  estimateVideoCostCredits,
  filmShotCounts,
  type DirectorSteps,
  type MusicModelId,
  type StudioCompositionTemplate,
  type VideoModelCapabilities,
  type VideoModelId,
} from '@bike4mind/common';

/**
 * A pre-run estimate of what Direct spends on media, priced with the same estimators the server holds credits with.
 * The shot count and lines are not known until the storyboard is written, so it assumes the director's own targets
 * (director.ts in @bike4mind/common). The model picks mirror the production tools' (production/jobs.ts in
 * @bike4mind/services); keep them in sync.
 */

// Narration runs at roughly 15 characters a second.
const VOICE_CHARS_PER_SECOND = 15;
// production_add_audio caps each sound effect at this many seconds.
const SFX_MAX_SECONDS = 5;

export type DirectShotPlan = { shots: number; seconds: number };

export const directShotPlan = (
  template: StudioCompositionTemplate = 'ad_campaign',
  durationMs?: number
): DirectShotPlan => {
  const length = durationMs ?? STUDIO_COMPOSITION_TEMPLATE_DEFINITIONS[template].durationMs;
  const seconds = Math.min(length / 1000, DIRECTOR_MAX_SHOT_SECONDS);
  return { shots: template === 'short_film' ? filmShotCounts(length).most : DIRECTOR_AD_SHOTS, seconds };
};

const parseIds = <T>(ids: readonly string[], parse: (id: string) => T | undefined): T[] =>
  ids.flatMap(id => {
    const parsed = parse(id);
    return parsed === undefined ? [] : [parsed];
  });

/** The clip model generateShot would animate with: an image-to-video model, real ones before test stubs. */
export const pickDirectVideoModel = (ids: readonly string[]): VideoModelId | undefined => {
  const usable = parseIds(ids, id => VideoModelIdSchema.safeParse(id).data).filter(id => {
    const caps = VIDEO_MODEL_CATALOG[id];
    return caps.modes.includes('image_to_video') && (caps.inputs.first_frame?.max ?? 0) > 0;
  });
  return usable.find(id => VIDEO_MODEL_CATALOG[id].provider !== 'test') ?? usable[0];
};

const musicRange = (id: MusicModelId): { min: number; max: number } => {
  const duration = MUSIC_MODEL_CATALOG[id].duration;
  return duration.control === 'fixed' ? { min: duration.seconds, max: duration.seconds } : duration;
};

/** The music model addAudio would pick for a bed of about `seconds`. */
export const pickDirectMusicModel = (ids: readonly string[], seconds: number): MusicModelId | undefined => {
  const usable = parseIds(ids, id => MusicModelIdSchema.safeParse(id).data);
  const fits = (id: MusicModelId) => musicRange(id).max >= seconds;
  const pick = (list: MusicModelId[]) =>
    list.find(id => fits(id) && MUSIC_MODEL_CATALOG[id].duration.control === 'exact') ?? list.find(fits) ?? list[0];
  const isStub = (id: MusicModelId) => MUSIC_MODEL_CATALOG[id].provider === 'test';
  return pick(usable.filter(id => !isStub(id))) ?? pick(usable.filter(isStub));
};

const clipSeconds = (caps: VideoModelCapabilities, shotSeconds: number): number => {
  const wanted = Math.ceil(shotSeconds);
  const { duration } = caps;
  if (duration.kind === 'discrete') {
    return duration.values.find(value => value >= wanted) ?? Math.max(...duration.values);
  }
  const stepped = duration.min + Math.ceil((wanted - duration.min) / duration.step) * duration.step;
  return Math.min(Math.max(stepped, duration.min), duration.max);
};

const clipCredits = (model: VideoModelId, shotSeconds: number): number | null => {
  const caps = VIDEO_MODEL_CATALOG[model];
  try {
    return estimateVideoCostCredits(caps, {
      model,
      mode: 'image_to_video',
      prompt: 'shot',
      durationSeconds: clipSeconds(caps, shotSeconds),
      aspectRatio: caps.defaults.aspectRatio,
      resolution: caps.defaults.resolution,
    });
  } catch {
    return null;
  }
};

const musicCredits = (model: MusicModelId, seconds: number): number => {
  const { min, max } = musicRange(model);
  return estimateMusicCostCredits(MUSIC_MODEL_CATALOG[model], {
    durationSeconds: Math.min(Math.max(Math.ceil(seconds), min), max),
  });
};

/** Steps that can run on the user's computer (desktop only); a step set to local costs 0. */
export type DirectLocalStep = 'images' | 'clips' | 'voiceover' | 'music' | 'soundEffects';
export type DirectStepModes = Partial<Record<DirectLocalStep, 'local' | 'cloud'>>;

export type DirectEstimateInput = {
  plan: DirectShotPlan;
  steps: DirectorSteps;
  /** Credits for one key-frame image; null when it cannot be priced. */
  imageCredits: number | null;
  videoModel?: VideoModelId;
  musicModel?: MusicModelId;
  modes?: DirectStepModes;
};

/** Total credits, or null when no step could be priced; `partial` when some step that will run could not be. */
export function estimateDirectCredits({
  plan,
  steps,
  imageCredits,
  videoModel,
  musicModel,
  modes,
}: DirectEstimateInput): { credits: number; partial: boolean } | null {
  const { shots, seconds } = plan;
  const shotSeconds = seconds / shots;
  const local = (step: DirectLocalStep) => modes?.[step] === 'local';
  const parts: (number | null)[] = [local('images') ? 0 : imageCredits === null ? null : imageCredits * shots];
  if (directorStepOn(steps, 'clips')) {
    const clip = local('clips') ? 0 : videoModel ? clipCredits(videoModel, shotSeconds) : null;
    parts.push(clip === null ? null : clip * shots);
  }
  if (directorStepOn(steps, 'voiceover')) {
    const chars = Math.ceil(shotSeconds * VOICE_CHARS_PER_SECOND);
    parts.push(local('voiceover') ? 0 : estimateTtsCreditCost('openai', TTS_DEFAULT_MODEL.openai, chars) * shots);
  }
  if (directorStepOn(steps, 'soundEffects')) {
    parts.push(
      local('soundEffects')
        ? 0
        : estimateSoundCreditCost('elevenlabs', { durationSeconds: Math.min(SFX_MAX_SECONDS, shotSeconds) }) * shots
    );
  }
  if (directorStepOn(steps, 'music')) {
    parts.push(local('music') ? 0 : musicModel ? musicCredits(musicModel, seconds) : null);
  }
  const priced = parts.filter((part): part is number => part !== null);
  if (priced.length === 0) return null;
  return { credits: priced.reduce((sum, part) => sum + part, 0), partial: priced.length < parts.length };
}
