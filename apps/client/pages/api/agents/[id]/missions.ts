import { Request, Response } from 'express';
import { z } from 'zod';
import { Logger } from '@bike4mind/observability';
import { agentRepository, userRepository } from '@bike4mind/database';
import { isSpendFrozenError, type IUserDocument } from '@bike4mind/common';
import { adminRoleWithheldFor } from '@bike4mind/server-utils/auth/apiKeyAdminScope';
import { isModelRequiresSubscriptionError } from '@bike4mind/services/llm/modelAdmission';
import { resolveSelectedBillingOrgId } from '@bike4mind/server-utils/billing/resolveRequestPayer';
import {
  assertOwnerCanFundWake,
  isInsufficientCredits,
  MissionModelRefusedError,
  MissionPayerLostError,
  resolveMissionPayer,
} from '@bike4mind/server-utils/deepAgent/wakeMetering';
import { ForbiddenError, NotFoundError } from '@bike4mind/utils';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import { baseApi } from '@server/middlewares/baseApi';
import { assertAgentsReadScope, assertAgentsWriteScope, AGENTS_READ_OR_WRITE_SCOPES } from '@server/agents/agentScopes';
import {
  assertAgentAccess,
  type AgentAccess,
  type AgentAccessShape,
  type AgentCaller,
} from '@server/agents/assertAgentAccess';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
import { blockedAtZeroTierLimit } from '@server/middlewares/perUserRateLimit';
// Direct file imports (NOT the @server/deepAgent barrel - its subtree pulls the
// Lambda-runtime import graph, which deadlocks module init under Next dev).
import {
  discardEnrolledMission,
  enrollMissionForAgent,
  listMissionsForAgent,
} from '@bike4mind/server-utils/deepAgent/missions';
import { canCreateMissions } from '@bike4mind/server-utils/deepAgent/missionAccess';
import { MongoDeepAgentStore } from '@bike4mind/server-utils/deepAgent/store';
import { runMissionFirstWake } from '@bike4mind/server-utils/deepAgent/firstWake';
import { createTurnFeatureReporter } from '@bike4mind/server-utils/analytics/featureOperations';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';

/**
 * /api/agents/[id]/missions - Missions of an existing B4M Agent.
 *
 * GET  -> mission roster for the agent (owner, shared user, or admin).
 * POST -> create a mission (goal + options) and run its FIRST wake inline,
 *        inheriting the agent's persona + tool policy. Admin/dev gated while
 *        the feature matures (same gate as /api/deep-agent/spin); credit
 *        enforcement relaxes this in M5.
 */
const CreateMissionInputSchema = z.object({
  goal: z.string().min(1).max(4000),
  role: z.string().min(1).max(120).optional(),
  successCriteria: z.array(z.string().min(1)).max(20).optional(),
  enableTools: z.boolean().optional(),
  modelId: z.string().optional(),
});

// One body for a missing agent and one the caller cannot reach, so the response never confirms the id exists.
const AGENT_NOT_FOUND_MESSAGE = 'Agent not found';

type AccessDenial = 'not-found' | 'forbidden';

// Maps the throwing `assertAgentAccess` to a value so a missing and a hidden agent share one 404 body.
// Admins see any agent that exists.
function agentAccessDenial(
  agent: AgentAccessShape | null | undefined,
  caller: AgentCaller,
  isAdmin: boolean | undefined,
  access: AgentAccess
): AccessDenial | undefined {
  if (!agent) return 'not-found';
  if (isAdmin) return undefined;
  try {
    assertAgentAccess(agent, caller, access);
    return undefined;
  } catch (error) {
    if (error instanceof NotFoundError) return 'not-found';
    if (error instanceof ForbiddenError) return 'forbidden';
    throw error;
  }
}

// baseApi's scope gate is per route, so it admits either agents scope and each method asserts its own.
const handler = baseApi({ requiredScopes: AGENTS_READ_OR_WRITE_SCOPES })
  .use(
    rateLimit({ limit: blockedAtZeroTierLimit(process.env.NODE_ENV === 'development' ? 30 : 5), windowMs: 60 * 1000 })
  )
  .get(async (req: Request, res: Response) => {
    assertAgentsReadScope(req);
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'no authenticated user' });
    const b4mAgentId = String(req.query.id || '');
    if (!b4mAgentId) return res.status(400).json({ error: 'agent id required' });

    const agent = await agentRepository.findById(b4mAgentId);
    if (agentAccessDenial(agent, req.user!, req.user?.isAdmin, 'view')) {
      return res.status(404).json({ error: AGENT_NOT_FOUND_MESSAGE });
    }

    const missions = await listMissionsForAgent(b4mAgentId);
    return res.json({ missions });
  })
  .post(async (req: Request, res: Response) => {
    assertAgentsWriteScope(req);
    // Authenticate (401) before authorizing (403) - consistent with the rest of
    // the API; otherwise a missing/expired session is masked as a 403.
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'no authenticated user' });

    if (!canCreateMissions(req.user!)) return res.status(403).json({ error: 'admin/developer access required' });

    const b4mAgentId = String(req.query.id || '');
    if (!b4mAgentId) return res.status(400).json({ error: 'agent id required' });

    const parsed = CreateMissionInputSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
    }
    const input = parsed.data;

    const agent = await agentRepository.findById(b4mAgentId);
    const denial = agentAccessDenial(agent, req.user!, req.user?.isAdmin, 'own');
    if (denial === 'not-found') return res.status(404).json({ error: AGENT_NOT_FOUND_MESSAGE });
    if (denial === 'forbidden') {
      return res.status(403).json({ error: "You don't have permission to create missions for this agent" });
    }

    // Refuse before enrolling: a first wake refused for credits would leave an orphan charter behind.
    const agentOwnerUserId = agent!.userId;
    const missionOwnerUserId = agentOwnerUserId ?? userId;
    const owner = missionOwnerUserId === userId ? req.user! : await userRepository.findById(missionOwnerUserId);
    if (!owner) return res.status(404).json({ error: AGENT_NOT_FOUND_MESSAGE });

    // Only the agent's owner can select the account for a mission.
    const selected = agentOwnerUserId === userId ? await resolveSelectedBillingOrgId(req) : undefined;
    const billingOrganizationId = await resolveMissionPayer(owner, selected);
    const logger = new Logger({ metadata: { component: 'agent-missions', b4mAgentId } });
    await assertOwnerCanFundWake(owner as IUserDocument, logger, billingOrganizationId, input.modelId);

    const t0 = Date.now();

    try {
      const store = new MongoDeepAgentStore();
      const { missionId } = await enrollMissionForAgent(
        {
          b4mAgentId,
          callerUserId: userId,
          callerIsAdmin: req.user?.isAdmin,
          expectedOwnerUserId: missionOwnerUserId,
          apiKeyModelAdmission: req.apiKeyInfo
            ? { adminRoleWithheld: adminRoleWithheldFor(req.apiKeyInfo) }
            : undefined,
          billingOrganizationId,
          goal: input.goal,
          role: input.role,
          successCriteria: input.successCriteria,
        },
        store
      );

      // First wake inline so the mission is born alive (cron is the steady
      // state). Shared with the chat `create_mission` tool via runMissionFirstWake.
      const startedBy = { userId, ...requestOrigin(req) };
      const toolFeatures = createTurnFeatureReporter(startedBy, logger);
      const outcome = await runMissionFirstWake(missionId, {
        logger,
        modelId: input.modelId,
        enableTools: input.enableTools,
        userId,
        onFeatureUsed: toolFeatures.onFeatureUsed,
        startedBy,
      })
        .catch(async (error: unknown) => {
          // The charter exists but the mission never went live (e.g. 422 credits or a refusal).
          await discardEnrolledMission(missionId).catch((cleanupError: unknown) =>
            logger.error('create_mission: failed to discard mission after first-wake failure', cleanupError as Error)
          );
          throw error;
        })
        .finally(toolFeatures.flush);
      await recordRequestFeatureUsed(req, 'deep_agent_run');

      return res.json({
        missionId,
        latency_ms: Date.now() - t0,
        episode: {
          id: outcome.episode.id,
          policy: outcome.episode.policyDecision,
          actionsTaken: outcome.episode.actionsTaken,
          reflection: outcome.episode.reflection,
          scopeLocks: outcome.episode.scopeLocks,
          tokensSpent: outcome.episode.tokensSpent,
        },
        handoff: {
          wakeCount: outcome.handoff.wakeCount,
          nextIntendedAction: outcome.handoff.nextIntendedAction,
        },
      });
    } catch (error) {
      // Backstop for a delete/ownership race between the pre-check and enrollMissionForAgent; also wraps runMissionFirstWake.
      const message = (error as Error).message;
      if (/not your agent|no agent /.test(message)) return res.status(404).json({ error: AGENT_NOT_FOUND_MESSAGE });
      if (isInsufficientCredits(error)) return res.status(422).json({ error: message });
      // The shared error handler serves its 403 envelope (errorCode, frozenScope, frozenAt).
      if (isSpendFrozenError(error) || isModelRequiresSubscriptionError(error)) throw error;
      if (
        isAiAccessRefusal(error) ||
        error instanceof MissionPayerLostError ||
        error instanceof MissionModelRefusedError
      ) {
        return res.status(403).json({ error: message });
      }
      logger.error('mission create failed', error as Error);
      return res.status(500).json({ error: message });
    }
  });

export default handler;
