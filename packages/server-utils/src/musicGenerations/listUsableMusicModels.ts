import {
  musicModelProfile,
  isMusicModelEnabled,
  usdToCredits,
  MUSIC_MODEL_CATALOG,
  MUSIC_MODEL_IDS,
  type MusicModelCapabilities,
  type MusicModelId,
  type MusicProviderId,
  type PublicMusicModel,
} from '@bike4mind/common';
import { isUsableApiKey } from '@bike4mind/services/generationJobs/apiKey';
import type { MusicJobDeps } from '@bike4mind/services/musicJobs';
import { isMediaModelAdmitted, type MediaModelCaller } from '../billing/assertMediaModelAdmission';

export type MusicModelAvailabilityDeps = Pick<MusicJobDeps, 'providers' | 'getSettings' | 'resolveApiKey'>;

const toPublicDuration = (duration: MusicModelCapabilities['duration']): PublicMusicModel['duration'] =>
  duration.control === 'fixed'
    ? { control: 'fixed', seconds: duration.seconds }
    : { control: duration.control, min: duration.min, max: duration.max, default: duration.default };

export const toPublicMusicModel = (id: MusicModelId): PublicMusicModel => {
  const caps = MUSIC_MODEL_CATALOG[id];
  const profile = musicModelProfile(id);
  return {
    id,
    object: 'music_model',
    display_name: caps.displayName,
    provider: caps.provider,
    provider_label: profile.providerLabel,
    blurb: profile.blurb,
    vocals: caps.vocals,
    lyrics: caps.lyrics ? { max_chars: caps.lyrics.maxChars, max_line_chars: caps.lyrics.maxLineChars ?? null } : null,
    duration: toPublicDuration(caps.duration),
    output_formats: [...caps.outputFormats],
    typical_render_seconds: caps.typicalRenderSeconds,
    pricing: { unit: caps.pricing.unit, credits: usdToCredits(caps.pricing.usd) },
    preview: caps.preview,
    deprecation_date: caps.deprecationDate ?? null,
  };
};

/** As listUsableVideoModels: also limited to the models the caller's model access rules admit. */
export async function listUsableMusicModels(
  userId: string,
  deps: MusicModelAvailabilityDeps,
  caller: MediaModelCaller = {}
): Promise<PublicMusicModel[]> {
  const settings = await deps.getSettings();
  const keys = new Map<MusicProviderId, Promise<boolean>>();
  const usable: PublicMusicModel[] = [];
  for (const id of MUSIC_MODEL_IDS) {
    const { provider } = MUSIC_MODEL_CATALOG[id];
    if (!isMusicModelEnabled(id, settings.musicGeneration) || !deps.providers.get(provider)) continue;
    if (!keys.has(provider)) keys.set(provider, deps.resolveApiKey(provider, userId).then(isUsableApiKey));
    if (!(await keys.get(provider))) continue;
    if (
      await isMediaModelAdmitted(userId, id, caller.adminRoleWithheld, caller.organizationId, undefined, {
        feature: 'music',
      })
    ) {
      usable.push(toPublicMusicModel(id));
    }
  }
  return usable;
}
