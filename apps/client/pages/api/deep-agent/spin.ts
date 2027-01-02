import { Request, Response } from 'express';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { Logger } from '@bike4mind/observability';
import { isSpendFrozenError } from '@bike4mind/common';
import type { CompletionMeter } from '@bike4mind/services';
import { isModelRequiresSubscriptionError } from '@bike4mind/services/llm/modelAdmission';
import { isAiAccessRefusal } from '@bike4mind/services/userService/accountState';
import { baseApi } from '@server/middlewares/baseApi';
import { rateLimit } from '@bike4mind/server-utils/middlewares/rateLimit';
// The wake deps are assembled inline because buildDefaultWakeDeps lives in
// apps/workers/src/deepAgent/wakeHandler.ts, which apps/client cannot import.
import { createReActRunAct, noopRunAct, runWakeCycle, type WakeDeps } from '@bike4mind/agents';
import '@bike4mind/server-utils/deepAgent/contributedToolbelts';
import { enrollDeepAgent } from '@bike4mind/server-utils/deepAgent/enroll';
import { resolveSelectedBillingOrgId } from '@bike4mind/server-utils/billing/resolveRequestPayer';
import { MongoDeepAgentStore } from '@bike4mind/server-utils/deepAgent/store';
import { LlmWakeSteps } from '@bike4mind/server-utils/deepAgent/llmSteps';
import { createDeepAgentToolMaterializer } from '@bike4mind/server-utils/deepAgent/toolMaterializer';
import { DEFAULT_WAKE_MODEL_ID, resolveDeepAgentBackend } from '@bike4mind/server-utils/deepAgent/resolveBackend';
import { loadLinkedAgentContext } from '@bike4mind/server-utils/deepAgent/missions';
import { bridgeWakeToSession } from '@bike4mind/server-utils/deepAgent/missionSessionBridge';
import {
  isInsufficientCredits,
  MISSION_PAYER_LOST_BLOCKER,
  MissionModelRefusedError,
  MissionPayerLostError,
  missionWakeMeter,
  pauseMission,
  resolveMissionPayer,
  userAiAccessDenial,
} from '@bike4mind/server-utils/deepAgent/wakeMetering';
import { resolveThinkingVisibilityForUserId } from '@bike4mind/server-utils/utils/thinkingVisibility';
import { createTurnFeatureReporter } from '@bike4mind/server-utils/analytics/featureOperations';
import { recordRequestFeatureUsed } from '@bike4mind/server-utils/analytics/featureUsed';
import { requestOrigin } from '@bike4mind/server-utils/generationJobs/requestOrigin';

/**
 * POST /api/deep-agent/spin  (admin/dev only)
 *
 * Live test harness for the Deep Agent loop. Enrolls a fresh agent owned by the
 * caller, then runs ONE wake cycle synchronously (bypassing the SQS queue/cron,
 * which need a deploy) so you can see orient -> act -> reflect -> groom end to end.
 *
 * `enableTools: false` (default) -> think-only act (orient + reflect, no tools).
 * `enableTools: true` -> real ReActAgent act with the role's b4m toolbelt, run
 * as the caller. Start think-only to validate cognition, then escalate.
 */
const SpinInput = z.object({
  name: z.string().min(1).max(120).optional(),
  role: z.string().min(1).max(120).optional(),
  goal: z.string().min(1).max(4000).optional(),
  modelId: z.string().optional(),
  enableTools: z.boolean().optional(),
  /** Re-wake an EXISTING agent (skips enrollment) - drives multi-wake arcs. */
  agentId: z.string().min(1).optional(),
});

// The harness is SPA-only. Existing missions with a stored payer use the mission wake meter.
const handler = baseApi({ auth: 'jwtOnly' })
  .use(rateLimit({ limit: process.env.NODE_ENV === 'development' ? 30 : 5, windowMs: 60 * 1000 }))
  .post(async (req: Request, res: Response) => {
    const hasAccess =
      req.user?.isAdmin ||
      (req.user?.tags ?? []).map(t => t.toLowerCase()).some(t => ['developer', 'dev', 'developers'].includes(t));
    if (!hasAccess) {
      return res.status(403).json({ error: 'admin/developer access required' });
    }

    const parsed = SpinInput.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid request body', details: parsed.error.flatten() });
    }
    const input = parsed.data;
    const ownerUserId = req.user?.id;
    if (!ownerUserId) {
      return res.status(401).json({ error: 'no authenticated user' });
    }

    const logger = new Logger({ metadata: { component: 'deep-agent.spin', ownerUserId } });
    const t0 = Date.now();

    const store = new MongoDeepAgentStore();
    try {
      let agentId: string;
      let meter: CompletionMeter | undefined;
      if (input.agentId) {
        // Re-wake an existing agent - owner check so you can only drive your own.
        const existing = await store.loadCharter(input.agentId);
        if (!existing) return res.status(404).json({ error: `no charter for agent ${input.agentId}` });
        if (existing.identity.ownerUserId !== ownerUserId && !req.user?.isAdmin) {
          return res.status(403).json({ error: 'not your agent' });
        }
        const denial = await userAiAccessDenial(existing.identity.ownerUserId);
        if (denial) return res.status(403).json({ error: denial });
        agentId = input.agentId;
        if (existing.billingOrganizationId !== undefined) {
          meter = await missionWakeMeter(store, agentId, logger);
        }
      } else {
        const denial = await userAiAccessDenial(ownerUserId);
        if (denial) return res.status(403).json({ error: denial });
        const billingOrganizationId = await resolveMissionPayer(req.user!, await resolveSelectedBillingOrgId(req));
        // Enroll a fresh agent owned by the caller. No-op enqueue - we wake inline.
        const enrolled = await enrollDeepAgent(
          {
            ownerUserId,
            billingOrganizationId,
            name: input.name ?? 'Spin Test Agent',
            role: input.role ?? 'paper-repro',
            goal: { description: input.goal ?? 'Reproduce a target result and record evidence.' },
          },
          { store, enqueueWake: async () => {} }
        );
        agentId = enrolled.agentId;
      }

      // 2. Run one wake cycle synchronously (deps assembled inline - see imports note).
      const resolved = await resolveDeepAgentBackend(input.modelId ?? DEFAULT_WAKE_MODEL_ID, logger, undefined, meter);
      if (!resolved) return res.status(500).json({ error: 'could not resolve wake model' });
      const startedBy = { userId: ownerUserId, ...requestOrigin(req) };
      const toolFeatures = createTurnFeatureReporter(startedBy, logger);
      const runAct = input.enableTools
        ? createReActRunAct({
            llm: resolved.llm,
            model: resolved.modelId,
            logger,
            buildTools: createDeepAgentToolMaterializer({
              llm: resolved.llm,
              model: resolved.modelId,
              logger,
              onFeatureUsed: toolFeatures.onFeatureUsed,
              startedBy,
            }),
            loadLinkedAgent: loadLinkedAgentContext,
            resolveThinkingVisibility: resolveThinkingVisibilityForUserId,
          })
        : noopRunAct;
      const deps: WakeDeps = {
        store,
        steps: new LlmWakeSteps({ adapters: { llm: resolved.llm, modelId: resolved.modelId }, runAct }),
        newEpisodeId: () => randomUUID(),
        logger,
      };
      const outcome = await runWakeCycle(agentId, deps).finally(toolFeatures.flush);
      void bridgeWakeToSession(outcome, logger);
      await recordRequestFeatureUsed(req, 'deep_agent_run');

      return res.json({
        agentId,
        latency_ms: Date.now() - t0,
        enableTools: input.enableTools ?? false,
        episode: {
          id: outcome.episode.id,
          evidenceTier: outcome.episode.evidenceTier,
          policy: outcome.episode.policyDecision,
          actionsTaken: outcome.episode.actionsTaken,
          observations: outcome.episode.observations,
          reflection: outcome.episode.reflection,
          scopeLocks: outcome.episode.scopeLocks,
          drivesBefore: outcome.episode.drivesBefore,
          drivesAfter: outcome.episode.drivesAfter,
          tokensSpent: outcome.episode.tokensSpent,
        },
        handoff: {
          wakeCount: outcome.handoff.wakeCount,
          lastActionSummary: outcome.handoff.lastActionSummary,
          nextIntendedAction: outcome.handoff.nextIntendedAction,
          nextWakeIntervalMs: outcome.handoff.nextWakeIntervalMs,
        },
        charter: {
          version: outcome.charter.version,
          currentTier: outcome.charter.currentTier,
          groomed: outcome.groomed,
          semanticMemoryCount: outcome.charter.semanticMemory.length,
          semanticMemory: outcome.charter.semanticMemory.map(m => ({
            id: m.id,
            fact: m.fact.slice(0, 200),
            evidenceTier: m.evidenceTier,
            confidence: m.confidence,
            sourceEpisodeIds: m.sourceEpisodeIds,
          })),
          openQuestions: outcome.charter.openQuestions,
        },
      });
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof MissionPayerLostError) {
        if (input.agentId) await pauseMission(store, input.agentId, MISSION_PAYER_LOST_BLOCKER, logger);
        return res.status(403).json({ error: message });
      }
      if (isInsufficientCredits(error)) return res.status(422).json({ error: message });
      if (isSpendFrozenError(error) || isModelRequiresSubscriptionError(error)) throw error;
      if (isAiAccessRefusal(error) || error instanceof MissionModelRefusedError) {
        return res.status(403).json({ error: message });
      }
      logger.error('deep agent spin failed', error as Error);
      return res.status(500).json({ error: message });
    }
  });

export default handler;
