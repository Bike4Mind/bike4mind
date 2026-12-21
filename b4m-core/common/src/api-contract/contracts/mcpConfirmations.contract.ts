import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import {
  McpConfirmationErrorSchema,
  McpConfirmationParamSchema,
  McpConfirmationResourceSchema,
} from '../../schemas/mcpConfirmations';
import { ApiErrorSchema, ScopeForbiddenErrorSchema } from '../../schemas/chat';
import { startAgentExecutionContract } from './agentExecutions.contract';

/**
 * An action awaiting the API key owner's confirmation (the `202 needs_confirmation` of action routes). Served by
 * apps/client/pages/api/v1/mcp-confirmations/[id]/, on top of
 * apps/client/server/services/publish/executeMcpConfirmation.ts.
 */

const TAGS = ['Published pages'];
const SCOPES = [
  ApiKeyScope.ARTIFACTS_PUBLISH,
  ...startAgentExecutionContract.scopes,
  ApiKeyScope.FUNCTIONS_AUTHOR,
  ApiKeyScope.DATALAKE_WRITE,
];

const SCOPE_REFUSAL = {
  description:
    'The key needs `ai:chat` or `ai:generate` for an agent run, `functions:author` for a function delete, ' +
    '`datalake:write` for a data lake file, or `artifacts:publish` for other actions.',
  schema: ScopeForbiddenErrorSchema,
};

const LIFECYCLE =
  'An action is answered once, and only within an hour of being asked for; after that it is `expired`. ' +
  'An approved action runs as the key that asked for it, and fails (`status: failed`) if that key was revoked ' +
  'or the page changed in between.';

const NOT_FOUND = { description: 'No such action, or it is not yours.', schema: ApiErrorSchema };

const CONFLICT = {
  description:
    'The action lapsed (`errorCode: action_expired`) or was already answered or withdrawn ' +
    '(`action_already_resolved`). Do not retry.',
  schema: McpConfirmationErrorSchema,
};

const RATE_LIMITED = { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema };

const JWT_ONLY_NOTE =
  ' Authenticate with a JWT access token of the signed-in owner: an API key cannot answer its own action.';

const RESOURCE_EXAMPLE = {
  id: '6f1c2a9e-3b7d-4c1e-9a0f-2d5b8e7c4a11',
  status: 'pending' as const,
  operation: 'updateSettings',
  public_id: 'pg_abc123',
  summary: { title: 'Launch notes', from: 'private', to: 'public' },
  expires_at: '2026-10-01T13:00:00.000Z',
};

export const getMcpConfirmationContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/mcp-confirmations/{id}',
  operationId: 'getMcpConfirmation',
  summary: 'Get an action awaiting confirmation',
  description: 'Reports whether the owner approved, denied or has yet to answer the action. ' + LIFECYCLE,
  tags: TAGS,
  auth: 'apiKeyOrJwt',
  scopes: SCOPES,
  pathParams: McpConfirmationParamSchema,
  responses: {
    200: { description: 'The action.', schema: McpConfirmationResourceSchema, example: RESOURCE_EXAMPLE },
    403: SCOPE_REFUSAL,
    404: NOT_FOUND,
    429: RATE_LIMITED,
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false },
});

export const withdrawMcpConfirmationContract = defineEndpoint({
  method: 'delete',
  path: '/api/v1/mcp-confirmations/{id}',
  operationId: 'withdrawMcpConfirmation',
  summary: 'Withdraw an action awaiting confirmation',
  description: 'Cancels an action nobody answered yet; it never runs.',
  tags: TAGS,
  auth: 'apiKeyOrJwt',
  scopes: SCOPES,
  pathParams: McpConfirmationParamSchema,
  responses: {
    200: { description: 'The withdrawn action.', schema: McpConfirmationResourceSchema },
    403: SCOPE_REFUSAL,
    404: NOT_FOUND,
    409: CONFLICT,
    429: RATE_LIMITED,
  },
  codeSample: { authToken: 'b4m_live_<key>', streaming: false },
});

export const approveMcpConfirmationContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/mcp-confirmations/{id}/approve',
  operationId: 'approveMcpConfirmation',
  summary: 'Approve a pending publish action',
  description: 'Runs the action as the key that asked for it. ' + LIFECYCLE + JWT_ONLY_NOTE,
  tags: TAGS,
  auth: 'jwtOnly',
  pathParams: McpConfirmationParamSchema,
  responses: {
    200: {
      description: 'The settled action: `approved` with its `result`, or `failed` with the reason.',
      schema: McpConfirmationResourceSchema,
    },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    404: NOT_FOUND,
    409: CONFLICT,
    429: RATE_LIMITED,
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});

export const denyMcpConfirmationContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/mcp-confirmations/{id}/deny',
  operationId: 'denyMcpConfirmation',
  summary: 'Deny a pending publish action',
  description: 'Declines the action; it never runs.' + JWT_ONLY_NOTE,
  tags: TAGS,
  auth: 'jwtOnly',
  pathParams: McpConfirmationParamSchema,
  responses: {
    200: { description: 'The declined action.', schema: McpConfirmationResourceSchema },
    401: { description: 'Missing or invalid JWT.', schema: ApiErrorSchema },
    404: NOT_FOUND,
    409: CONFLICT,
    429: RATE_LIMITED,
  },
  codeSample: { authToken: '<access_token>', streaming: false },
});
