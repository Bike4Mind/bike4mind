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

export const DIRECT_STEPS: readonly { key: DirectStepKey; label: string }[] = [
  { key: 'storyboard', label: 'Storyboard' },
  { key: 'images', label: 'Images' },
  { key: 'clips', label: 'Animated clips' },
  { key: 'voiceover', label: 'Voiceover' },
  { key: 'music', label: 'Music' },
  { key: 'soundEffects', label: 'Sound effects' },
  { key: 'captions', label: 'Captions' },
  { key: 'timeline', label: 'Timeline' },
];

export const isOptionalDirectStep = (key: DirectStepKey): key is DirectorOptionalStep =>
  key !== 'storyboard' && key !== 'images' && key !== 'timeline';

/** Names the key-frame backend that draws scenes from the brand and real screens, rather than generating an image. */
export const RENDERED_FRAMES_LABEL = 'rendered frames (HyperFrames)';

/** Steps that can run on this computer; must match LocalStepKey in main/chat/productions/localGeneration. */
export const DIRECT_LOCAL_STEPS = ['images', 'clips', 'voiceover', 'music', 'soundEffects'] as const;
export type DirectLocalStep = (typeof DIRECT_LOCAL_STEPS)[number];
export type DirectStepMode = 'local' | 'cloud';
/** Per step; an unset step runs in the cloud, as before local generation existed. */
export type DirectStepModes = Partial<Record<DirectLocalStep, DirectStepMode>>;

/** The single Local tools choice opts every media step out of cloud generation. */
export const LOCAL_TOOLS_MODES: Readonly<DirectStepModes> = {
  images: 'local',
  clips: 'local',
  voiceover: 'local',
  music: 'local',
  soundEffects: 'local',
};

export const usesLocalTools = (modes: DirectStepModes): boolean =>
  DIRECT_LOCAL_STEPS.every(step => modes[step] === 'local');
export interface DirectLocalAvailability {
  available: boolean;
  /** User-facing, when unavailable. */
  reason?: string;
}
export type DirectLocalSteps = Record<DirectLocalStep, DirectLocalAvailability>;

export const isDirectLocalStep = (key: DirectStepKey): key is DirectLocalStep =>
  (DIRECT_LOCAL_STEPS as readonly string[]).includes(key);

export const runsLocally = (modes: DirectStepModes | undefined, step: DirectLocalStep): boolean =>
  modes?.[step] === 'local';

/** Only the steps set to local, so a stored value never carries a cloud default. */
export const normalizeDirectStepModes = (modes: DirectStepModes | undefined): DirectStepModes =>
  Object.fromEntries(DIRECT_LOCAL_STEPS.filter(step => runsLocally(modes, step)).map(step => [step, 'local']));

export const localDirectSteps = (modes: DirectStepModes | undefined): DirectLocalStep[] =>
  DIRECT_LOCAL_STEPS.filter(step => runsLocally(modes, step));

/** The modes with every step that cannot run locally on this computer back on the cloud. */
export const usableDirectModes = (modes: DirectStepModes | undefined, local: DirectLocalSteps): DirectStepModes =>
  normalizeDirectStepModes(
    Object.fromEntries(
      localDirectSteps(modes)
        .filter(step => local[step]?.available)
        .map(step => [step, 'local'])
    )
  );

/** Every step this computer can run, set to local. */
export const allLocalDirectModes = (local: DirectLocalSteps): DirectStepModes =>
  Object.fromEntries(DIRECT_LOCAL_STEPS.filter(step => local[step]?.available).map(step => [step, 'local']));

/** The choices with each optional step that cannot run here turned off, so local tools never pay for one. */
export const localToolSteps = (steps: DirectorSteps, local: DirectLocalSteps): DirectorSteps => ({
  ...steps,
  ...Object.fromEntries(
    DIRECT_LOCAL_STEPS.filter(step => isOptionalDirectStep(step) && !local[step]?.available).map(step => [step, false])
  ),
});

/** The chat model a new directed session runs the director (storyboard and orchestration) on, read in main. */
export interface DirectorPricing {
  model: string;
  local: boolean;
  /** Credits the server holds before each of the director's cloud requests; null when the model is unpriced. */
  holdCredits: number | null;
  /** Rough credits to study a linked project and write one shot's local scene; null or absent when unpriced. */
  sceneCredits?: number | null;
  /** Rough credits each aspect ratio after the first adds to one shot's scene. */
  sceneRatioCredits?: number | null;
}

/** What the account can make, read in main; a null list could not be read and counts as usable. */
export interface DirectPricing {
  /** Credits for one key-frame image; null when it cannot be priced. */
  imageCredits: number | null;
  videoModelIds: string[] | null;
  musicModelIds: string[] | null;
  /** Absent when the director's model could not be read. */
  director?: DirectorPricing;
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
  /** Steps set to local cost 0. */
  modes?: DirectStepModes;
  director?: DirectorPricing;
  /** The director writes each shot's scene from a linked project folder. */
  writesScenes?: boolean;
};

/** Total credits, or null when no step could be priced; `partial` when some step that will run could not be. */
export function estimateDirectCredits({
  plan,
  steps,
  imageCredits,
  videoModel,
  musicModel,
  modes,
  director,
  writesScenes,
}: DirectEstimateInput): { credits: number; partial: boolean } | null {
  const { shots, seconds } = plan;
  const shotSeconds = seconds / shots;
  const local = (step: DirectLocalStep) => runsLocally(modes, step);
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
  if (director) parts.push(director.local ? 0 : director.holdCredits);
  if (director && !director.local && writesScenes) {
    parts.push(typeof director.sceneCredits === 'number' ? director.sceneCredits * shots : null);
  }
  const priced = parts.filter((part): part is number => part !== null);
  if (priced.length === 0) return null;
  return { credits: priced.reduce((sum, part) => sum + part, 0), partial: priced.length < parts.length };
}

export type DirectEstimate = {
  estimate: { credits: number; partial: boolean } | null;
  /** Steps with no usable model for this account; a step set to local is never listed. */
  unavailable: ReadonlySet<DirectorOptionalStep>;
};

export function directEstimate(
  pricing: DirectPricing,
  plan: DirectShotPlan,
  steps: DirectorSteps,
  modes?: DirectStepModes,
  writesScenes = false
): DirectEstimate {
  const videoModel = pricing.videoModelIds ? pickDirectVideoModel(pricing.videoModelIds) : undefined;
  const musicModel = pricing.musicModelIds ? pickDirectMusicModel(pricing.musicModelIds, plan.seconds) : undefined;
  const unavailable = new Set<DirectorOptionalStep>();
  if (pricing.videoModelIds && !videoModel && !runsLocally(modes, 'clips')) unavailable.add('clips');
  if (pricing.musicModelIds && !musicModel && !runsLocally(modes, 'music')) unavailable.add('music');
  return {
    unavailable,
    estimate: estimateDirectCredits({
      plan,
      steps,
      imageCredits: pricing.imageCredits,
      videoModel,
      musicModel,
      modes,
      ...(pricing.director ? { director: pricing.director } : {}),
      writesScenes,
    }),
  };
}

export type DirectBalanceWarning = {
  kind: 'below-director-estimate' | 'may-run-out';
  balance: number;
  needed: number;
} | null;

/**
 * Compare the payer's balance with the estimated first director request and the combined estimate.
 * The server determines the actual hold from the request. An unknown balance produces no warning.
 */
export function directBalanceWarning(
  balance: number | null,
  estimate: { credits: number } | null,
  director?: DirectorPricing
): DirectBalanceWarning {
  if (balance === null) return null;
  const start = director && !director.local ? (director.holdCredits ?? 0) : 0;
  if (start > 0 && balance < start) return { kind: 'below-director-estimate', balance, needed: start };
  if (estimate && balance < estimate.credits) {
    return { kind: 'may-run-out', balance, needed: Math.round(estimate.credits) };
  }
  return null;
}

export const formatDirectCredits = (credits: number): string => Math.round(credits).toLocaleString('en-US');
