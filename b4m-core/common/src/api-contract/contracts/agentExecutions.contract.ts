import { z } from 'zod';
import { defineEndpoint } from '../defineEndpoint';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
import {
  AgentExecutionStartRequestSchema,
  AgentExecutionAckSchema,
  AgentExecutionStatusResponseSchema,
  AgentExecutionIdParamSchema,
} from '../../schemas/agentExecution';
import { BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION } from '../../schemas/billingOrganization';
import { ApiErrorSchema, BillingOrganizationForbiddenErrorSchema } from '../../schemas/chat';
import { NeedsConfirmationResponseSchema } from '../../schemas/mcpConfirmations';
import {
  ACCOUNT_TRUST_REQUIRED_ERROR_CODE,
  BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
} from '../../apiErrorCodes';

/** The start route admits no model: a model the plan does not cover fails the run, so its refusal is not declared. */
const AgentExecutionStartForbiddenErrorSchema = BillingOrganizationForbiddenErrorSchema.omit({ reason: true }).extend({
  errorCode: z
    .enum([
      ...BillingOrganizationForbiddenErrorSchema.shape.errorCode
        .unwrap()
        .exclude([MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE]).options,
      ACCOUNT_TRUST_REQUIRED_ERROR_CODE,
    ])
    .optional(),
  trustReason: z.enum(['email_unverified', 'not_yet_trusted', 'paid_standing_required']).optional(),
  trustedAfter: z.iso.datetime().optional(),
});

/**
 * Contracts for the agent-executor (ReAct) pipeline over REST.
 *
 * This is the pipeline behind the product UI's Agent Mode toggle, which until now was
 * reachable only over the `agent_execute` WebSocket route - so an API-key caller could
 * reproduce a chat turn (`POST /api/chat`) but not an agent run. `POST /api/chat` runs
 * a different pipeline and cannot substitute: it is a single completion, not a
 * tool-using ReAct loop.
 *
 * Long-running work follows CONVENTIONS.md section 4: start returns `202` plus a job
 * resource, and the caller polls `GET /api/v1/agent-executions/{id}`. There is no
 * `wait: true` escape here - a ReAct run can span multiple Lambda handoffs and has no
 * bounded duration to block on.
 */
export const startAgentExecutionContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/agent-executions',
  operationId: 'startAgentExecution',
  summary: 'Start an agent execution',
  description:
    'Runs the tool-using agent (ReAct) loop against a session - the same pipeline the product ' +
    "UI's Agent Mode toggle dispatches to, and the REST equivalent of the `agent_execute` " +
    'WebSocket command. The run is asynchronous: this returns `202` with an execution id, and ' +
    'the caller polls `GET /api/v1/agent-executions/{id}` until `status` is terminal ' +
    '(`completed`, `failed`, or `aborted`). Nothing is streamed back over REST - for live ' +
    'iteration events, use the WebSocket route instead. Omit `agent_id` to get the profile the ' +
    "session's own surface resolves to, which is what reproduces the in-app toggle. The final " +
    'reply is also written to the session as a normal chat message, so it appears in history. ' +
    'Naming a tool in `tools` also PRE-APPROVES it for the run: there is no interactive client to ' +
    'answer a permission prompt, so a run that calls an approval-gated tool you did not name fails ' +
    'with that tool named in `error` rather than hanging. An MCP key never gets outbound tools on its own: they ' +
    'are denied (a call fails the run, naming the tool) unless named in `tools` and approved by the key owner, ' +
    'and its run gets no user MCP servers, connectors or agent delegation. Authenticate with an API key ' +
    '(`b4m_live_`) or a JWT.',
  tags: ['AI'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
  request: AgentExecutionStartRequestSchema,
  requestExample: { session_id: '<sessionId>', message: 'Audit this data set and summarize what stands out.' },
  // Served by baseApi (via nextRouteForContract), so apiKeyRateLimit sets the windowed
  // X-RateLimit-* headers on API-key responses (not the injected 401/403; CONVENTIONS.md section 6).
  emitsRateLimitHeaders: true,
  responses: {
    202: {
      description:
        'Run accepted and dispatched: poll `tracking_info.poll_url` for status and the answer. Or, for an MCP key ' +
        'that named outbound `tools` (`web_search`, `web_fetch`, `deep_research`, `blog_*`), `status: ' +
        'needs_confirmation`: nothing started yet. The run starts with those tools only once the key owner approves ' +
        'it at `confirm_url`; poll `GET /api/v1/mcp-confirmations/{id}`, whose `result.execution_id` names the run.',
      schema: AgentExecutionAckSchema.or(NeedsConfirmationResponseSchema),
    },
    400: {
      description: `No usable default chat model is configured and none was supplied. ${BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION}`,
      schema: ApiErrorSchema,
    },
    403: {
      description:
        'The API key holds neither the `ai:chat` nor the `ai:generate` scope, or it sent `file_ids` or ' +
        '`session_file_ids` without the `files:read` scope, or an organization-billed API key ' +
        `names any organization but its own (\`errorCode: ${BILLING_ORGANIZATION_MISMATCH_ERROR_CODE}\`), ` +
        'or a non-admin caller sent `confidence_overrides`, or an API-key caller named built-in `tools` the billed ' +
        `organization does not allow (\`errorCode: ${ORG_TOOL_NOT_ALLOWED_ERROR_CODE}\`), or an MCP key named ` +
        '`delegate_to_agent`, or a media tool without `ai:generate`, or a connector named an outbound tool, ' +
        'or the account does not meet the outbound-action trust requirements.',
      schema: AgentExecutionStartForbiddenErrorSchema,
    },
    404: {
      description:
        'No session with the given `session_id` is owned by the caller, or `organization_id` names an ' +
        'organization the caller does not belong to. "Exists but is not yours" is reported as 404 too, ' +
        'so neither session ids nor org membership can be probed through this endpoint.',
      schema: ApiErrorSchema,
    },
    409: {
      description:
        'The caller already has the maximum number of agent runs in flight - a per-user cap shared with ' +
        'runs started from the product UI. Wait for one to reach a terminal status before starting ' +
        'another, or stop one with `POST /api/v1/agent-executions/{id}/cancel`.',
      schema: ApiErrorSchema,
    },
    429: {
      description:
        'Rate limit exceeded, or the free-tier daily allowance is used up (`errorCode: "daily_free_limit_reached"`).',
      schema: ApiErrorSchema,
      headers: { 'Retry-After': 'Seconds to wait before retrying.' },
    },
    502: {
      description:
        'The executor could not be dispatched. When dispatch_unconfirmed is true, poll execution_id before ' +
        'starting another run.',
      schema: ApiErrorSchema.extend({
        dispatch_unconfirmed: z.literal(true).optional(),
        execution_id: z.string().optional(),
      }),
    },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: { session_id: '<sessionId>', message: 'Audit this data set and summarize what stands out.' },
  },
});

export const getAgentExecutionContract = defineEndpoint({
  method: 'get',
  path: '/api/v1/agent-executions/{id}',
  operationId: 'getAgentExecution',
  summary: 'Get an agent execution',
  description:
    'Returns the status, reasoning trace, and (once terminal) the final answer of a run started by ' +
    '`POST /api/v1/agent-executions`. `steps` grows while the run is in flight, so polling this ' +
    'endpoint is also how a REST caller follows the loop. Safe (GET) requests on this route are ' +
    'exempt from the per-day API-key quota: a poll consumes no daily slot, and only the per-minute ' +
    "burst limit applies. For a caller who only holds a share on the run's session, `observation` steps " +
    'keep their place in the trace but their `content` is empty.',
  tags: ['AI'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
  pathParams: AgentExecutionIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The execution, its trace, and its answer if it has finished.',
      schema: AgentExecutionStatusResponseSchema,
    },
    404: {
      description: 'No execution with that id is visible to the caller.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: {},
  },
});

export const cancelAgentExecutionContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/agent-executions/{id}/cancel',
  operationId: 'cancelAgentExecution',
  summary: 'Cancel an agent execution',
  description:
    'Stops a run started by `POST /api/v1/agent-executions` and returns it in the same shape as ' +
    '`GET /api/v1/agent-executions/{id}` - the REST equivalent of the `abort` command of the ' +
    '`agent_execute` WebSocket route. The stop cascades to the subagent the run is waiting on, to ' +
    'its DAG children and to its background children. A run that is paused or waiting (on a ' +
    'permission, a subagent or DAG children) is `aborted` at once and returned with `200`. A run ' +
    'whose executor is mid-iteration stops at its next iteration boundary: that returns `202` with ' +
    'the current status, and the caller polls `GET /api/v1/agent-executions/{id}` until `status` ' +
    'is terminal (`completed`, `failed` or `aborted`): a run may finish its last iteration before it ' +
    'stops. A run that already finished is returned unchanged with `200`; only its children still ' +
    'running (the waiting subagent, DAG and background children) are stopped, so repeating a cancel ' +
    'is safe. Only the user who started the run may cancel it.',
  tags: ['AI'],
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE],
  pathParams: AgentExecutionIdParamSchema,
  emitsRateLimitHeaders: true,
  responses: {
    200: {
      description: 'The run is stopped: aborted by this request, or already finished and returned unchanged.',
      schema: AgentExecutionStatusResponseSchema,
    },
    202: {
      description:
        'Stop requested; the run is finishing its current iteration. Poll `GET /api/v1/agent-executions/{id}` ' +
        'until `status` is terminal (`completed`, `failed` or `aborted`). A run that was still `pending` ' +
        '(never picked up by an executor) may stay `pending` until the abandoned-run sweep resolves it. A run ' +
        'that reached a permission prompt while the cancel was in flight stays `awaiting_permission` until ' +
        'the permission is answered or times out.',
      schema: AgentExecutionStatusResponseSchema,
    },
    403: {
      description:
        'The API key holds neither the `ai:chat` nor the `ai:generate` scope, or the caller can read the run ' +
        "(through the run's session) but did not start it.",
      schema: ApiErrorSchema,
    },
    404: {
      description: 'No execution with that id is visible to the caller.',
      schema: ApiErrorSchema,
    },
    429: { description: 'Per-user rate limit exceeded.', schema: ApiErrorSchema },
  },
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: {},
  },
});
