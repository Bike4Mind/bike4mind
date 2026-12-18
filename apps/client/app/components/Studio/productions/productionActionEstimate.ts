import {
  DEFAULT_TTS_PROVIDER,
  MUSIC_MODEL_CATALOG,
  MusicModelIdSchema,
  PRODUCTION_ACTION_SFX_MAX,
  PRODUCTION_ACTION_SFX_MAX_SECONDS,
  PRODUCTION_ACTION_TAKES,
  TTS_DEFAULT_MODEL,
  VIDEO_MODEL_CATALOG,
  VideoModelIdSchema,
  estimateMusicCostCredits,
  estimateSoundCreditCost,
  estimateTtsCreditCost,
  estimateVideoCostCredits,
  type MusicModelId,
  type ProductionAction,
  type PublicImageModel,
  type StudioShot,
  type VideoModelCapabilities,
  type VideoModelId,
} from '@bike4mind/common';

/**
 * The credits a one-click action spends, priced with the estimators the server holds credits with. The model picks
 * and lengths mirror the production tools (production/jobs.ts and layout.ts in @bike4mind/services); keep in sync.
 */

// DEFAULT_SHOT_DURATION_MS in production/layout.ts.
const DEFAULT_SHOT_MS = 4000;

export type ActionPrices = {
  /** Credits for one key-frame image; null when it cannot be priced. */
  imageCredits: number | null;
  /** No product image to reference, so a Regenerate first makes one product look (production/productLook.ts). */
  needsProductLook?: boolean;
  videoModelIds?: readonly string[];
  musicModelIds?: readonly string[];
  /** The production's first output aspect ratio, which clips are framed for (primaryAspectRatio in production/shared.ts). */
  aspectRatio?: string;
};

const parseIds = <T>(ids: readonly string[], parse: (id: string) => T | undefined): T[] =>
  ids.flatMap(id => {
    const parsed = parse(id);
    return parsed === undefined ? [] : [parsed];
  });

/**
 * Credits for one take on the model the server shoots with: the first usable model that takes a reference image, in
 * the ranked order /api/v1/image-models and productionActionConfig.ts share.
 */
export const actionImageCredits = (
  models: readonly Pick<PublicImageModel, 'modes' | 'credits_per_image'>[]
): number | null =>
  models.find(model => model.modes.generate?.input_roles.some(input => input.role === 'reference' && input.max > 0))
    ?.credits_per_image ?? null;

export const pickActionVideoModel = (ids: readonly string[]): VideoModelId | undefined => {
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

export const pickActionMusicModel = (ids: readonly string[], seconds: number): MusicModelId | undefined => {
  const usable = parseIds(ids, id => MusicModelIdSchema.safeParse(id).data);
  const fits = (id: MusicModelId) => musicRange(id).max >= seconds;
  const pick = (list: MusicModelId[]) =>
    list.find(id => fits(id) && MUSIC_MODEL_CATALOG[id].duration.control === 'exact') ?? list.find(fits) ?? list[0];
  const isStub = (id: MusicModelId) => MUSIC_MODEL_CATALOG[id].provider === 'test';
  return pick(usable.filter(id => !isStub(id))) ?? pick(usable.filter(isStub));
};

const shotMs = (shot: StudioShot): number => shot.durationMs ?? DEFAULT_SHOT_MS;

const clipSeconds = (caps: VideoModelCapabilities, ms: number): number => {
  const wanted = Math.ceil(ms / 1000);
  const { duration } = caps;
  if (duration.kind === 'discrete') {
    return duration.values.find(value => value >= wanted) ?? Math.max(...duration.values);
  }
  const stepped = duration.min + Math.ceil((wanted - duration.min) / duration.step) * duration.step;
  return Math.min(Math.max(stepped, duration.min), duration.max);
};

// As submitShotClip in production/jobs.ts: the production's ratio when the model offers it, else the model default.
const clipCredits = (model: VideoModelId, ms: number, wantedRatio: string | undefined): number | null => {
  const caps = VIDEO_MODEL_CATALOG[model];
  const aspectRatio = caps.aspectRatios.find(ratio => ratio === wantedRatio) ?? caps.defaults.aspectRatio;
  try {
    return estimateVideoCostCredits(caps, {
      model,
      mode: 'image_to_video',
      prompt: 'shot',
      durationSeconds: clipSeconds(caps, ms),
      aspectRatio,
      resolution: caps.defaults.resolution,
    });
  } catch {
    return null;
  }
};

/** Null when the action cannot be priced (no usable model, or nothing to make). */
export function estimateActionCredits(
  action: ProductionAction,
  shots: readonly StudioShot[],
  prices: ActionPrices
): number | null {
  switch (action.kind) {
    case 'regenerate_shot':
      return prices.imageCredits === null
        ? null
        : prices.imageCredits * (PRODUCTION_ACTION_TAKES + (prices.needsProductLook ? 1 : 0));
    case 'animate_shot': {
      const shot = shots.find(candidate => candidate.id === action.shotId);
      const model = prices.videoModelIds && pickActionVideoModel(prices.videoModelIds);
      return shot && model ? clipCredits(model, shotMs(shot), prices.aspectRatio ?? '16:9') : null;
    }
    case 'regenerate_voiceover': {
      const chars = shots.reduce((sum, shot) => sum + (shot.voiceLine?.length ?? 0), 0);
      if (chars === 0) return null;
      return estimateTtsCreditCost(DEFAULT_TTS_PROVIDER, TTS_DEFAULT_MODEL[DEFAULT_TTS_PROVIDER], chars);
    }
    case 'change_music': {
      const seconds = shots.reduce((sum, shot) => sum + shotMs(shot), 0) / 1000;
      const model = prices.musicModelIds && pickActionMusicModel(prices.musicModelIds, seconds);
      if (!model || seconds === 0) return null;
      const { min, max } = musicRange(model);
      return estimateMusicCostCredits(MUSIC_MODEL_CATALOG[model], {
        durationSeconds: Math.min(Math.max(Math.ceil(seconds), min), max),
      });
    }
    case 'add_sound_effects':
      if (shots.length === 0) return null;
      return shots.slice(0, PRODUCTION_ACTION_SFX_MAX).reduce(
        (sum, shot) =>
          sum +
          estimateSoundCreditCost('elevenlabs', {
            durationSeconds: Math.min(PRODUCTION_ACTION_SFX_MAX_SECONDS, shotMs(shot) / 1000),
          }),
        0
      );
  }
}
