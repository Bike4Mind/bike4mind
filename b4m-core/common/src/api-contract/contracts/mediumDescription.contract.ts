import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
// Specific files, not the barrel (`../../schemas`) - see the note in tools.contract.ts.
import {
  MAX_MEDIUM_SOURCE_PROMPT_CHARS,
  MediumDescriptionErrorSchema,
  MediumDescriptionRequestSchema,
  MediumDescriptionResponseSchema,
} from '../../schemas/mediumDescription';
import {
  ApiErrorSchema,
  InsufficientCreditsErrorSchema,
  MeteredForbiddenErrorSchema,
  SPEND_FROZEN_FORBIDDEN_NOTE,
} from '../../schemas/chat';

const EXAMPLE_REQUEST = {
  file_id: '<fileId>',
  target: 'music',
  source_prompt: 'a lighthouse in a storm at dusk',
};

/**
 * Contract for POST /api/v1/medium-descriptions - drafts a prompt and suggested params in one medium
 * from a file in another, so a client can prefill "Turn into...".
 */
export const createMediumDescriptionContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/medium-descriptions',
  operationId: 'createMediumDescription',
  summary: 'Describe a file for another medium',
  description:
    'Reads the file `file_id` (an image, video or audio file you can read) and drafts a prompt for generating ' +
    '`target` (`image`, `video` or `music`) from it, with suggested `params`: `mood` for every target, ' +
    '`aspect_ratio` for image and video, `duration_seconds` for video and music, `tempo_bpm` for music. Every ' +
    'field is only a draft for the client to edit. An image source is looked at by a vision model; video and ' +
    'audio sources are described from their file name and notes plus the optional `source_prompt` ' +
    `(at most ${MAX_MEDIUM_SOURCE_PROMPT_CHARS} characters, typically the prompt that made the file), because ` +
    'no model reads audio or video bytes yet. The call is billed in credits for the tokens it used, like any ' +
    'chat completion. Authenticate with an API key (`b4m_live_`) carrying `ai:generate` and `files:read`, or a JWT.',
  tags: ['AI'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_GENERATE],
  request: MediumDescriptionRequestSchema,
  requestExample: EXAMPLE_REQUEST,
  responses: {
    200: {
      description: 'A draft prompt and the suggested params for the target.',
      schema: MediumDescriptionResponseSchema,
      example: {
        prompt: 'Slow, brooding orchestral score with rolling timpani and distant brass, building like a storm front.',
        params: { mood: 'ominous', tempo_bpm: 68, duration_seconds: 60 },
      },
    },
    400: {
      description:
        'The billing user or organization could not be resolved, or the API key bills an organization ' +
        'its owner is no longer a member of.',
      schema: ApiErrorSchema,
    },
    401: {
      description:
        'Missing/invalid credentials, or the provider refused the configured key (`errorCode: "provider_rejected"`).',
      schema: MediumDescriptionErrorSchema,
    },
    403: {
      description:
        'The API key does not hold `ai:generate` and `files:read`, or AI features are disabled on this account by an administrator. ' +
        SPEND_FROZEN_FORBIDDEN_NOTE,
      schema: MeteredForbiddenErrorSchema,
    },
    404: { description: 'No file with that id is visible to the caller.', schema: ApiErrorSchema },
    422: {
      description:
        'Request body failed validation, the file is not an image, video or audio file, or the caller cannot ' +
        'afford the call - the latter is tagged `errorCode: "insufficient_credits"`.',
      schema: InsufficientCreditsErrorSchema,
    },
    429: { description: 'Per-key rate limit exceeded.', schema: ApiErrorSchema },
    500: { description: 'Unexpected server error.', schema: ApiErrorSchema },
    502: {
      description: 'The model call failed for a reason other than a rejected credential, or returned no draft.',
      schema: ApiErrorSchema,
    },
    503: {
      description: 'This deployment has no operations model configured (`errorCode: "provider_not_configured"`).',
      schema: MediumDescriptionErrorSchema,
    },
  },
  emitsRateLimitHeaders: true,
  codeSample: { authToken: 'b4m_live_<key>', streaming: false, body: EXAMPLE_REQUEST },
});
