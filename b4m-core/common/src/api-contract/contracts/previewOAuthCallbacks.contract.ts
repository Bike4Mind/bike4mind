import { defineEndpoint } from '../defineEndpoint';
import type { EndpointContract } from '../types';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import { ApiErrorSchema } from '../../schemas/chat';
import {
  PreviewOAuthCallbackParamsSchema,
  PreviewOAuthCallbackQuerySchema,
  PreviewOAuthCallbackBodySchema,
  PreviewOAuthCallbackResponseSchema,
  PreviewOAuthCallbackMutationResponseSchema,
} from '../../schemas/previewOAuthCallback';

const observation = {
  clientId: 'b4m_sample_1234abcd',
  prNumber: '340',
  callbackUri: 'https://sample-pr-340.apps.example.test/api/auth/callback/provider',
  present: true,
  changed: false,
  requestId: 'request-sample',
  observedAt: '2026-01-01T00:00:00.000Z',
};

const errors = {
  400: { description: 'Invalid PR number, query parameters, or request body.', schema: ApiErrorSchema },
  401: { description: 'Missing or invalid credentials.', schema: ApiErrorSchema },
  403: { description: 'Callback capability is unavailable to this caller.', schema: ApiErrorSchema },
  404: { description: 'The configured active client is unavailable.', schema: ApiErrorSchema },
  409: { description: 'The operation conflicts with the current callback list.', schema: ApiErrorSchema },
  429: { description: 'Per-key rate limit exceeded.', schema: ApiErrorSchema },
  500: { description: 'The operation could not be confirmed.', schema: ApiErrorSchema },
};

const base = {
  path: '/api/v1/preview-oauth/callbacks/{prNumber}',
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.OAUTH_CALLBACKS_WRITE],
  validationErrorStatus: 400,
  pathParams: PreviewOAuthCallbackParamsSchema,
  queryParams: PreviewOAuthCallbackQuerySchema,
  request: PreviewOAuthCallbackBodySchema,
  requestBodyRequired: false,
  tags: ['Preview OAuth Callbacks'],
  description:
    'Requires a sole-scope API key bound to the configured client and approved owner. ' +
    'The server derives the callback from the canonical PR number. Query parameters and nonempty bodies are refused. ' +
    'Browser sessions and tokens without the bound API-key capability are refused. Responses are not cacheable.',
  emitsRateLimitHeaders: true,
  codeSample: { authToken: 'b4m_live_<key>', streaming: false },
} satisfies Omit<EndpointContract, 'method' | 'operationId' | 'summary' | 'responses'>;

export const getPreviewOAuthCallbackContract = defineEndpoint({
  ...base,
  method: 'get',
  operationId: 'getPreviewOAuthCallback',
  summary: 'Observe a preview OAuth callback',
  responses: {
    200: {
      description: 'Current presence of the bound callback.',
      schema: PreviewOAuthCallbackResponseSchema,
      example: observation,
    },
    ...errors,
  },
});

export const putPreviewOAuthCallbackContract = defineEndpoint({
  ...base,
  method: 'put',
  operationId: 'putPreviewOAuthCallback',
  summary: 'Ensure a preview OAuth callback is present',
  responses: {
    200: {
      description: 'Callback presence confirmed with a committed audit record, including a no-op.',
      schema: PreviewOAuthCallbackMutationResponseSchema,
      example: { ...observation, changed: true, auditId: 'audit-sample' },
    },
    ...errors,
  },
});

export const deletePreviewOAuthCallbackContract = defineEndpoint({
  ...base,
  method: 'delete',
  operationId: 'deletePreviewOAuthCallback',
  summary: 'Ensure a preview OAuth callback is absent',
  responses: {
    200: {
      description: 'Callback absence confirmed with a committed audit record, including a no-op.',
      schema: PreviewOAuthCallbackMutationResponseSchema,
      example: { ...observation, present: false, changed: true, auditId: 'audit-sample' },
    },
    ...errors,
  },
});
