import { create } from 'zustand';
import {
  buildRealtimeVoiceOptions,
  DEFAULT_REALTIME_VOICES_SETTING,
  type RealtimeVoiceOption,
} from '@bike4mind/common';

export type { RealtimeVoiceOption };

/** The list before the server's arrives, and when the setting was never saved. */
export const DEFAULT_REALTIME_VOICES: readonly RealtimeVoiceOption[] = buildRealtimeVoiceOptions(
  DEFAULT_REALTIME_VOICES_SETTING
);

interface OfferedVoices {
  voices: readonly RealtimeVoiceOption[];
  setVoices: (voices: readonly RealtimeVoiceOption[]) => void;
}

/** The voices on offer, written by useRealtimeVoices from GET /api/voice/realtime/voices. */
export const useOfferedRealtimeVoices = create<OfferedVoices>()(set => ({
  voices: DEFAULT_REALTIME_VOICES,
  setVoices: voices => set({ voices }),
}));

/** For readers outside React, such as the call store. */
export const getRealtimeVoices = (): readonly RealtimeVoiceOption[] => useOfferedRealtimeVoices.getState().voices;

interface VoicePreference {
  voiceId: string | null;
  setVoiceId: (voiceId: string | null) => void;
}

export const useRealtimeVoicePreference = create<VoicePreference>()(set => ({
  voiceId: null,
  setVoiceId: voiceId => set({ voiceId }),
}));

/** The chosen voice while it is still on the list; null means the agent's own. */
export function getPreferredVoiceId(voices: readonly RealtimeVoiceOption[] = getRealtimeVoices()): string | null {
  const { voiceId } = useRealtimeVoicePreference.getState();
  return voices.some(voice => voice.id === voiceId) ? voiceId : null;
}

/** The user's saved voice while it is still on the list; null means the agent's own. */
export function resolveSavedVoiceId(
  saved: string | null | undefined,
  voices: readonly RealtimeVoiceOption[] = getRealtimeVoices()
): string | null {
  return voices.some(voice => voice.id === saved) ? (saved ?? null) : null;
}

/**
 * Whether a live call can move to `voiceId` without hanging up. Text the agent leaves untagged keeps
 * the voice the call started with; any other voice needs its label among the agent's supported voices.
 */
export function canSwitchMidCall(
  voiceId: string | null,
  startVoiceId: string | null,
  liveVoiceLabels: readonly string[],
  voices: readonly RealtimeVoiceOption[] = getRealtimeVoices()
): boolean {
  if (voiceId === startVoiceId) return true;
  const voice = voices.find(option => option.id === voiceId);
  return !!voice && liveVoiceLabels.includes(voice.label);
}

/** What the agent is told when the caller moves the live call to `voice`. */
export function voiceSwitchNote(voice: RealtimeVoiceOption, startVoiceId: string | null): string {
  if (voice.id === startVoiceId) {
    return 'The caller switched your voice back to the one this call started with. From your next reply on, use no voice tags. This replaces any earlier voice switch.';
  }
  // Without the middle sentence the agent leaves its primary voice's label untagged, taking it for its own.
  return `The caller switched your voice to ${voice.label}. In this call your untagged speech plays in a different voice, even if ${voice.label} is your usual one. From your next reply on, wrap everything you say in <${voice.label}></${voice.label}> tags, until the caller switches again. This replaces any earlier voice switch.`;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let tagPattern: { voices: readonly RealtimeVoiceOption[]; pattern: RegExp } | null = null;

// Rebuilt only when the list itself changes; labels are admin-set, so they are escaped.
function voiceTagPattern(voices: readonly RealtimeVoiceOption[]): RegExp {
  if (tagPattern?.voices !== voices) {
    const labels = voices.map(voice => escapeRegExp(voice.label)).join('|');
    tagPattern = { voices, pattern: new RegExp(`</?(?:${labels})>`, 'g') };
  }
  return tagPattern.pattern;
}

/** Drops the tags the agent wraps a reply in to say it in another voice. */
export function stripVoiceTags(text: string, voices: readonly RealtimeVoiceOption[] = getRealtimeVoices()): string {
  return text.replace(voiceTagPattern(voices), '').trim();
}

/** Whether an agent reply, tags and all, came out in a voice other than `voiceId`, the one the call should speak with. */
export function missesVoice(
  reply: string,
  voiceId: string | null,
  startVoiceId: string | null,
  voices: readonly RealtimeVoiceOption[] = getRealtimeVoices()
): boolean {
  if (voiceId === startVoiceId) return new RegExp(voiceTagPattern(voices).source).test(reply);
  const voice = voices.find(option => option.id === voiceId);
  return !!voice && !reply.includes(`<${voice.label}>`);
}
