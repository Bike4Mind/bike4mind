import { AdminAiStoredConfigSchema, type AdminAiAttempt, type AdminAiConfig } from '@bike4mind/common';
import { AdminSettings } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import type {
  AdminAssistantBudget,
  AdminAssistantBudgetHold,
  AdminAssistantBudgetRefusal,
} from '@bike4mind/services/llm';
import { AdminAiSkip, type AdminAiBudgetLimit, type AdminAiSkipReason } from './adminAiSkip';
import { reserveAdminAiSpend, type AdminAiReservation, type AdminAiSpendLimits } from './budget';
import { recordAdminAiAttempt } from './telemetry';

/** Stamped on every assistant attempt so a later change to how turns are held is distinguishable. */
export const ADMIN_ASSISTANT_POLICY_VERSION = 'admin-assistant-v1';

export type AdminAssistantBudgetDeps = {
  loadConfig: () => Promise<AdminAiConfig>;
  reserve: typeof reserveAdminAiSpend;
  recordAttempt: (attempt: AdminAiAttempt) => Promise<void>;
  now: () => Date;
};

const defaultDeps: AdminAssistantBudgetDeps = {
  loadConfig: async () =>
    AdminAiStoredConfigSchema.parse(
      (await AdminSettings.findOne({ settingName: 'adminAiConfig' }).lean())?.settingValue ?? {}
    ),
  reserve: reserveAdminAiSpend,
  recordAttempt: recordAdminAiAttempt,
  now: () => new Date(),
};

/**
 * The admin AI budget behind platform-paid admin assistant turns (b4m-core/services/src/llm/chatPayer.ts):
 * the shared monthly cap, the assistant's own daily USD and turn caps, and a daily USD cap per admin.
 * Each turn is one call. Every turn and every refusal is recorded as an AdminAiAttempt with the admin,
 * so the AI operations view shows assistant spend per admin.
 */
export function createAdminAssistantBudget(
  logger: Logger,
  deps: AdminAssistantBudgetDeps = defaultDeps
): AdminAssistantBudget {
  return {
    open: async ({ userId }) => {
      const config = await deps.loadConfig();
      const feature = config.features.adminAssistant;
      if (!config.enabled || !feature.enabled) return null;
      const limits: AdminAiSpendLimits = {
        monthlyCapUsd: config.monthlyCapUsd,
        dailyBudgetUsd: feature.dailyBudgetUsd,
        maxCallsPerDay: feature.maxCallsPerDay,
        perActorDailyUsd: feature.perAdminDailyBudgetUsd,
      };
      const record = (attempt: Omit<AdminAiAttempt, 'feature' | 'policyVersion' | 'actorUserId'>) =>
        deps
          .recordAttempt({
            ...attempt,
            feature: 'adminAssistant',
            policyVersion: ADMIN_ASSISTANT_POLICY_VERSION,
            actorUserId: userId,
          })
          .catch((error: unknown) => logger.warn('Failed to record admin assistant attempt', error));
      type Refused = { reason: AdminAiSkipReason; limit: AdminAiBudgetLimit; resetsAt?: Date };
      const tryReserve = async (maxCostUsd: number): Promise<{ held: AdminAiReservation } | { refused: Refused }> => {
        try {
          return {
            held: await deps.reserve({
              feature: 'adminAssistant',
              maxCostUsd,
              limits,
              actorId: userId,
              now: deps.now(),
            }),
          };
        } catch (error) {
          if (error instanceof AdminAiSkip && error.budget)
            return { refused: { reason: error.reason, ...error.budget } };
          throw error;
        }
      };

      return {
        model: feature.model,
        reserve: async ({ preferredUsd, minimumUsd }) => {
          const startedAt = deps.now();
          let holdUsd = preferredUsd;
          let reserved = await tryReserve(preferredUsd);
          // Only a spend window can admit the smaller hold; a call cap refuses both the same way.
          if ('refused' in reserved && reserved.refused.reason === 'budget' && minimumUsd < preferredUsd) {
            holdUsd = minimumUsd;
            reserved = await tryReserve(minimumUsd);
          }
          if ('refused' in reserved) {
            const { limit } = reserved.refused;
            const limitUsd = limit === 'feature_calls' ? undefined : spendLimitUsd(limits, limit);
            const refusal: AdminAssistantBudgetRefusal = {
              refused: true,
              limit,
              resetsAt: reserved.refused.resetsAt ?? null,
              // A limit below the smallest hold refuses every turn, spent or not: say so, not "used up".
              ...(limitUsd !== undefined && limitUsd > 0 && limitUsd < minimumUsd
                ? { belowOneTurn: { limitUsd, turnUsd: minimumUsd } }
                : {}),
            };
            void record({
              outcome: 'skip',
              skipReason: reserved.refused.reason,
              calls: 0,
              knownCostUsd: 0,
              costUnknown: false,
              startedAt,
              finishedAt: startedAt,
            });
            return refusal;
          }
          return holdFor(reserved.held, holdUsd, startedAt, record);
        },
      };
    },
  };
}

function spendLimitUsd(limits: AdminAiSpendLimits, limit: Exclude<AdminAiBudgetLimit, 'feature_calls'>): number {
  switch (limit) {
    case 'monthly':
      return limits.monthlyCapUsd;
    case 'feature_daily':
      return limits.dailyBudgetUsd;
    case 'actor_daily':
      return limits.perActorDailyUsd ?? 0;
  }
}

function holdFor(
  reservation: AdminAiReservation,
  holdUsd: number,
  startedAt: Date,
  record: (attempt: Omit<AdminAiAttempt, 'feature' | 'policyVersion' | 'actorUserId'>) => Promise<unknown>
): AdminAssistantBudgetHold {
  return {
    refused: false,
    holdUsd,
    settle: async usage => {
      await reservation.settle(usage.costUsd);
      // The actual cost, even past the hold: the budget charges at most the hold, the record what was spent.
      await record({
        outcome: 'turn',
        calls: 1,
        knownCostUsd: Number.isFinite(usage.costUsd) ? Math.max(0, usage.costUsd) : 0,
        costUnknown: !Number.isFinite(usage.costUsd),
        startedAt,
        finishedAt: new Date(),
        model: usage.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        sessionId: usage.sessionId,
        questId: usage.questId,
      });
    },
    release: () => reservation.refund(),
    abandon: async () => {
      await reservation.fail();
      await record({
        outcome: 'turn',
        calls: 1,
        knownCostUsd: 0,
        costUnknown: true,
        startedAt,
        finishedAt: new Date(),
      });
    },
  };
}
