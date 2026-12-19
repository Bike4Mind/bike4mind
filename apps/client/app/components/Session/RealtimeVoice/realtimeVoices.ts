import { create } from 'zustand';

export interface RealtimeVoiceOption {
  /** The provider's voice id; null is the voice the agent is set up with. */
  id: string | null;
  name: string;
  /**
   * The voice's label among the agent's supported voices in ElevenLabs (Voices > character voices);
   * a live call moves to the voice by this label.
   */
  label: string;
  description: string;
  /** oklch hue of the card's tint. */
  hue: number;
  sampleUrl?: string;
}

const SAMPLES = 'https://storage.googleapis.com/eleven-public-prod/premade/voices';

// Stock ElevenLabs voices, which every workspace has. A call takes one only when the agent allows
// the voice override (see server/voice/realtimeVoiceAgent.ts).
export const REALTIME_VOICES: readonly RealtimeVoiceOption[] = [
  { id: null, name: 'Default', label: 'Roger', description: 'The standard voice', hue: 252 },
  {
    id: 'EXAVITQu4vr4xnSDxMaL',
    name: 'Sarah',
    label: 'Sarah',
    description: 'Reassuring, confident',
    hue: 45,
    sampleUrl: `${SAMPLES}/EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3`,
  },
  {
    id: 'bIHbv24MWmeRgasZH58o',
    name: 'Will',
    label: 'Will',
    description: 'Easygoing optimist',
    hue: 170,
    sampleUrl: `${SAMPLES}/bIHbv24MWmeRgasZH58o/8caf8f3d-ad29-4980-af41-53f20c72d7a4.mp3`,
  },
  {
    id: 'cgSgspJ2msm6clMCkdW9',
    name: 'Jessica',
    label: 'Jessica',
    description: 'Playful, bright',
    hue: 90,
    sampleUrl: `${SAMPLES}/cgSgspJ2msm6clMCkdW9/56a97bf8-b69b-448f-846c-c3a11683d45a.mp3`,
  },
];

interface VoicePreference {
  voiceId: string | null;
  setVoiceId: (voiceId: string | null) => void;
}

export const useRealtimeVoicePreference = create<VoicePreference>()(set => ({
  voiceId: null,
  setVoiceId: voiceId => set({ voiceId }),
}));

/** The chosen voice while it is still on the list; null means the agent's own. */
export function getPreferredVoiceId(): string | null {
  const { voiceId } = useRealtimeVoicePreference.getState();
  return REALTIME_VOICES.some(voice => voice.id === voiceId) ? voiceId : null;
}

/** The user's saved voice while it is still on the list; null means the agent's own. */
export function resolveSavedVoiceId(saved: string | null | undefined): string | null {
  return REALTIME_VOICES.some(voice => voice.id === saved) ? (saved ?? null) : null;
}

/**
 * Whether a live call can move to `voiceId` without hanging up. Text the agent leaves untagged keeps
 * the voice the call started with; any other voice needs its label among the agent's supported voices.
 */
export function canSwitchMidCall(
  voiceId: string | null,
  startVoiceId: string | null,
  liveVoiceLabels: readonly string[]
): boolean {
  if (voiceId === startVoiceId) return true;
  const voice = REALTIME_VOICES.find(option => option.id === voiceId);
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

const VOICE_TAG = new RegExp(`</?(?:${REALTIME_VOICES.map(voice => voice.label).join('|')})>`, 'g');

/** Drops the tags the agent wraps a reply in to say it in another voice. */
export function stripVoiceTags(text: string): string {
  return text.replace(VOICE_TAG, '').trim();
}

/** Whether an agent reply, tags and all, came out in a voice other than `voiceId`, the one the call should speak with. */
export function missesVoice(reply: string, voiceId: string | null, startVoiceId: string | null): boolean {
  if (voiceId === startVoiceId) return new RegExp(VOICE_TAG.source).test(reply);
  const voice = REALTIME_VOICES.find(option => option.id === voiceId);
  return !!voice && !reply.includes(`<${voice.label}>`);
}
