import { studioClipCropFor, type StudioOutputAspectRatio, type StudioVideoClip } from '@bike4mind/common';

export type ByAspectRatio<T> = Partial<Record<StudioOutputAspectRatio, T>>;

/** The kept files holding one local clip laid out for each aspect ratio, the clip's own file included. */
export type ClipVariants = ByAspectRatio<string>;

/**
 * The variant a clip shows in one output, for the preview and the local export alike; undefined for the clip's own
 * file. A crop was drawn on the clip's own file, so it wins over a variant.
 */
export const clipVariantFor = <T>(
  clip: Pick<StudioVideoClip, 'fit' | 'crop'>,
  aspectRatio: StudioOutputAspectRatio,
  variants: ByAspectRatio<T> | undefined
): T | undefined => (studioClipCropFor(clip, aspectRatio) ? undefined : variants?.[aspectRatio]);
