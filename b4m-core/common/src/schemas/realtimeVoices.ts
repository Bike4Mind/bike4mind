import { z } from 'zod';

/** A voice a live call offers; what GET /api/voice/realtime/voices returns and the call screens render. */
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

export const REALTIME_VOICES_MAX = 24;
const SAMPLE_URL_MAX_LENGTH = 2048;
/** Tint of the agent's own voice, which the setting does not carry. */
export const DEFAULT_REALTIME_VOICE_HUE = 252;

// Hosts the app CSP admits in both media-src and connect-src on every deploy (apps/client/proxy.ts); keep in sync.
const SAMPLE_HOST_SUFFIXES = ['.googleapis.com', '.elevenlabs.io', '.amazonaws.com', '.cloudfront.net'];

export const REALTIME_VOICE_SAMPLE_URL_HINT =
  'An https URL on googleapis.com, elevenlabs.io, amazonaws.com or cloudfront.net, the hosts the app plays audio from';

export function isAllowedRealtimeVoiceSampleUrl(url: string): boolean {
  if (url.length > SAMPLE_URL_MAX_LENGTH) return false;
  try {
    const { protocol, hostname, port } = new URL(url);
    // The CSP source matches the default port only, so a non-default one would never load.
    return protocol === 'https:' && port === '' && SAMPLE_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix));
  } catch {
    return false;
  }
}

const SampleUrlSchema = z.string().refine(isAllowedRealtimeVoiceSampleUrl, REALTIME_VOICE_SAMPLE_URL_HINT);

// Messages are shown beside the admin form's fields (app/components/admin/RealtimeVoicesSetting.tsx).
const requiredText = (max: number) => z.string().min(1, 'Required').max(max, `At most ${max} characters`);
const DescriptionSchema = z.string().max(80, 'At most 80 characters');

export const RealtimeDefaultVoiceSchema = z.object({
  label: requiredText(40),
  description: DescriptionSchema,
  sampleUrl: SampleUrlSchema.optional(),
});

export const RealtimeVoiceEntrySchema = z.object({
  id: requiredText(64),
  name: requiredText(40),
  label: requiredText(40),
  description: DescriptionSchema,
  hue: z.number().min(0, 'From 0 to 360').max(360, 'From 0 to 360'),
  sampleUrl: SampleUrlSchema.optional(),
  enabled: z.boolean(),
});

/** The `voiceRealtimeVoices` admin setting: the agent's own voice, then the voices a call may move to. */
export const RealtimeVoicesSettingSchema = z
  .object({
    defaultVoice: RealtimeDefaultVoiceSchema,
    voices: z.array(RealtimeVoiceEntrySchema).max(REALTIME_VOICES_MAX, `At most ${REALTIME_VOICES_MAX} voices`),
  })
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    // A label is the tag a live call speaks in, so two voices cannot share one in any letter case.
    const labels = new Set([value.defaultVoice.label.toLowerCase()]);
    value.voices.forEach((voice, index) => {
      if (ids.has(voice.id)) {
        ctx.addIssue({ code: 'custom', path: ['voices', index, 'id'], message: 'Another voice has this id' });
      }
      ids.add(voice.id);
      const label = voice.label.toLowerCase();
      if (labels.has(label)) {
        ctx.addIssue({ code: 'custom', path: ['voices', index, 'label'], message: 'Another voice has this label' });
      }
      labels.add(label);
    });
  });

export type RealtimeDefaultVoice = z.infer<typeof RealtimeDefaultVoiceSchema>;
export type RealtimeVoiceEntry = z.infer<typeof RealtimeVoiceEntrySchema>;
export type RealtimeVoicesSetting = z.infer<typeof RealtimeVoicesSettingSchema>;

const PREMADE_SAMPLES = 'https://storage.googleapis.com/eleven-public-prod/premade/voices';

// Stock ElevenLabs voices, which every workspace has.
export const DEFAULT_REALTIME_VOICES_SETTING: RealtimeVoicesSetting = {
  defaultVoice: { label: 'Roger', description: 'The standard voice' },
  voices: [
    {
      id: 'EXAVITQu4vr4xnSDxMaL',
      name: 'Sarah',
      label: 'Sarah',
      description: 'Reassuring, confident',
      hue: 45,
      sampleUrl: `${PREMADE_SAMPLES}/EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3`,
      enabled: true,
    },
    {
      id: 'bIHbv24MWmeRgasZH58o',
      name: 'Will',
      label: 'Will',
      description: 'Easygoing optimist',
      hue: 170,
      sampleUrl: `${PREMADE_SAMPLES}/bIHbv24MWmeRgasZH58o/8caf8f3d-ad29-4980-af41-53f20c72d7a4.mp3`,
      enabled: true,
    },
    {
      id: 'cgSgspJ2msm6clMCkdW9',
      name: 'Jessica',
      label: 'Jessica',
      description: 'Playful, bright',
      hue: 90,
      sampleUrl: `${PREMADE_SAMPLES}/cgSgspJ2msm6clMCkdW9/56a97bf8-b69b-448f-846c-c3a11683d45a.mp3`,
      enabled: true,
    },
  ],
};

/** What the agent allows; without it every enabled voice is listed. */
export interface RealtimeAgentVoiceSupport {
  voiceOverride: boolean;
  liveVoiceLabels: readonly string[];
}

/**
 * The voices a call offers: the agent's own first, then each enabled voice the agent can speak in.
 * A voice is matched to the agent by exact label, as a live call switches by it.
 */
export function buildRealtimeVoiceOptions(
  setting: RealtimeVoicesSetting,
  agent?: RealtimeAgentVoiceSupport
): RealtimeVoiceOption[] {
  const { defaultVoice } = setting;
  const own: RealtimeVoiceOption = {
    id: null,
    name: 'Default',
    label: defaultVoice.label,
    description: defaultVoice.description,
    hue: DEFAULT_REALTIME_VOICE_HUE,
    ...(defaultVoice.sampleUrl ? { sampleUrl: defaultVoice.sampleUrl } : {}),
  };
  if (agent && !agent.voiceOverride) return [own];
  const offered = setting.voices.filter(
    voice => voice.enabled && (!agent || agent.liveVoiceLabels.includes(voice.label))
  );
  return [
    own,
    ...offered.map(voice => ({
      id: voice.id,
      name: voice.name,
      label: voice.label,
      description: voice.description,
      hue: voice.hue,
      ...(voice.sampleUrl ? { sampleUrl: voice.sampleUrl } : {}),
    })),
  ];
}
