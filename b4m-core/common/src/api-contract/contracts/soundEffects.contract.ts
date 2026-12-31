import { z } from 'zod';
import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
// Specific files, not the barrel (`../../schemas`) - see the note in tools.contract.ts
// (the barrel drags in @bike4mind/hearth, unbuilt in the CI openapi job).
import { soundEffectsRequestSchema } from '../../soundGeneration';
import {
  ApiErrorSchema,
  InsufficientCreditsErrorSchema,
  FREE_TIER_FORBIDDEN_NOTE,
  MeteredBillingOrganizationForbiddenErrorSchema,
  SPEND_FROZEN_FORBIDDEN_NOTE,
} from '../../schemas/chat';
import {
  BILLING_ORGANIZATION_FORBIDDEN_DESCRIPTION,
  BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION,
  UNNAMED_ACCOUNT_PAYER,
} from '../../schemas/billingOrganization';
import { generatedAudioResponseSchema, generatedAudioTooLargeSchema } from '../../generatedAudio';
import {
  GENERATED_AUDIO_CONTENT_TYPES,
  GENERATED_AUDIO_DESCRIPTION,
  generatedAudioResponses,
  outlastedAudioResponse,
  unretrievableAudioResponse,
} from './audioResponses';
import { EXAMPLE_RESOURCE_ID } from '../exampleIds';
import { SoundEffectGenerationSchema } from '../../schemas/audioGenerations';

// The 504 names the job it left running; written (not thrown), so `jobId` rides beside the envelope.
const soundEffectsTimeoutErrorSchema = ApiErrorSchema.extend({
  errorCode: z.literal('request_timeout').optional(),
  jobId: z.string().optional(),
  message: z.string().optional(),
});

const exampleOutlastedJob = {
  id: EXAMPLE_RESOURCE_ID,
  object: 'sound_effect_generation',
  state: 'running',
  text: 'heavy wooden door creaking open',
  provider: 'elevenlabs',
  duration_seconds: 3,
  source: 'api',
  error: null,
  output: null,
  credits: { reserved: 12, settled: null },
  created_at: '2026-10-14T00:00:00.000Z',
  updated_at: '2026-10-14T00:00:30.000Z',
} as const;

/**
 * Contract for POST /api/ai/sound-effects - one-shot sound-effect generation.
 *
 * Responses (raw bytes, base64 JSON, oversized-audio 303/URL) are the shared
 * generated-audio ones; see audioResponses.ts. Mirrors music.contract.ts.
 */
export const generateSoundEffectContract = defineEndpoint({
  method: 'post',
  path: '/api/ai/sound-effects',
  operationId: 'generateSoundEffect',
  summary: 'Generate a sound effect',
  description:
    'Generates a short sound effect from a text description. Omitting `durationSeconds` lets the ' +
    'provider pick the length (and bills at its default); `promptInfluence` trades prompt fidelity (1) ' +
    'against variation (0). Credits are reserved before generation and refunded if it fails. ' +
    '`organization_id` picks the payer: an organization you belong to, or null for your personal ' +
    `credits; omitted bills ${UNNAMED_ACCOUNT_PAYER}. A key billed to you bills your personal credits. ` +
    GENERATED_AUDIO_DESCRIPTION,
  tags: ['Audio'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_GENERATE],
  request: soundEffectsRequestSchema,
  requestExample: { text: 'heavy wooden door creaking open', durationSeconds: 3, promptInfluence: 0.5 },
  responses: {
    ...generatedAudioResponses({
      description:
        'Sound effect generated. Binary bodies carry a Content-Type that follows the requested `format` (mp3 by default).',
      json: {
        schema: generatedAudioResponseSchema,
        example: { delivery: 'inline', audio: 'SUQzBAAAAAAA...', contentType: 'audio/mpeg', saved: true },
      },
      binaryContentTypes: GENERATED_AUDIO_CONTENT_TYPES,
      tooLargeSchema: generatedAudioTooLargeSchema,
    }),
    202: outlastedAudioResponse({
      noun: 'sound effect',
      schema: SoundEffectGenerationSchema,
      example: exampleOutlastedJob,
    }),
    400: {
      description: `The billing user or organization could not be resolved. ${BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION}`,
      schema: ApiErrorSchema,
    },
    403: {
      description:
        'The API key lacks the `ai:generate` scope (`required_scopes` names it), or ' +
        `${BILLING_ORGANIZATION_FORBIDDEN_DESCRIPTION} ${FREE_TIER_FORBIDDEN_NOTE} ${SPEND_FROZEN_FORBIDDEN_NOTE}`,
      schema: MeteredBillingOrganizationForbiddenErrorSchema,
    },
    404: {
      description:
        'A nonexistent `organization_id`, for an admin caller; for anyone else it is `403`. A `run` that does ' +
        'not exist or that another user or billing owner minted is `404` (`errorCode: "run_not_found"`).',
      schema: ApiErrorSchema,
    },
    422: {
      description:
        'Request body failed validation (including a `format` whose codec the provider cannot produce), or ' +
        'the caller cannot afford the effect - the latter is tagged ' +
        '`errorCode: "insufficient_credits"` (the balance is short, or the org member credit cap is exhausted), ' +
        'or `errorCode: "run_budget_exhausted"` when the `run` budget has no room for it.',
      schema: InsufficientCreditsErrorSchema,
    },
    429: {
      description:
        'The API key exceeded its rate limit, or the provider stayed at its concurrency limit for longer than ' +
        'the request could wait. Provider refusals refund reserved credits. A free account at its overall or sound effect ' +
        'daily limit receives `errorCode: "daily_free_limit_reached"` before credits are reserved.',
      schema: ApiErrorSchema,
      headers: { 'Retry-After': 'Seconds to wait before retrying.' },
    },
    502: {
      description:
        'The provider failed to generate the effect; reserved credits are refunded. When the clip was generated ' +
        'but could not be read back, the body carries `jobId`, also sent as `X-B4M-Generation-Job-Id`.',
      schema: soundEffectsTimeoutErrorSchema,
    },
    503: {
      description:
        'The provider is unavailable: no API key is configured for this deployment, or the provider account is out ' +
        'of quota. Reserved credits are refunded.',
      schema: ApiErrorSchema,
    },
    504: unretrievableAudioResponse({ noun: 'sound effect', schema: soundEffectsTimeoutErrorSchema }),
  },
  // Served by baseApi, so apiKeyRateLimit sets the windowed X-RateLimit-* headers.
  emitsRateLimitHeaders: true,
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { text: 'heavy wooden door creaking open', durationSeconds: 3, promptInfluence: 0.5 },
  },
});
