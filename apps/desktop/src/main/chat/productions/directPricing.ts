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

export async function readDirectPricing(sources: {
  imageModels(): Promise<string[]>;
  videoModels(): Promise<{ id: string }[]>;
  musicModels(): Promise<{ id: string }[]>;
}): Promise<DirectPricing> {
  const [images, videos, music] = await Promise.all([
    sources.imageModels().catch(() => null),
    sources.videoModels().catch(() => null),
    sources.musicModels().catch(() => null),
  ]);
  return {
    imageCredits: images ? oneImageCredits(images) : null,
    videoModelIds: videos ? videos.map(model => model.id) : null,
    musicModelIds: music ? music.map(model => model.id) : null,
  };
}
