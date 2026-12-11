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
  type DirectorOptionalStep,
  type DirectorSteps,
  type MusicModelId,
  type StudioCompositionTemplate,
  type VideoModelCapabilities,
  type VideoModelId,
} from '@bike4mind/common';

/**
 * Direct's steps checklist and its pre-run cost estimate, as web Studio has them (DirectStepsPicker.tsx and
 * directEstimate.ts in apps/client/app/components/Studio/productions); keep the labels and the pricing in sync.
 * The shot count is the director's own target, since the storyboard is not written yet.
 */

export type DirectStepKey = DirectorOptionalStep | 'storyboard' | 'images' | 'timeline';

export const DIRECT_STEPS: readonly { key: DirectStepKey; label: string; detail: string }[] = [
  { key: 'storyboard', label: 'Storyboard', detail: 'Shots with image prompts, lengths and lines' },
  { key: 'images', label: 'Images', detail: 'A key frame for every shot' },
  { key: 'clips', label: 'Animated clips', detail: 'Each key frame animated into a video clip' },
  { key: 'voiceover', label: 'Voiceover', detail: "Each shot's line spoken over it" },
  { key: 'music', label: 'Music', detail: 'An instrumental bed for the whole cut' },
  { key: 'soundEffects', label: 'Sound effects', detail: 'A short effect at the start of a shot' },
  { key: 'captions', label: 'Captions', detail: 'The lines as on-screen captions' },
  { key: 'timeline', label: 'Timeline', detail: 'Everything placed on the timeline, ready to preview' },
];

export const isOptionalDirectStep = (key: DirectStepKey): key is DirectorOptionalStep =>
  key !== 'storyboard' && key !== 'images' && key !== 'timeline';

/** What the account can make, read in main; a null list could not be read and counts as usable. */
export interface DirectPricing {
  /** Credits for one key-frame image; null when it cannot be priced. */
  imageCredits: number | null;
  videoModelIds: string[] | null;
  musicModelIds: string[] | null;
}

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

export type DirectEstimateInput = {
  plan: DirectShotPlan;
  steps: DirectorSteps;
  imageCredits: number | null;
  videoModel?: VideoModelId;
  musicModel?: MusicModelId;
};

/** Total credits, or null when no step could be priced; `partial` when some step that will run could not be. */
export function estimateDirectCredits({
  plan,
  steps,
  imageCredits,
  videoModel,
  musicModel,
}: DirectEstimateInput): { credits: number; partial: boolean } | null {
  const { shots, seconds } = plan;
  const shotSeconds = seconds / shots;
  const parts: (number | null)[] = [imageCredits === null ? null : imageCredits * shots];
  if (directorStepOn(steps, 'clips')) {
    const clip = videoModel ? clipCredits(videoModel, shotSeconds) : null;
    parts.push(clip === null ? null : clip * shots);
  }
  if (directorStepOn(steps, 'voiceover')) {
    const chars = Math.ceil(shotSeconds * VOICE_CHARS_PER_SECOND);
    parts.push(estimateTtsCreditCost('openai', TTS_DEFAULT_MODEL.openai, chars) * shots);
  }
  if (directorStepOn(steps, 'soundEffects')) {
    parts.push(
      estimateSoundCreditCost('elevenlabs', { durationSeconds: Math.min(SFX_MAX_SECONDS, shotSeconds) }) * shots
    );
  }
  if (directorStepOn(steps, 'music')) parts.push(musicModel ? musicCredits(musicModel, seconds) : null);
  const priced = parts.filter((part): part is number => part !== null);
  if (priced.length === 0) return null;
  return { credits: priced.reduce((sum, part) => sum + part, 0), partial: priced.length < parts.length };
}

export type DirectEstimate = {
  estimate: { credits: number; partial: boolean } | null;
  /** Steps with no usable model for this account. */
  unavailable: ReadonlySet<DirectorOptionalStep>;
};

export function directEstimate(pricing: DirectPricing, plan: DirectShotPlan, steps: DirectorSteps): DirectEstimate {
  const videoModel = pricing.videoModelIds ? pickDirectVideoModel(pricing.videoModelIds) : undefined;
  const musicModel = pricing.musicModelIds ? pickDirectMusicModel(pricing.musicModelIds, plan.seconds) : undefined;
  const unavailable = new Set<DirectorOptionalStep>();
  if (pricing.videoModelIds && !videoModel) unavailable.add('clips');
  if (pricing.musicModelIds && !musicModel) unavailable.add('music');
  return {
    unavailable,
    estimate: estimateDirectCredits({ plan, steps, imageCredits: pricing.imageCredits, videoModel, musicModel }),
  };
}

export const formatDirectCredits = (credits: number): string => Math.round(credits).toLocaleString('en-US');
