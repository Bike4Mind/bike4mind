import { IMAGE_MODEL_CATALOG, usdToCredits } from '@bike4mind/common';
import { estimateImageUsd, resolveBilledImageQuality } from '@bike4mind/services/imageCost';
import type { DirectPricing } from '@shared/directSteps';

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
  },
  warn: (line: string) => void = () => undefined
): Promise<DirectPricing> {
  const missing =
    (kind: string) =>
    (error: unknown): null => {
      warn(`DIRECT: could not list the ${kind} models for the estimate: ${String(error)}`);
      return null;
    };
  const [images, videos, music] = await Promise.all([
    sources.imageModels().catch(missing('image')),
    sources.videoModels().catch(missing('video')),
    sources.musicModels().catch(missing('music')),
  ]);
  return {
    imageCredits: images ? oneImageCredits(images) : null,
    videoModelIds: videos ? videos.map(model => model.id) : null,
    musicModelIds: music ? music.map(model => model.id) : null,
  };
}
