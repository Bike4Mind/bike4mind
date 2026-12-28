import { z } from 'zod';
import { defineEndpoint } from '../defineEndpoint';
// Import the specific schema files, NOT the barrel (`../../schemas`): the barrel
// re-exports actions.ts, which imports @bike4mind/hearth, whose dist is absent in
// the CI openapi job (install-only, no build) and crashes generation.
import { ToolExecutionRequestSchema, ToolExecutionResponseSchema } from '../../schemas/tools';
import { ApiErrorSchema } from '../../schemas/chat';

/**
 * Contract for POST /api/ai/v1/tools - server-side tool execution.
 *
 * JWT-only (API keys are rejected): the handler runs `verifyJwtToken` only, so
 * `auth: 'jwtOnly'` and no `scopes`. Served by a Lambda Function URL in prod
 * (apps/workers/src/cli/tools.ts via defineLambdaRoute) and a thin Next route in
 * local dev (apps/client/pages/api/ai/v1/tools.ts). Rate-limited to 100
 * requests/hour. A separate surface from the API-key-callable /api/v1/tools/* contracts
 * (webTools.contract.ts), which run the same three web tools one route each.
 */
export const executeToolContract = defineEndpoint({
  method: 'post',
  path: '/api/ai/v1/tools',
  operationId: 'executeTool',
  summary: 'Execute a server-side tool',
  description:
    'Runs one of the built-in server-side tools (`weather_info`, `web_search`, `web_fetch`, `decide`, ' +
    '`search_messages`, `read_message`, `read_thread`, `find_user`) and ' +
    'returns its result as JSON. Authenticate with a JWT access token only - API keys are NOT ' +
    'accepted on this endpoint. To call `web_search`, `web_fetch` or `weather_info` with an API key, use ' +
    '`POST /api/v1/tools/web-search`, `/api/v1/tools/web-fetch` or `/api/v1/tools/weather`. Rate-limited to 100 requests/hour per user, counted separately from ' +
    "other endpoints. `web_search` and `web_fetch` are billed per call from the caller's credits (or " +
    "their organization's), and refused with a 422 `insufficient_credits` before the provider is called, or " +
    'with a 403 `spend_frozen` when spending is paused. ' +
    '`search_messages`, `read_message`, `read_thread` and `find_user` read Slack through the Slack account the ' +
    'caller linked in Bike4Mind; without a connected account the result says so. Slack content is returned in ' +
    'the response and not stored. ' +
    '`request_id` echoes the X-Request-ID response header.',
  tags: ['AI'],
  auth: 'jwtOnly',
  request: ToolExecutionRequestSchema,
  requestExample: { toolName: 'web_search', input: { query: 'how to reset a password' } },
  responses: {
    200: {
      description: 'Tool executed successfully (`success` is always true here).',
      schema: ToolExecutionResponseSchema,
      example: {
        success: true,
        result: { summary: 'Top results for the query.' },
        executionTimeMs: 842,
        request_id: 'abc-123',
      },
    },
    400: { description: 'Malformed JSON body.', schema: ApiErrorSchema },
    401: { description: 'Missing or invalid JWT (an API key is rejected here).', schema: ApiErrorSchema },
    403: {
      description:
        'Valid JWT, but the account is suspended or has a dispute pending, or a billed tool call was refused ' +
        'because spending is paused for the account or its organization (`success: false`, ' +
        '`errorCode: "spend_frozen"`; not retryable until the pause is lifted).',
      schema: z.union([ToolExecutionResponseSchema, ApiErrorSchema]),
      bespokeErrorShape:
        'A billed tool call refused by a spend freeze returns the full ToolExecutionResponse (success: false), ' +
        'not an error envelope.',
    },
    422: {
      description:
        'Request body failed validation, or the caller cannot afford a billed tool call (`success: false`, ' +
        '`errorCode: "insufficient_credits"`).',
      schema: z.union([ToolExecutionResponseSchema, ApiErrorSchema]),
      bespokeErrorShape:
        'A refused billed tool call returns the full ToolExecutionResponse (success: false), not an error envelope.',
    },
    429: { description: 'Rate limit exceeded (100 requests/hour per user for this endpoint).', schema: ApiErrorSchema },
    // Two 500 shapes: a failed-but-executed tool returns the full ToolExecutionResponse
    // (`success: false` with `error`); an unexpected throw is shaped by defineLambdaRoute
    // into the bare error envelope. Model both so neither trips the adapter's response
    // check.
    500: {
      description: 'Tool execution failed (`success: false` with `error`) or an unexpected server error.',
      schema: z.union([ToolExecutionResponseSchema, ApiErrorSchema]),
      bespokeErrorShape:
        'A tool that ran but failed returns the full ToolExecutionResponse (success: false), not an error envelope.',
    },
  },
  codeSample: {
    authToken: '<access_token>',
    streaming: false,
    body: { toolName: 'web_search', input: { query: 'how to reset a password' } },
  },
});
