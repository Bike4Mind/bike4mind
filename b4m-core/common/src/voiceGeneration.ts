import z from 'zod';
import type { ApiErrorCode } from './apiErrorCodes';
// The specific file, not the `./schemas` barrel - the barrel drags in an unbuilt
// dist in the CI openapi job (same note as tts.contract.ts).
import { CompletionRunAttributionSchema } from './schemas/cliCompletions';
import { ApiErrorSchema, MeteredBillingOrganizationForbiddenErrorSchema } from './schemas/chat';
import { EndUserIdSchema } from './schemas/endUserId';
import {
  extendGeneratedAudioResponseSchema,
  generatedAudioRequestFields,
  generatedAudioTooLargeSchema,
} from './generatedAudio';

// Conversational voice is configured remotely; this is its billing and admission identifier.
export const CONVERSATIONAL_VOICE_MODEL_ID = 'elevenlabs';

// Providers supported by the unified TTS API. Mirrors supportedImageGenerationVendor.
export const supportedVoiceGenerationVendor = z.enum(['openai', 'elevenlabs']);

export type VoiceGenerationVendor = z.infer<typeof supportedVoiceGenerationVendor>;

// Provider POST /api/ai/tts uses when the request names none. Shared so a client
// reporting the provider of a non-fallback response cannot drift from the route.
export const DEFAULT_TTS_PROVIDER: VoiceGenerationVendor = 'openai';

// Display names for the TTS providers. Shared so the provider picker and any
// message that has to name the vendor that actually produced the audio (e.g. a
// fallback notice) read identically.
export const VOICE_VENDOR_LABELS: Record<VoiceGenerationVendor, string> = {
  openai: 'OpenAI',
  elevenlabs: 'ElevenLabs',
};

/**
 * When one spoken word (a whitespace-separated token of the input text) starts and ends, in ms from the start of
 * the generated clip. Recorded on a speech job when its provider reports alignment (ElevenLabs does).
 */
export const SpeechWordTimingSchema = z.object({
  text: z.string().min(1),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
});

export type SpeechWordTiming = z.infer<typeof SpeechWordTimingSchema>;

/** Wire shape of one word's timing on the `/api/ai/tts` response (snake_case, like the rest of the public surface). */
export const TtsWordTimingSchema = z.object({
  text: z.string().min(1),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().nonnegative(),
});

export type TtsWordTiming = z.infer<typeof TtsWordTimingSchema>;

export const toTtsWordTimings = (timings: readonly SpeechWordTiming[]): TtsWordTiming[] =>
  timings.map(({ text, startMs, endMs }) => ({ text, start_ms: startMs, end_ms: endMs }));

// Output container the caller wants back. All providers accept mp3; the rest are
// best-effort per provider (OpenAI supports the full set, ElevenLabs maps a
// subset). The vendor implementation is responsible for the format -> API param
// and format -> Content-Type mapping.
export const voiceOutputFormatSchema = z.enum(['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm']);

export type VoiceOutputFormat = z.infer<typeof voiceOutputFormatSchema>;

// Output formats each provider can actually produce. Validated at the API
// boundary (POST /api/ai/tts) so an unsupported (vendor, format) pair fails
// fast with a clear 422 BEFORE any provider cost is incurred, rather than
// surfacing as an opaque upstream error. OpenAI accepts the full set;
// ElevenLabs maps a subset. MUST stay in sync with each vendor service's format
// map (e.g. ELEVENLABS_OUTPUT_FORMAT in ElevenLabsVoiceService).
export const VOICE_VENDOR_SUPPORTED_FORMATS: Record<VoiceGenerationVendor, VoiceOutputFormat[]> = {
  openai: ['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm'],
  elevenlabs: ['mp3', 'pcm', 'opus'],
};

// Per-provider max input length (characters). OpenAI: tts-1 hard-caps at 4096
// chars; gpt-4o-mini-tts caps at 2000 tokens, which 4096 chars stays under for
// most scripts (English is ~700 tokens). A char cap cannot express a token
// limit, so dense scripts (long CJK) are left to OpenAI to reject rather than
// capping every caller below what tts-1 accepts. ElevenLabs accepts more
// (model-dependent, up to 10k on multilingual v2). Each vendor service enforces
// its own limit so no provider is needlessly throttled to another's ceiling.
export const TTS_MAX_INPUT_CHARS: Record<VoiceGenerationVendor, number> = {
  openai: 4096,
  elevenlabs: 10000,
};

// Absolute ceiling for the shared request schema: the largest any provider
// accepts. The exact per-provider limit is enforced downstream in each service.
export const TTS_ABSOLUTE_MAX_INPUT_CHARS = Math.max(...Object.values(TTS_MAX_INPUT_CHARS));

// ElevenLabs documents language_code as ISO 639-1, so anything that is not two
// lowercase letters ("english", "en-US") is rejected at the request boundary
// instead of costing a provider round-trip. Deliberately a shape check rather
// than the full 639-1 registry: it catches every realistic caller mistake
// without a list that would reject a code a provider later starts accepting.
// If a provider ever needs a longer tag (e.g. a 639-2 code), widen this.
export const TTS_LANGUAGE_CODE_PATTERN = /^[a-z]{2}$/;

export const ttsLanguageCodeSchema = z
  .string()
  .regex(TTS_LANGUAGE_CODE_PATTERN, 'languageCode must be a lowercase ISO 639-1 code, e.g. "en" or "ja"');

export const ttsRequestSchema = z.object({
  text: z.string().min(1).max(TTS_ABSOLUTE_MAX_INPUT_CHARS),
  provider: supportedVoiceGenerationVendor.optional(),
  model: z.string().optional(),
  voice: z.string().optional(),
  format: voiceOutputFormatSchema.optional(),
  // ElevenLabs voice_settings; ignored by providers that don't use them.
  stability: z.number().min(0).max(1).optional(),
  similarityBoost: z.number().min(0).max(1).optional(),
  // ElevenLabs language_code (ISO 639-1, e.g. "en", "ja"). Pins the output
  // language on models that support it (v2.5+/v3), removing the auto-detection
  // that mispronounces short, isolated tokens (a bare "2", acronyms, names).
  // Best-effort: ignored by providers/models that don't support it.
  languageCode: ttsLanguageCodeSchema.optional(),
  organization_id: z
    .string()
    .trim()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'The organization to bill: one you belong to, or null for your personal credits. Omitted bills your ' +
        'personal credits, as this endpoint always has. An organization-billed API key always bills its own ' +
        "organization: omit this or set it to the key's organization; any other value, null included, is " +
        'rejected with a 403 (`errorCode: billing_organization_mismatch`).'
    ),
  end_user_id: EndUserIdSchema.optional(),
  run: CompletionRunAttributionSchema.optional().describe(
    "The completion run this call is made for. Its cost is claimed against that run's budget before the " +
      'provider is called, and the call is refused with 422 `run_budget_exhausted` when it does not fit.'
  ),
  ...generatedAudioRequestFields,
});

export type TTSRequest = z.infer<typeof ttsRequestSchema>;

/** A speech job's request: the synthesis fields of ttsRequestSchema, without a route's delivery and billing options. */
export const speechJobRequestSchema = ttsRequestSchema.pick({
  text: true,
  provider: true,
  model: true,
  voice: true,
  format: true,
  stability: true,
  similarityBoost: true,
  languageCode: true,
});

export type SpeechJobRequest = z.infer<typeof speechJobRequestSchema>;

/**
 * JSON body of `POST /api/ai/tts` for `encoding: 'base64'`: the shared generated-audio
 * body plus the TTS fields. `provider`/`fallbackFrom` appear only when the requested
 * provider was unavailable and another one stood in.
 */
export const ttsBase64ResponseSchema = extendGeneratedAudioResponseSchema({
  format: voiceOutputFormatSchema,
  /** The provider that actually produced the audio, present only on a fallback. */
  provider: supportedVoiceGenerationVendor.optional(),
  /** The originally requested provider that could not serve the request. */
  fallbackFrom: supportedVoiceGenerationVendor.optional(),
  word_timings: z
    .array(TtsWordTimingSchema)
    .optional()
    .describe('Per-word timing in ms from the clip start, present when the provider reports alignment (ElevenLabs)'),
});

export type TtsBase64Response = z.infer<typeof ttsBase64ResponseSchema>;

/**
 * The classifiers `POST /api/ai/tts` can emit - a narrowing of the platform-wide
 * `API_ERROR_CODES`, not a parallel vocabulary (CONVENTIONS.md section 1). The
 * `satisfies` fails the build if a code here is not in the shared union.
 *
 * `insufficient_credits` rides the 422 and means the same thing it does on
 * /api/ai/music and every other credit-metered endpoint. The two provider codes
 * are easy to invert: `provider_not_configured` means WE have no usable key,
 * `provider_rejected` means the provider REFUSED the key we sent. A call sent with a `run` adds
 * `run_not_found` (404) and `run_budget_exhausted` (422, the run's budget has no room for the hold).
 */
export const TTS_ERROR_CODES = [
  'insufficient_credits',
  'provider_not_configured',
  'provider_rejected',
  'end_user_id_not_allowed',
  'invalid_end_user_id',
  // The 504 of a clip that outlasted the request and could never be retrieved (unretrievableAudioResponse).
  'request_timeout',
  'run_not_found',
  'run_budget_exhausted',
] as const satisfies readonly ApiErrorCode[];

/**
 * Error body for `POST /api/ai/tts`, shared by the 401, 422, 429, 502 and 504; the 413
 * has a shape of its own (`ttsResponseTooLargeSchema`). `errorCode` is present only
 * on the conditions that carry a classifier; an ordinary validation 422 has none.
 *
 * Extends `ApiErrorSchema` because what decides whether a body carries the fields
 * errorHandler adds - `request_id` - is whether the body was THROWN, not which status it wears, and three of these four
 * statuses are reachable both ways:
 *
 * - 401: thrown by apiKeyAuth on a rejected key; written by `auth` when no
 *   credential was presented at all, and by the handler for
 *   `provider_not_configured` and for an upstream credential rejection
 *   (`provider_rejected`, from an upstream 401 or 403).
 * - 422: thrown by request validation and by the char-limit / format guards;
 *   written by the handler for `insufficient_credits` and for every upstream 4xx
 *   that is neither a credential rejection nor a 429.
 * - 429: thrown by apiKeyRateLimit; written by the handler on an upstream 429.
 * - 502: only ever written.
 *
 * So it is genuinely optional here, and splitting this per status would be
 * wrong for the first three. The 502 does advertise it without ever sending it;
 * that is not worth a fourth error schema on one route, and `request_id` missing from
 * this handler's written bodies is a gap in the handler rather than something to
 * enshrine in a schema.
 */
/** 403 body: the `ai:generate` scope refusal (`required_scopes`), or a billing refusal. */
export const ttsForbiddenResponseSchema = MeteredBillingOrganizationForbiddenErrorSchema.extend({
  provider: supportedVoiceGenerationVendor.optional(),
});

export const ttsErrorResponseSchema = ApiErrorSchema.extend({
  provider: supportedVoiceGenerationVendor.optional(),
  errorCode: z.enum(TTS_ERROR_CODES).optional(),
  /** The job a 504 left running (see unretrievableAudioResponse). */
  jobId: z.string().optional(),
  message: z.string().optional(),
});

/**
 * TTS 413 body: `generatedAudioTooLargeSchema` plus the provider. The handler never
 * sends the `saved`/`fabFileId`/`fileUrl` fields (a saved copy's `fileUrl` is now
 * served as the oversized-audio URL); they stay so a client still parses a server
 * that predates the offload.
 *
 * Not derived from `ApiErrorSchema`: every 413 on this route is written, never
 * thrown, so `request_id` is genuinely absent rather than optional - a stronger claim than
 * `ttsErrorResponseSchema` can make for its own statuses, see the note there (a
 * provider 413 is folded onto a 422 by documentedStatusForUpstream4xx). An oversized
 * *request* body is another 413 that never reaches this schema at all - Next's own
 * body parser answers it in plain text before the router runs.
 */
export const ttsResponseTooLargeSchema = generatedAudioTooLargeSchema.extend({
  provider: supportedVoiceGenerationVendor,
  saved: z.literal(true).optional(),
  fabFileId: z.string().optional(),
  fileUrl: z.string().optional(),
});

export type TtsVoiceOption = {
  value: string;
  label: string;
  description: string;
};

// Voices selectable for OpenAI TTS synthesis. Single source of truth reused by
// the Settings voice audition and the in-app audio generator. These are the
// realtime-API voices; the TTS API accepts them all only on gpt-4o-mini-tts
// (tts-1 rejects cedar and marin), see TTS_DEFAULT_MODEL in voicePricing.ts.
// ElevenLabs resolves its voice server-side from the user's stored voiceId, so
// this list is OpenAI-only.
export const AVAILABLE_TTS_VOICES: readonly TtsVoiceOption[] = [
  { value: 'alloy', label: 'Alloy', description: 'Professional and balanced (Female)' },
  { value: 'cedar', label: 'Cedar', description: 'Warm and grounded (Male)' },
  { value: 'echo', label: 'Echo', description: 'Clear and articulate (Male)' },
  { value: 'marin', label: 'Marin', description: 'Natural and expressive (Female)' },
  { value: 'shimmer', label: 'Shimmer', description: 'Energetic and vibrant (Female)' },
] as const;

/** What every pre-recorded voice sample says. */
export const TTS_VOICE_SAMPLE_TEXT =
  "Hello! This is how my voice sounds. I'm ready to help you with anything you need.";

/**
 * Where the client serves an OpenAI voice's pre-recorded sample (apps/client/public). OpenAI hosts
 * no sample clips, so they are generated once by `pnpm --filter @bike4mind/scripts
 * voice-samples:generate`; re-run it after adding a voice or changing TTS_DEFAULT_MODEL.openai.
 */
export const openAiVoiceSamplePath = (voice: string) => `/audio/voice-samples/openai/${voice}.mp3`;
