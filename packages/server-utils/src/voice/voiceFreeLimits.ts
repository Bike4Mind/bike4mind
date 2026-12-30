import { getSettingsValue } from '@bike4mind/utils/settings';
import type { VoiceCallLimits } from './voiceCallCapacity';

/** The settings `resolveVoiceFreeLimits` reads. */
export const VOICE_LIMIT_SETTINGS = [
  'voicePlatformMaxConcurrentCalls',
  'voicePaidReservedCalls',
  'freeTierDailyVoiceMinutes',
  'freeTierFeatureAccess',
] as const;

/**
 * What free accounts may use of ElevenLabs voice calls: the voiceConversation rule, and for each field it
 * leaves out, the setting that field replaced.
 */
export function resolveVoiceFreeLimits(settings: Record<string, string>): {
  /** Minutes per UTC day; 0 is no limit. */
  dailyMinutes: number;
  calls: VoiceCallLimits;
} {
  const rule = getSettingsValue('freeTierFeatureAccess', settings)?.voiceConversation;
  // The numeric schemas prefault to their defaults; `?? 0` only narrows the type.
  const maxConcurrentCalls = getSettingsValue('voicePlatformMaxConcurrentCalls', settings) ?? 0;
  const paidReserved = getSettingsValue('voicePaidReservedCalls', settings) ?? 0;
  return {
    dailyMinutes: rule?.dailyLimit ?? getSettingsValue('freeTierDailyVoiceMinutes', settings) ?? 0,
    calls: {
      maxConcurrentCalls,
      freeMaxConcurrentCalls: rule?.maxConcurrent ?? Math.max(0, maxConcurrentCalls - paidReserved),
    },
  };
}
