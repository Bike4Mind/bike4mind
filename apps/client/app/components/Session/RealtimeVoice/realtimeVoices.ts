import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface RealtimeVoiceOption {
  /** The provider's voice id; null is the voice the agent is set up with. */
  id: string | null;
  name: string;
  description: string;
  /** oklch hue of the card's tint. */
  hue: number;
  sampleUrl?: string;
}

const SAMPLES = 'https://storage.googleapis.com/eleven-public-prod/premade/voices';

// Stock ElevenLabs voices, which every workspace has. A call takes one only when the agent allows
// the voice override (see server/voice/realtimeVoiceAgent.ts).
export const REALTIME_VOICES: readonly RealtimeVoiceOption[] = [
  { id: null, name: 'Default', description: 'The standard voice', hue: 252 },
  {
    id: 'EXAVITQu4vr4xnSDxMaL',
    name: 'Sarah',
    description: 'Reassuring, confident',
    hue: 45,
    sampleUrl: `${SAMPLES}/EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3`,
  },
  {
    id: 'SAz9YHcvj6GT2YYXdXww',
    name: 'River',
    description: 'Relaxed, neutral',
    hue: 230,
    sampleUrl: `${SAMPLES}/SAz9YHcvj6GT2YYXdXww/e6c95f0b-2227-491a-b3d7-2249240decb7.mp3`,
  },
  {
    id: 'bIHbv24MWmeRgasZH58o',
    name: 'Will',
    description: 'Easygoing optimist',
    hue: 170,
    sampleUrl: `${SAMPLES}/bIHbv24MWmeRgasZH58o/8caf8f3d-ad29-4980-af41-53f20c72d7a4.mp3`,
  },
  {
    id: 'cgSgspJ2msm6clMCkdW9',
    name: 'Jessica',
    description: 'Playful, bright',
    hue: 90,
    sampleUrl: `${SAMPLES}/cgSgspJ2msm6clMCkdW9/56a97bf8-b69b-448f-846c-c3a11683d45a.mp3`,
  },
  {
    id: 'pqHfZKP75CvOlQylNhV4',
    name: 'Bill',
    description: 'Wise, balanced',
    hue: 290,
    sampleUrl: `${SAMPLES}/pqHfZKP75CvOlQylNhV4/d782b3ff-84ba-4029-848c-acf01285524d.mp3`,
  },
];

interface VoicePreference {
  voiceId: string | null;
  setVoiceId: (voiceId: string | null) => void;
}

export const useRealtimeVoicePreference = create<VoicePreference>()(
  persist(set => ({ voiceId: null, setVoiceId: voiceId => set({ voiceId }) }), { name: 'realtime-voice-preference' })
);

/** The chosen voice while it is still on the list; null means the agent's own. */
export function getPreferredVoiceId(): string | null {
  const { voiceId } = useRealtimeVoicePreference.getState();
  return REALTIME_VOICES.some(voice => voice.id === voiceId) ? voiceId : null;
}
