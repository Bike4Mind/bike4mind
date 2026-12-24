import {
  videoModelProfile,
  isVideoModelEnabled,
  usdToCredits,
  VIDEO_INPUT_ROLES,
  VIDEO_MODEL_CATALOG,
  VIDEO_MODEL_IDS,
  type VideoModel,
  type VideoModelId,
  type VideoProviderId,
} from '@bike4mind/common';
import { isUsableApiKey } from '@bike4mind/services/generationJobs/apiKey';
import type { VideoJobDeps } from '@bike4mind/services/videoJobs';
import { isMediaModelAdmitted, type MediaModelCaller } from '../billing/assertMediaModelAdmission';

export type VideoModelAvailabilityDeps = Pick<VideoJobDeps, 'providers' | 'getSettings' | 'resolveApiKey'>;

export const hasUsableKey = async (
  providerId: VideoProviderId,
  userId: string,
  deps: Pick<VideoJobDeps, 'resolveApiKey'>
): Promise<boolean> => isUsableApiKey(await deps.resolveApiKey(providerId, userId));

export const toPublicVideoModel = (id: VideoModelId): VideoModel => {
  const caps = VIDEO_MODEL_CATALOG[id];
  const profile = videoModelProfile(id);
  const { duration, pricing } = caps;
  return {
    id,
    object: 'video_model',
    display_name: caps.displayName,
    provider: caps.provider,
    provider_label: profile.providerLabel,
    blurb: profile.blurb,
    modes: [...caps.modes],
    input_roles: VIDEO_INPUT_ROLES.flatMap(role => {
      const accepted = caps.inputs[role];
      return accepted ? [{ role, max: accepted.max }] : [];
    }),
    duration:
      duration.kind === 'range'
        ? { kind: 'range', min: duration.min, max: duration.max, step: duration.step }
        : { kind: 'discrete', values: [...duration.values] },
    aspect_ratios: [...caps.aspectRatios],
    resolutions: [...caps.resolutions],
    defaults: {
      duration_seconds: caps.defaults.durationSeconds,
      aspect_ratio: caps.defaults.aspectRatio,
      resolution: caps.defaults.resolution,
    },
    audio: caps.audio,
    keyframes: caps.keyframes ?? null,
    draft: caps.draft
      ? { resolutions: [...caps.draft.resolutions], credits_per_second: usdToCredits(caps.draft.usdPerSecond) }
      : null,
    credits_per_second:
      pricing.unit === 'per_second'
        ? Object.fromEntries(
            Object.entries(pricing.usdByResolution).flatMap(([resolution, usd]) =>
              usd === undefined ? [] : [[resolution, usdToCredits(usd)]]
            )
          )
        : null,
    deprecation_date: caps.deprecationDate ?? null,
  };
};

/**
 * Enabled by admin settings, registered in this deployment, backed by a key this caller can use, and admitted by
 * the caller's model access rules (the rule createVideoJob asserts), so a model listed here is one a job can use.
 */
export async function listUsableVideoModels(
  userId: string,
  deps: VideoModelAvailabilityDeps,
  caller: MediaModelCaller = {}
): Promise<VideoModel[]> {
  const settings = await deps.getSettings();
  const keys = new Map<VideoProviderId, Promise<boolean>>();
  const usable: VideoModel[] = [];
  for (const id of VIDEO_MODEL_IDS) {
    const { provider } = VIDEO_MODEL_CATALOG[id];
    if (!isVideoModelEnabled(id, settings.videoGeneration) || !deps.providers.get(provider)) continue;
    if (!keys.has(provider)) keys.set(provider, hasUsableKey(provider, userId, deps));
    if (!(await keys.get(provider))) continue;
    if (
      await isMediaModelAdmitted(userId, id, caller.adminRoleWithheld, caller.organizationId, undefined, {
        feature: 'video',
      })
    ) {
      usable.push(toPublicVideoModel(id));
    }
  }
  return usable;
}
