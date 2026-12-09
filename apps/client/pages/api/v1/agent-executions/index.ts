/**
 * POST /api/v1/agent-executions - start a tool-using agent (ReAct) run over REST.
 *
 * The REST twin of the `agent_execute` WebSocket `start` command, and the reason this
 * exists: the agent pipeline was previously reachable only over WebSocket, so an
 * API-key caller could reproduce a chat turn but not an agent run. Both transports go
 * through `startAgentExecution`, so the guards and the documents they create are the
 * same; this handler only resolves REST-shaped defaults (model, billing org) and maps
 * the service's outcome onto HTTP.
 *
 * Auth mode, scopes and body validation all come from `startAgentExecutionContract`.
 */

import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  BadGatewayError,
} from '@bike4mind/server-utils/utils/errors';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { adminSettingsRepository } from '@bike4mind/database';
import {
  BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
  startAgentExecutionContract,
} from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import { isChatModelUsable, resolveDefaultChatModel } from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { resolveCallerDefaultModel } from '@server/utils/callerModelList';
import { apiKeyBillingOrgId } from '@bike4mind/server-utils/billing/apiKeyBillingOrg';
import { startAgentExecution } from '@bike4mind/server-utils/utils/startAgentExecution';
import { HEADLESS_CONNECTION_ID } from '@bike4mind/server-utils/utils/headlessConnection';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { assertFilesReadScope } from '@bike4mind/server-utils/files/fileScopes';

const handler = nextRouteForContract(startAgentExecutionContract, {
  rateLimit: rateLimit({
    limit: req => resolveUserRateLimitPerMin(req.user, req),
    windowMs: 60 * 1000,
  }),
}).post(async (req, res) => {
  assertAiAccessAllowed(req.user);
  const body = req.validated;
  // The run reads attached files with the key owner's own access, so attaching them is a files read.
  if (body.file_ids?.length || body.session_file_ids?.length) assertFilesReadScope(req);

  // Same model-resolution ladder as POST /api/chat: an explicit model wins, else the
  // admin default, which on a local-only self-host box may itself need a fallback - so
  // only probe when nothing was supplied.
  let model = body.model;
  if (!model) {
    const settings = await getSettingsMap({ adminSettings: adminSettingsRepository });
    const resolved = await resolveDefaultChatModel({
      configuredModel: getSettingsValue('DefaultAPIModel', settings),
      userId: req.user.id,
      logger: req.logger,
    });
    // A free account must not start on a paid-only admin default.
    // Resolved under the org the run bills (startAgentExecution's rule), so an org-disallowed default
    // falls back here instead of being refused by the executor. Membership is checked there before any run starts.
    model = await resolveCallerDefaultModel(resolved.model, req.user, req.logger, {
      organizationId: apiKeyBillingOrgId(req.apiKeyInfo) ?? body.organization_id ?? null,
    });
    // Self-host guard: apiKeys/models are populated only there. Fail fast with
    // actionable guidance rather than a cryptic error deep inside the executor.
    if (resolved.apiKeys && resolved.models) {
      const info = resolved.models.find(m => m.id === model);
      if (!isChatModelUsable(resolved.apiKeys, info, req.logger)) {
        throw new BadRequestError(
          'No usable default chat model is configured. Set a provider key (e.g. ANTHROPIC_API_KEY) in ' +
            '.env.selfhost, enable local models via OLLAMA_BASE_URL, or pass an explicit "model" from GET /api/models.'
        );
      }
    }
  }

  // Billing target is an explicit, opt-in choice: omitted means the run is billed to
  // the caller personally, unless an org-billed key is calling, which always bills its
  // own org. Both rules live in `startAgentExecution` - one gate, shared with the
  // WebSocket transport, rather than a second one here that would disagree with it.
  const result = await startAgentExecution(
    {
      userId: req.user.id,
      sessionId: body.session_id,
      // Back-reference the session, matching what the WebSocket client sends. The
      // prompt Quest the service creates is a separate, real id, returned below.
      questId: body.session_id,
      query: body.message,
      model,
      // No WebSocket peer on this transport: the caller polls instead of streaming.
      connectionId: HEADLESS_CONNECTION_ID,
      organizationId: body.organization_id,
      agentId: body.agent_id,
      enabledTools: body.tools,
      apiKeyInfo: req.apiKeyInfo,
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
      // agent pipeline, and a REST caller chose the pipeline outright. Its enum has no
      // value for "the API asked", and inventing one would be rejected by the Quest
      // schema and swallowed as a best-effort write failure.
    },
    req.logger
  );

  if (!result.ok) {
    switch (result.reason) {
      case 'session_not_found':
        // Also covers "exists but is not yours" - deliberately indistinguishable, so
        // the endpoint cannot be used to probe which session ids exist.
        throw new NotFoundError('Session not found');
      case 'organization_not_found':
        // Same reasoning as the session case: "no such org" and "not your org" are one
        // response, so membership cannot be probed.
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
        throw new BadGatewayError(result.message);
    }
  }

  return res.status(202).json({
    id: result.executionId,
    status: 'pending' as const,
    session_id: body.session_id,
    model,
    timestamp: new Date().toISOString(),
    tracking_info: {
      execution_id: result.executionId,
      ...(result.questId ? { quest_id: result.questId } : {}),
      poll_url: `/api/v1/agent-executions/${result.executionId}`,
    },
  });
});

export default handler;
