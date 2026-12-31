import { defineEndpoint } from '../defineEndpoint';
import { EXAMPLE_RESOURCE_ID } from '../exampleIds';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import {
  GENERATED_AUDIO_DESCRIPTION,
  generatedAudioResponses,
  outlastedAudioResponse,
  unretrievableAudioResponse,
} from './audioResponses';
import { SpeechGenerationSchema } from '../../schemas/audioGenerations';
// Import the specific schema files, NOT the barrel (`../../schemas`) - see the
// note in tools.contract.ts (the barrel drags in an unbuilt dist in the CI
// openapi job).
import {
  ttsRequestSchema,
  ttsBase64ResponseSchema,
  ttsErrorResponseSchema,
  ttsForbiddenResponseSchema,
  ttsResponseTooLargeSchema,
} from '../../voiceGeneration';
import {
  BILLING_ORGANIZATION_FORBIDDEN_DESCRIPTION,
  BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION,
} from '../../schemas/billingOrganization';
import { FREE_TIER_FORBIDDEN_NOTE, SPEND_FROZEN_FORBIDDEN_NOTE } from '../../schemas/chat';

const exampleOutlastedJob = {
  id: EXAMPLE_RESOURCE_ID,
  object: 'speech_generation',
  state: 'running',
  text: 'Your password has been reset.',
  provider: 'elevenlabs',
  model: null,
  voice: null,
  source: 'api',
  error: null,
  output: null,
  credits: { reserved: 12, settled: null },
  created_at: '2026-10-14T00:00:00.000Z',
  updated_at: '2026-10-14T00:00:30.000Z',
} as const;

/**
 * Contract for POST /api/ai/tts - multi-provider text-to-speech.
 *
 * Gated on `ai:generate`, matching /api/ai/music and /api/ai/sound-effects: all
 * three are credit-metered audio generation, so all three take the same scope.
 */
export const synthesizeSpeechContract = defineEndpoint({
  method: 'post',
  path: '/api/ai/tts',
  operationId: 'synthesizeSpeech',
  summary: 'Synthesize speech from text',
  description:
    'Generates speech from text using OpenAI or ElevenLabs. When the requested provider has no usable key (or the provider rejects it), another configured ' +
    'provider stands in and the substitution is reported via `provider`/`fallbackFrom` and the ' +
    '`X-B4M-Tts-Provider*` headers. Input length is capped per provider (OpenAI 4096 characters, ' +
    'ElevenLabs 10000), and an output `format` the chosen provider cannot produce is rejected with a ' +
    '422 before any provider cost is incurred. ' +
    '`organization_id` picks the payer: an organization you belong to, or null for your personal ' +
    'credits; omitted bills your personal credits, as this endpoint always has. ' +
    GENERATED_AUDIO_DESCRIPTION,
  tags: ['Audio'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_GENERATE],
  request: ttsRequestSchema,
  requestExample: { text: 'Your password has been reset.', provider: 'openai', voice: 'alloy', format: 'mp3' },
  responses: {
    ...generatedAudioResponses({
      description:
        'Speech synthesized. Binary bodies carry a Content-Type that follows the requested `format` ' +
        '(`audio/mpeg` for mp3, else `audio/wav`, `audio/opus`, `audio/aac`, `audio/flac`, `audio/pcm`).',
      json: {
        schema: ttsBase64ResponseSchema,
        example: {
          delivery: 'inline',
          audio: 'SUQzBAAAAAAA...',
          format: 'mp3',
          contentType: 'audio/mpeg',
          saved: true,
          fabFileId: EXAMPLE_RESOURCE_ID,
        },
      },
      binaryContentTypes: ['audio/mpeg', 'audio/wav', 'audio/opus', 'audio/aac', 'audio/flac', 'audio/pcm'],
      headers: {
        'X-B4M-Tts-Provider': 'The provider that produced the audio. Present only when a fallback happened.',
        'X-B4M-Tts-Provider-Fallback-From':
          'The originally requested provider that could not serve the request. Present only on a fallback.',
      },
      tooLargeSchema: ttsResponseTooLargeSchema,
    }),
    202: outlastedAudioResponse({ noun: 'speech', schema: SpeechGenerationSchema, example: exampleOutlastedJob }),
    401: {
      description:
        'Missing/invalid credentials, no provider has a usable key (`provider_not_configured`), or the ' +
        'provider refused the key we sent and no alternate could stand in (`provider_rejected`).',
      schema: ttsErrorResponseSchema,
    },
    400: {
      description:
        `The billing organization could not be resolved. ${BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION} ` +
        'Also `end_user_id` sent on a credential other than an API key holding `ai:end-user-id` ' +
        '(`errorCode: "end_user_id_not_allowed"`), or a malformed `end_user_id` (`errorCode: "invalid_end_user_id"`).',
      schema: ttsErrorResponseSchema,
    },
    403: {
      description:
        'The API key lacks the `ai:generate` scope (`required_scopes` names it), or ' +
        `${BILLING_ORGANIZATION_FORBIDDEN_DESCRIPTION} ${FREE_TIER_FORBIDDEN_NOTE} ${SPEND_FROZEN_FORBIDDEN_NOTE}`,
      schema: ttsForbiddenResponseSchema,
    },
    404: {
      description:
        'A nonexistent `organization_id`, for an admin caller; for anyone else it is `403`. A `run` that does ' +
        'not exist or that another user or billing owner minted is `404` (`errorCode: "run_not_found"`).',
      schema: ttsErrorResponseSchema,
    },
    422: {
      description:
        'Request body failed validation, the text exceeds the provider character limit, the provider ' +
        'cannot produce the requested `format`, the provider rejected the request (e.g. an unknown voice), ' +
        'or the caller cannot afford the synthesis - the last of ' +
        'those is tagged `errorCode: "insufficient_credits"`, and a call whose `run` budget has no room for ' +
        'it is tagged `errorCode: "run_budget_exhausted"`, so match on the classifier rather than the status ' +
        'to tell a billing failure from a bad request.',
      schema: ttsErrorResponseSchema,
    },
    429: {
      description:
        'The API key or provider rate-limited the request, or the free account reached its overall or ' +
        'text-to-speech daily limit (`errorCode: "daily_free_limit_reached"`).',
      schema: ttsErrorResponseSchema,
      headers: { 'Retry-After': 'Seconds to wait before retrying.' },
    },
    502: {
      description:
        'The provider failed to generate speech. When the clip was generated but could not be read back, the body ' +
        'carries `jobId`, also sent as `X-B4M-Generation-Job-Id`.',
      schema: ttsErrorResponseSchema,
    },
    503: {
      description: 'Every candidate provider is out of quota, so speech is temporarily unavailable.',
      schema: ttsErrorResponseSchema,
    },
    504: unretrievableAudioResponse({ noun: 'speech', schema: ttsErrorResponseSchema }),
  },
  // Served by baseApi, so apiKeyRateLimit sets the windowed X-RateLimit-* headers.
  emitsRateLimitHeaders: true,
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { text: 'Your password has been reset.', provider: 'openai', voice: 'alloy', encoding: 'base64' },
  },
});
