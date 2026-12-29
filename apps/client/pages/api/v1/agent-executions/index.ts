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

import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import { getSettingsMap, getSettingsValue } from '@bike4mind/utils';
import { adminSettingsRepository } from '@bike4mind/database';
import { startAgentExecutionContract } from '@bike4mind/common';
import { nextRouteForContract } from '@server/middlewares/defineNextRoute';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { resolveUserRateLimitPerMin } from '@bike4mind/server-utils/utils/userRateTier';
import { isChatModelUsable, resolveDefaultChatModel } from '@bike4mind/server-utils/utils/chatCompletionDefaults';
import { resolveCallerDefaultModel } from '@server/utils/callerModelList';
import { apiKeyBillingOrgId } from '@server/billing/apiKeyBillingOrg';
import { startAgentExecution } from '@server/utils/startAgentExecution';
import { isInProcessDispatch } from '@server/mcp/hosted/dispatchMarker';
import { isMcpKey } from '@server/mcp/hosted/credential';
import {
  agentRunStartInput,
  assertAgentRunStarted,
  mcpAgentRunToolPolicy,
  refuseNeverGrantedTools,
  requestAgentRunConfirmation,
  type McpAgentRunToolPolicy,
} from '@server/services/publish/agentRunConfirmation';
import { assertAiAccessAllowed } from '@bike4mind/server-utils/auth/assertAiAccessAllowed';
import { assertFilesReadScope } from '@bike4mind/server-utils/files/fileScopes';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';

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
      viaApiKey: Boolean(req.apiKeyInfo),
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

  // An MCP key acts from outside the app, so its run gets no outbound tools unless the owner approves the ones it
  // names, and no user integrations (agentRunConfirmation.ts; pages/api/chat.ts holds the same rule for chat).
  let mcpPolicy: McpAgentRunToolPolicy | undefined;
  if (isInProcessDispatch(req) || isMcpKey(req.apiKeyInfo)) {
    mcpPolicy = mcpAgentRunToolPolicy(req, body.tools);
    refuseNeverGrantedTools(mcpPolicy.refused);
    if (mcpPolicy.needsApproval.length > 0) {
      await requestAgentRunConfirmation({
        user: req.user,
        request: req,
        apiKeyInfo: req.apiKeyInfo,
        body,
        model,
        outboundTools: mcpPolicy.needsApproval,
        client: requestOrigin(req).client,
        logger: req.logger,
      });
    }
  }

  // Billing target is an explicit, opt-in choice: omitted means the run is billed to
  // the caller personally, unless an org-billed key is calling, which always bills its
  // own org. Both rules live in `startAgentExecution` - one gate, shared with the
  // WebSocket transport, rather than a second one here that would disagree with it.
  const result = await startAgentExecution(
    { ...agentRunStartInput(req.user.id, body, model, req.apiKeyInfo, mcpPolicy), ...requestOrigin(req) },
    req.logger
  );
  assertAgentRunStarted(result);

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
