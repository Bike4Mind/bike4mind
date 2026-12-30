import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
// Specific files, not the barrel (`../../schemas`) - see the note in tools.contract.ts
// (the barrel drags in @bike4mind/hearth, unbuilt in the CI openapi job).
import { musicRequestSchema } from '../../musicGeneration';
import {
  ApiErrorSchema,
  FREE_TIER_FORBIDDEN_NOTE,
  FreeTierMeteredForbiddenErrorSchema,
  InsufficientCreditsErrorSchema,
  SPEND_FROZEN_FORBIDDEN_NOTE,
} from '../../schemas/chat';
import { generatedAudioResponseSchema, generatedAudioTooLargeSchema } from '../../generatedAudio';
import { GENERATED_AUDIO_CONTENT_TYPES, GENERATED_AUDIO_DESCRIPTION, generatedAudioResponses } from './audioResponses';

/**
 * Contract for POST /api/ai/music - synchronous background-music generation.
 *
 * Deprecated in favour of the async job resource (musicGeneration.contract.ts);
 * served until the sunset, then replaced by a 410 tombstone.
 *
 * Responses (raw bytes, base64 JSON, oversized-audio 303/URL) are the shared
 * generated-audio ones; see audioResponses.ts.
 */
export const generateMusicContract = defineEndpoint({
  method: 'post',
  path: '/api/ai/music',
  operationId: 'generateMusic',
  summary: 'Generate background music',
  description:
    'Generates an instrumental or vocal background-music track from a text prompt. `lengthMs` ' +
    '(3000-120000, default 10000) is forced on the provider, so the generated track always matches the ' +
    'billed length; credits are reserved before generation and refunded if it fails. ' +
    GENERATED_AUDIO_DESCRIPTION,
  tags: ['Audio'],
  deprecated: { since: '2026-10-15', sunset: '2027-01-15', successor: '/api/v1/music-generations' },
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_GENERATE],
  request: musicRequestSchema,
  requestExample: { prompt: 'calm lo-fi study beat with soft piano', lengthMs: 30000, forceInstrumental: true },
  responses: {
    ...generatedAudioResponses({
      description:
        'Music generated. Binary bodies carry a Content-Type that follows the requested `format` (mp3 by default).',
      json: {
        schema: generatedAudioResponseSchema,
        example: { delivery: 'inline', audio: 'SUQzBAAAAAAA...', contentType: 'audio/mpeg', saved: true },
      },
      binaryContentTypes: GENERATED_AUDIO_CONTENT_TYPES,
      tooLargeSchema: generatedAudioTooLargeSchema,
    }),
    400: { description: 'The billing user or organization could not be resolved.', schema: ApiErrorSchema },
    403: {
      description:
        'The API key lacks the `ai:generate` scope (`required_scopes` names it), or the account is suspended ' +
        `(\`errorCode: account_suspended\`). ${FREE_TIER_FORBIDDEN_NOTE} ${SPEND_FROZEN_FORBIDDEN_NOTE}`,
      schema: FreeTierMeteredForbiddenErrorSchema,
    },
    422: {
      description:
        'Request body failed validation (including a `format` whose codec the provider cannot produce), or ' +
        'the caller cannot afford the track - the latter is tagged ' +
        '`errorCode: "insufficient_credits"` (the balance is short, or the org member credit cap is exhausted).',
      schema: InsufficientCreditsErrorSchema,
    },
    429: {
      description:
        'The API key exceeded its rate limit, or the provider stayed at its concurrency limit for longer than ' +
        'the request could wait. Provider refusals refund reserved credits. A free account at its overall or music ' +
        'daily limit receives `errorCode: "daily_free_limit_reached"` before credits are reserved.',
      schema: ApiErrorSchema,
      headers: { 'Retry-After': 'Seconds to wait before retrying.' },
    },
    502: {
      description: 'The provider failed to generate the track; reserved credits are refunded.',
      schema: ApiErrorSchema,
    },
    503: {
      description:
        'The provider is unavailable: no API key is configured for this deployment, or the provider account is out ' +
        'of quota. Reserved credits are refunded.',
      schema: ApiErrorSchema,
    },
  },
  // Served by baseApi, so apiKeyRateLimit sets the windowed X-RateLimit-* headers.
  emitsRateLimitHeaders: true,
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { prompt: 'calm lo-fi study beat with soft piano', lengthMs: 30000, forceInstrumental: true },
  },
});
