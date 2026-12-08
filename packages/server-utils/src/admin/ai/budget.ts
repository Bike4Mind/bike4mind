import type { AdminAiSpendFeature } from '@bike4mind/common';
import { cacheRepository } from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';
import { hasReportedUsage, type CompletionMeter } from '@bike4mind/services/billing/completionMeter';
import { resolvePlatformDecisionProviderKey } from '../../decisions/providers';
import { completionCeilingUsd, completionUsd } from '../../billing/meterPlatformCompletion';
import type { DecisionAccounting } from '../../decisions/executeDecision';
import { toMicroUsd } from '../../decisions/platformDecision';
import { AdminAiSkip, type AdminAiBudgetLimit } from './adminAiSkip';

/**
 * Platform spend for admin AI: a global cap per UTC calendar month shared by every feature, plus a
 * per-feature call cap and USD budget per fixed 24h window, and optionally a USD budget per actor (one
 * admin) per fixed 24h window within the feature. Each call reserves its worst-case cost
 * first and settles to the actual cost after. A zero cap or budget refuses every call, free models
 * included (same rule as platformDecisionAccounting in packages/server-utils/src/decisions/platformDecision.ts).
 *
 * Never run inside withTransaction: Mongoose queries there join the transaction, so a refused claim
 * would abort it. Every cache write below opts out of an ambient session explicitly.
 */

export type AdminAiSpendLimits = {
  monthlyCapUsd: number;
  dailyBudgetUsd: number;
  maxCallsPerDay: number;
  /** Required with an actor: that actor's own daily USD budget within the feature. */
  perActorDailyUsd?: number;
};

export type AdminAiReservation = {
  /** Charges `actualUsd` (clamped to the hold) and releases the rest. */
  settle(actualUsd: number): Promise<void>;
  /** Nothing reached the provider: releases the whole hold and the call. */
  refund(): Promise<void>;
  /** The provider was called but its cost is unknown: keeps the whole hold, so it can only under-spend. */
  fail(): Promise<void>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const OUTSIDE_TXN = { outsideTransaction: true } as const;

const fromMicroUsd = (micro: number) => micro / 1_000_000;

export const adminAiMonthKey = (now: Date) =>
  `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

/** ms until the next UTC month starts, plus an hour so the window outlives the month it names. */
export const adminAiMonthWindowMs = (now: Date) =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - now.getTime() + HOUR_MS;

const callsKey = (feature: AdminAiSpendFeature) => `adminAi:${feature}:calls`;
const dailySpendKey = (feature: AdminAiSpendFeature) => `adminAi:${feature}:spendMicroUsd`;
const actorSpendKey = (feature: AdminAiSpendFeature, actorId: string) =>
  `adminAi:${feature}:actor:${actorId}:spendMicroUsd`;
/** The UTC month boundary the monthly window's key rolls over at. */
const nextMonthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
const monthlySpendKey = (now: Date) => `adminAi:global:spendMicroUsd:${adminAiMonthKey(now)}`;

type Grant = { key: string; amount: number; expiresAt: Date };

// A failed release leaves spend over-counted, which can only refuse calls early, never overspend.
const release = (grants: Grant[]) =>
  Promise.allSettled(
    grants.map(g => cacheRepository.releaseFromFixedWindow(g.key, g.amount, g.expiresAt, OUTSIDE_TXN))
  );

/**
 * Reserves one call and `maxCostUsd` against every window, or throws AdminAiSkip with nothing held. With
 * `actorId`, the actor's own daily window is reserved too. A refusal names the window that refused and,
 * for a positive limit, when that window resets.
 */
export async function reserveAdminAiSpend({
  feature,
  maxCostUsd,
  limits,
  actorId,
  now = new Date(),
}: {
  feature: AdminAiSpendFeature;
  maxCostUsd: number;
  limits: AdminAiSpendLimits;
  actorId?: string;
  now?: Date;
}): Promise<AdminAiReservation> {
  const refuse = (limit: AdminAiBudgetLimit, resetsAt?: Date): never => {
    throw new AdminAiSkip(limit === 'feature_calls' ? 'call_cap' : 'budget', { limit, resetsAt });
  };
  const actorDailyMicroUsd = toMicroUsd(limits.perActorDailyUsd ?? 0);
  if (!(limits.monthlyCapUsd > 0)) refuse('monthly');
  if (!(limits.dailyBudgetUsd > 0)) refuse('feature_daily');
  if (!(limits.maxCallsPerDay > 0)) refuse('feature_calls');
  if (actorId !== undefined && !(actorDailyMicroUsd > 0)) refuse('actor_daily');
  const spent = await readAdminAiSpendWindows(feature, now, actorId);
  if (spent.monthly.count >= toMicroUsd(limits.monthlyCapUsd)) refuse('monthly', nextMonthStart(now));
  if (spent.daily.count >= toMicroUsd(limits.dailyBudgetUsd)) refuse('feature_daily', spent.daily.expiresAt);
  if (spent.actor && spent.actor.count >= actorDailyMicroUsd) refuse('actor_daily', spent.actor.expiresAt);

  // A free request still needs an atomic claim below the spend cap; settlement releases this unit.
  const hold = Math.max(1, toMicroUsd(maxCostUsd));
  const windows: { key: string; amount: number; limit: number; ttlMs: number; limitName: AdminAiBudgetLimit }[] = [
    { key: callsKey(feature), amount: 1, limit: limits.maxCallsPerDay, ttlMs: DAY_MS, limitName: 'feature_calls' },
    {
      key: dailySpendKey(feature),
      amount: hold,
      limit: toMicroUsd(limits.dailyBudgetUsd),
      ttlMs: DAY_MS,
      limitName: 'feature_daily',
    },
    ...(actorId !== undefined
      ? [
          {
            key: actorSpendKey(feature, actorId),
            amount: hold,
            limit: actorDailyMicroUsd,
            ttlMs: DAY_MS,
            limitName: 'actor_daily' as const,
          },
        ]
      : []),
    {
      key: monthlySpendKey(now),
      amount: hold,
      limit: toMicroUsd(limits.monthlyCapUsd),
      ttlMs: adminAiMonthWindowMs(now),
      limitName: 'monthly',
    },
  ];
  const granted: Grant[] = [];
  try {
    for (const window of windows) {
      const claim = await cacheRepository.tryAddWithinLimitFixedWindow(
        window.key,
        window.amount,
        window.limit,
        window.ttlMs,
        OUTSIDE_TXN
      );
      if (!claim.success) {
        refuse(window.limitName, window.limitName === 'monthly' ? nextMonthStart(now) : claim.expiresAt);
      }
      granted.push({ key: window.key, amount: window.amount, expiresAt: claim.expiresAt });
    }
  } catch (error) {
    await release(granted);
    throw error;
  }

  const [callGrant, ...spendGrants] = granted;
  let closed = false;
  const close = () => {
    if (closed) return false;
    closed = true;
    return true;
  };

  return {
    settle: async actualUsd => {
      if (!close()) return;
      // A non-finite cost is unknown, so the full hold stays charged.
      if (!Number.isFinite(actualUsd)) return;
      const charged = Math.min(hold, Math.max(0, toMicroUsd(actualUsd)));
      await release(spendGrants.map(g => ({ ...g, amount: hold - charged })));
    },
    refund: async () => {
      if (!close()) return;
      await release([callGrant, ...spendGrants]);
    },
    fail: async () => {
      close();
    },
  };
}

export type AdminAiSpend = { callsToday: number; spentTodayUsd: number; spentThisMonthUsd: number };

type WindowState = { count: number; expiresAt?: Date };

async function readWindow(key: string, now: Date): Promise<WindowState> {
  const doc = await cacheRepository.findByKey(key);
  if (!doc || (doc.expiresAt && doc.expiresAt.getTime() <= now.getTime())) return { count: 0 };
  const value = (doc.result as { count?: unknown } | undefined)?.count;
  return { count: typeof value === 'number' ? value : 0, expiresAt: doc.expiresAt ?? undefined };
}

async function readAdminAiSpendWindows(feature: AdminAiSpendFeature, now: Date, actorId?: string) {
  const [calls, daily, monthly, actor] = await Promise.all([
    readWindow(callsKey(feature), now),
    readWindow(dailySpendKey(feature), now),
    readWindow(monthlySpendKey(now), now),
    actorId !== undefined ? readWindow(actorSpendKey(feature, actorId), now) : Promise.resolve(null),
  ]);
  return { calls, daily, monthly, actor };
}

/** Current window totals for one feature and the shared month; spend includes open holds. */
export async function readAdminAiSpend(feature: AdminAiSpendFeature, now = new Date()): Promise<AdminAiSpend> {
  const { calls, daily, monthly } = await readAdminAiSpendWindows(feature, now);
  return {
    callsToday: calls.count,
    spentTodayUsd: fromMicroUsd(daily.count),
    spentThisMonthUsd: fromMicroUsd(monthly.count),
  };
}

type AdapterParams = {
  feature: AdminAiSpendFeature;
  limits: AdminAiSpendLimits;
  /** Receives each settled call's cost so the caller can record the total. */
  onCost?: (usd: number) => void;
  onCall?: (delta: number) => void;
  onUnknownCost?: () => void;
};

/** DecisionAccounting for executeDecision: platform keys only, admin AI budget, no user credits. */
export const adminAiDecisionAccounting = (
  { feature, limits, onCost, onCall, onUnknownCost }: AdapterParams,
  logger: Logger
): DecisionAccounting => ({
  resolveProviderKey: provider => resolvePlatformDecisionProviderKey(provider, logger),
  reserve: async ({ maxCostUsd }) => {
    const reservation = await reserveAdminAiSpend({ feature, maxCostUsd, limits });
    onCall?.(1);
    return {
      refund: () => {
        onCall?.(-1);
        return reservation.refund();
      },
      fail: () => {
        onUnknownCost?.();
        return reservation.fail();
      },
      settle: async usage => {
        await reservation.settle(usage.costUsd);
        onCost?.(usage.costUsd);
        return 0;
      },
    };
  },
});

/** CompletionMeter for meterCompletionBackend: holds the call's ceiling, settles to reported usage. */
export const adminAiCompletionMeter =
  ({ feature, limits, onCost, onCall, onUnknownCost }: AdapterParams): CompletionMeter =>
  async (modelInfo, messages, maxTokens, _models, turns = 1, tools = []) => {
    const ceilingUsd = completionCeilingUsd(modelInfo, messages, maxTokens, false, tools);
    const reservation = await reserveAdminAiSpend({ feature, maxCostUsd: ceilingUsd * turns, limits });
    onCall?.(1);
    return {
      // A throw before usage can follow a billed request; retain the hold while its cost is unknown.
      refund: () => {
        onUnknownCost?.();
        return reservation.fail();
      },
      settle: async usage => {
        // No reported usage: charge one turn's ceiling, as createRequestCompletionMeter does.
        const usd = hasReportedUsage(usage) ? completionUsd(modelInfo, usage) : ceilingUsd;
        await reservation.settle(usd);
        if (hasReportedUsage(usage)) onCost?.(usd);
        else onUnknownCost?.();
        return 0;
      },
    };
  };
