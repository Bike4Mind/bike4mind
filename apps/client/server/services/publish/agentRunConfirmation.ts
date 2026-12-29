import {
  ApiKeyScope,
  BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
  HOSTED_MCP_DENIED_TOOL_NAMES,
  MEDIA_GENERATION_TOOL_NAMES,
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
  type AgentExecutionStartRequest,
  type ClientSurface,
} from '@bike4mind/common';
import { mcpConfirmationRepository } from '@bike4mind/database/models/content/McpConfirmationModel';
import { sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { UserApiKey } from '@bike4mind/database/models/auth/UserApiKeyModel';
import type { Logger } from '@bike4mind/observability';
import { holdsApiKeyScope, type ScopedRequest } from '@bike4mind/server-utils/middlewares/apiKeyScopeGate';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '@bike4mind/server-utils/utils/errors';
import { assertFilesReadScope } from '@bike4mind/server-utils/files/fileScopes';
import { isValidObjectId } from '@bike4mind/server-utils/utils/objectId';
import { HEADLESS_CONNECTION_ID } from '@bike4mind/server-utils/utils/headlessConnection';
import { adminRoleWithheldFor } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { assertOutboundActionAllowed } from '@server/auth/assertOutboundActionAllowed';
import {
  CONFIDENCE_OVERRIDES_FORBIDDEN,
  resolveRunOrg,
  startAgentExecution,
  type StartAgentExecutionInput,
  type StartAgentExecutionResult,
} from '@server/utils/startAgentExecution';
import { ConfirmationRequiredError } from './exposureCeiling';

/**
 * The tool policy of an agent run started with an MCP key (pages/api/v1/agent-executions/index.ts), the agent twin of
 * pages/api/chat.ts `mcpKeyDeniedTools`. Outbound tools are denied unless the run's owner approved them for this run
 * through an MCP confirmation; the executor fails a run that calls a denied tool, naming it (toolPermissions.ts).
 */

/** Outbound tools an MCP-key run may use once its owner approves them for that run. */
export const MCP_APPROVABLE_AGENT_TOOLS: readonly string[] = HOSTED_MCP_DENIED_TOOL_NAMES.filter(
  tool => tool !== 'delegate_to_agent'
);

export const CONNECTOR_AGENT_RUN_REFUSED =
  'A connector cannot give an agent run outbound tools. Start the run without them, or use an MCP API key, whose ' +
  'outbound tools the owner approves.';

export interface McpAgentRunToolPolicy {
  /** Named tools the key can never give a run: delegation always, media without ai:generate. */
  refused: string[];
  /** Named outbound tools the owner has not approved for this run. */
  needsApproval: string[];
  /** The run's `deniedTools`. */
  deniedTools: string[];
}

export function mcpAgentRunToolPolicy(
  req: ScopedRequest,
  requested: readonly string[] = [],
  approved: readonly string[] = []
): McpAgentRunToolPolicy {
  const neverGranted: readonly string[] = [
    'delegate_to_agent',
    ...(holdsApiKeyScope(req, [ApiKeyScope.AI_GENERATE]) ? [] : MEDIA_GENERATION_TOOL_NAMES),
  ];
  const granted = (tool: string) => requested.includes(tool) && approved.includes(tool);
  return {
    refused: requested.filter(tool => neverGranted.includes(tool)),
    needsApproval: requested.filter(tool => MCP_APPROVABLE_AGENT_TOOLS.includes(tool) && !approved.includes(tool)),
    deniedTools: [...neverGranted, ...MCP_APPROVABLE_AGENT_TOOLS.filter(tool => !granted(tool))],
  };
}

export function refuseNeverGrantedTools(refused: readonly string[]): void {
  if (refused.length === 0) return;
  throw new ForbiddenError(
    `An MCP key cannot give an agent run: ${refused.join(', ')}. Media tools need the ai:generate scope; ` +
      'delegation to other agents is never available.'
  );
}

/** The run's start input from the request body and the model the route resolved. */
export function agentRunStartInput(
  userId: string,
  body: AgentExecutionStartRequest,
  model: string,
  apiKeyInfo: StartAgentExecutionInput['apiKeyInfo'],
  mcpPolicy?: Pick<McpAgentRunToolPolicy, 'deniedTools'>
): StartAgentExecutionInput {
  return {
    userId,
    sessionId: body.session_id,
    // Back-reference the session, matching what the WebSocket client sends. The
    // prompt Quest the service creates is a separate, real id, returned by the route.
    questId: body.session_id,
    query: body.message,
    model,
    // No WebSocket peer on this transport: the caller polls instead of streaming.
    connectionId: HEADLESS_CONNECTION_ID,
    organizationId: body.organization_id,
    agentId: body.agent_id,
    enabledTools: body.tools,
    apiKeyInfo,
    maxIterations: body.max_iterations,
    messageFileIds: body.file_ids,
    sessionFabFileIds: body.session_file_ids,
    temperature: body.temperature,
    maxTokens: body.max_tokens,
    thinking: body.thinking,
    enableMementos: body.enable_mementos,
    enableLattice: body.enable_lattice,
    enableArtifacts: body.enable_artifacts,
    publicLakes: body.public_lakes,
    confidenceOverrides: body.confidence_overrides,
    // No `routingSource`: that field records which UI signal routed a send to the
    // agent pipeline, and a REST caller chose the pipeline outright.
    // An MCP key acts from outside the app: no user MCP servers, connectors or delegation, as in chat.
    ...(mcpPolicy && { deniedTools: mcpPolicy.deniedTools, disableUserIntegrations: true }),
  };
}

/** Maps a refused start onto the HTTP error both the route and a confirmed replay answer with. */
export function assertAgentRunStarted(
  result: StartAgentExecutionResult
): asserts result is Extract<StartAgentExecutionResult, { ok: true }> {
  if (result.ok) return;
  switch (result.reason) {
    case 'session_not_found':
      // Also covers "exists but is not yours" - deliberately indistinguishable, so
      // the endpoint cannot be used to probe which session ids exist.
      throw new NotFoundError('Session not found');
    case 'organization_not_found':
      // Same reasoning as the session case: membership cannot be probed.
      throw new NotFoundError('Organization not found');
    case 'billing_organization_mismatch':
      throw new ForbiddenError(result.message, { errorCode: BILLING_ORGANIZATION_MISMATCH_ERROR_CODE });
    case 'org_tool_not_allowed':
      throw new ForbiddenError(result.message, { errorCode: ORG_TOOL_NOT_ALLOWED_ERROR_CODE });
    case 'billing_key_stale':
      throw new BadRequestError(result.message);
    case 'confidence_overrides_forbidden':
      throw new ForbiddenError(result.message);
    case 'concurrent_limit':
      throw new ConflictError(result.message);
    case 'dispatch_failed':
      throw new BadGatewayError(
        result.message,
        result.dispatchUnconfirmed && result.executionId
          ? { dispatch_unconfirmed: true, execution_id: result.executionId }
          : undefined
      );
  }
}

interface FrozenAgentRun {
  body: AgentExecutionStartRequest;
  model: string;
  approvedTools: string[];
  /** The client the run was asked for from. Usage analytics only; absent on runs frozen before it was stored. */
  client?: ClientSurface;
}

/**
 * Freezes an MCP key's agent run that names outbound tools, for its owner to approve, and throws the 202
 * needs_confirmation. executeMcpConfirmation.ts replays an approved one through replayAgentRunConfirmation. Only a
 * UserApiKey can be replayed, so a connector (whose keyId is a grant id) is refused here, as a notebook delete is.
 */
export async function requestAgentRunConfirmation(input: {
  user: NonNullable<Parameters<typeof assertOutboundActionAllowed>[0]>;
  request?: Parameters<typeof assertOutboundActionAllowed>[1];
  apiKeyInfo: StartAgentExecutionInput['apiKeyInfo'];
  body: AgentExecutionStartRequest;
  model: string;
  outboundTools: string[];
  client?: ClientSurface;
  logger: Logger;
}): Promise<never> {
  const credentialKeyId = input.apiKeyInfo?.keyId ?? '';
  if (!isValidObjectId(credentialKeyId) || !(await UserApiKey.exists({ _id: credentialKeyId }))) {
    throw new ForbiddenError(CONNECTOR_AGENT_RUN_REFUSED);
  }
  const userId = input.user.id;
  // The same 404 the run would give, so a key cannot park a confirmation on someone else's notebook.
  if (!(await sessionRepository.findByIdAndUserId(input.body.session_id, userId))) {
    throw new NotFoundError('Session not found');
  }
  // The refusals the start would give, so the owner is never asked to approve a run that cannot start.
  if (input.body.confidence_overrides && adminRoleWithheldFor(input.apiKeyInfo)) {
    assertAgentRunStarted(CONFIDENCE_OVERRIDES_FORBIDDEN);
  }
  const org = await resolveRunOrg(
    {
      userId,
      apiKeyInfo: input.apiKeyInfo,
      organizationId: input.body.organization_id,
      enabledTools: input.body.tools,
    },
    input.logger
  );
  if (!org.ok) assertAgentRunStarted(org);
  await assertOutboundActionAllowed(input.user, input.request);
  const frozen: FrozenAgentRun = {
    body: input.body,
    model: input.model,
    approvedTools: input.outboundTools,
    ...(input.client && { client: input.client }),
  };
  const pending = await mcpConfirmationRepository.create({
    userId,
    credentialKeyId,
    operation: 'startAgentExecution',
    publicId: null,
    frozen: { params: frozen },
    summary: { title: input.outboundTools.join(', '), to: 'private' },
  });
  throw new ConfirmationRequiredError(pending);
}

/** Starts the approved run as the key would, with only the frozen outbound tools approved. */
export async function replayAgentRunConfirmation(
  userId: string,
  frozenParams: unknown,
  apiKeyInfo: NonNullable<StartAgentExecutionInput['apiKeyInfo']>,
  logger: Logger
): Promise<Record<string, unknown>> {
  const { body, model, approvedTools, client } = frozenParams as FrozenAgentRun;
  // Only an MCP key's run is frozen, so the replay holds it to explicit scopes as apiKeyAuth would.
  const credential = { ...apiKeyInfo, explicitScopeOnly: true };
  const keyRequest: ScopedRequest = { apiKeyInfo: credential };
  if (body.file_ids?.length || body.session_file_ids?.length) assertFilesReadScope(keyRequest);
  const policy = mcpAgentRunToolPolicy(keyRequest, body.tools, approvedTools);
  refuseNeverGrantedTools(policy.refused);
  const result = await startAgentExecution(
    { ...agentRunStartInput(userId, body, model, credential, policy), ...(client && { client }) },
    logger
  );
  assertAgentRunStarted(result);
  return { execution_id: result.executionId, session_id: body.session_id };
}
