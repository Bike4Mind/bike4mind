import {
  IMAGE_MODEL_CATALOG,
  ModelBackend,
  reservationOutputTokens,
  resolveAppliedRates,
  usdToCredits,
} from '@bike4mind/common';
import { estimateImageUsd, resolveBilledImageQuality } from '@bike4mind/services/imageCost';
import { isLocalModel, type ChatModelOption } from '@shared/chat';
import type { DirectorPricing, DirectPricing } from '@shared/directSteps';

/**
 * A deliberately generous allowance for one director request's input: the system prompt with the director
 * context, the production tool schemas and the brief. Over-estimating keeps the dialog from promising less
 * than the server's pre-flight hold (executeCompletion in b4m-core/services/src/cliCompletions.ts).
 */
export const DIRECTOR_INPUT_TOKENS = 64_000;
// The server's output budget when no max_tokens is sent (DEFAULT_OUTPUT_MAX_TOKENS in b4m-core/utils).
const SERVER_DEFAULT_OUTPUT_TOKENS = 4096;

/**
 * What studying a linked project and writing one scene adds per shot, over all its requests. Input is in full-price
 * tokens: most of what those requests resend is read from the prompt cache at a fraction of the price.
 */
const SCENE_INPUT_TOKENS = 60_000;
const SCENE_OUTPUT_TOKENS = 12_000;
/** What each further aspect ratio adds to that: its own layout rules, and a sheet of frames per attempt. */
const SCENE_RATIO_INPUT_TOKENS = 6_000;
const SCENE_RATIO_OUTPUT_TOKENS = 2_500;

const BACKENDS: ReadonlySet<string> = new Set(Object.values(ModelBackend));

function directorRates(model: ChatModelOption) {
  if (!model.pricing || !model.backend || !BACKENDS.has(model.backend)) return null;
  return resolveAppliedRates(
    { pricing: model.pricing, backend: model.backend as ModelBackend, offPeak: model.offPeak },
    DIRECTOR_INPUT_TOKENS
  );
}

/** Rough credits one shot's scene adds on `model`; null when the model is unpriced. */
export function directorSceneCredits(model: ChatModelOption): number | null {
  const rates = directorRates(model);
  const usd = rates ? rates.input * SCENE_INPUT_TOKENS + rates.output * SCENE_OUTPUT_TOKENS : 0;
  return usd > 0 ? usdToCredits(usd) : null;
}

/** Rough credits each aspect ratio after the first adds to one shot's scene; null when the model is unpriced. */
export function directorSceneRatioCredits(model: ChatModelOption): number | null {
  const rates = directorRates(model);
  const usd = rates ? rates.input * SCENE_RATIO_INPUT_TOKENS + rates.output * SCENE_RATIO_OUTPUT_TOKENS : 0;
  return usd > 0 ? usdToCredits(usd) : null;
}

/** The pricing with `sceneCredits` covering every aspect ratio the production is made in. */
export function withSceneRatios(pricing: DirectPricing, ratioCount: number): DirectPricing {
  const { director } = pricing;
  if (!director || typeof director.sceneCredits !== 'number') return pricing;
  const extra = (director.sceneRatioCredits ?? 0) * Math.max(0, ratioCount - 1);
  return { ...pricing, director: { ...director, sceneCredits: director.sceneCredits + extra } };
}

/**
 * Credits the server holds before one director request on `model`, mirroring its pre-flight: input at
 * DIRECTOR_INPUT_TOKENS, output at the max_tokens Desktop sends (the catalog ceiling) capped by
 * reservationOutputTokens, at the list rate. Null when the model is unpriced.
 */
export function directorHoldCredits(model: ChatModelOption): number | null {
  const sent = model.maxOutputTokens ?? SERVER_DEFAULT_OUTPUT_TOKENS;
  // No output control can mean a model that reasons inside its budget (modelControls.ts), so assume the larger cap.
  const outputControl = model.controls?.maxOutputTokens;
  const reasons = !outputControl || outputControl.includesThinking === true || model.supportsReasoningEffort === true;
  const output = Math.min(sent, reservationOutputTokens(sent, reasons));
  const rates = directorRates(model);
  if (!rates) return null;
  const usd = rates.input * DIRECTOR_INPUT_TOKENS + rates.output * output;
  return usd > 0 ? usdToCredits(usd) : null;
}

export function directorPricing(id: string, option: ChatModelOption | undefined): DirectorPricing {
  const local = isLocalModel(id);
  return {
    model: option?.name ?? id,
    local,
    holdCredits: local ? 0 : option ? directorHoldCredits(option) : null,
    sceneCredits: local ? 0 : option ? directorSceneCredits(option) : null,
    sceneRatioCredits: local ? 0 : option ? directorSceneRatioCredits(option) : null,
  };
}

/** One key frame at the first image model the account has, priced as Studio prices an image. */
export function oneImageCredits(ids: readonly string[]): number | null {
  const model = ids.find(id => Object.hasOwn(IMAGE_MODEL_CATALOG, id));
  if (!model) return null;
  try {
    const input = {
      model,
      quality: resolveBilledImageQuality(model, undefined),
      inputImageCount: 0,
    } as Parameters<typeof estimateImageUsd>[2];
    return usdToCredits(estimateImageUsd(model, 1, input));
  } catch {
    return null;
  }
}

export async function readDirectPricing(
  sources: {
    imageModels(): Promise<string[]>;
    videoModels(): Promise<{ id: string }[]>;
    musicModels(): Promise<{ id: string }[]>;
    /** The model a new directed session starts on, with its catalog entry; null when there is none. */
    directorModel?(): Promise<{ id: string; option?: ChatModelOption } | null>;
  },
  warn: (line: string) => void = () => undefined
): Promise<DirectPricing> {
  const missing =
    (kind: string) =>
    (error: unknown): null => {
      warn(`DIRECT: could not list the ${kind} models for the estimate: ${String(error)}`);
      return null;
    };
  const [images, videos, music, director] = await Promise.all([
    sources.imageModels().catch(missing('image')),
    sources.videoModels().catch(missing('video')),
    sources.musicModels().catch(missing('music')),
    sources.directorModel ? sources.directorModel().catch(missing('chat')) : null,
  ]);
  return {
    imageCredits: images ? oneImageCredits(images) : null,
    videoModelIds: videos ? videos.map(model => model.id) : null,
    musicModelIds: music ? music.map(model => model.id) : null,
    ...(director ? { director: directorPricing(director.id, director.option) } : {}),
  };
}
