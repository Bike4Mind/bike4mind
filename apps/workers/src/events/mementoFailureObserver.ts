import {
  buildUsagePriceStamp,
  getTextModelCost,
  getTurnsCost,
  resolveAppliedRates,
  turnPricingInstants,
} from '@bike4mind/common';
import type { MementoEvaluationFailureUsage } from '@bike4mind/services/llm';
import type { Logger } from '@bike4mind/observability';
import { recordMementoFailureUsage, type MementoFailureUsage } from './mementoFailureUsage';

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function mementoFailureFact({
  modelInfo,
  completionInfo: info,
  startTime,
  status,
}: MementoEvaluationFailureUsage): MementoFailureUsage | undefined {
  if (!modelInfo || !info || info.openAiUsageObservations !== undefined || !modelInfo.pricing) return;
  const fields = [
    info.inputTokens,
    info.outputTokens,
    info.cacheReadInputTokens,
    info.cacheCreationInputTokens,
    info.cacheWrite1hInputTokens,
  ];
  if (fields.some(value => value !== undefined && !count(value)) || !fields.some(value => (value ?? 0) > 0)) return;
  if (!count(info.inputTokens)) return;
  const reads = info.cacheReadInputTokens ?? 0;
  const writes = info.cacheCreationInputTokens ?? 0;
  const hourWrites = info.cacheWrite1hInputTokens ?? 0;
  if (hourWrites > writes) return;
  const basis = info.inputTokens + reads + writes;
  const turns = info.turnUsage;
  if (turns?.length) {
    for (const turn of turns) {
      if (
        ![turn.inputTokens, turn.outputTokens].every(count) ||
        [turn.cacheReadInputTokens, turn.cacheCreationInputTokens, turn.cacheWrite1hInputTokens].some(
          value => value !== undefined && !count(value)
        ) ||
        (turn.cacheWrite1hInputTokens ?? 0) > (turn.cacheCreationInputTokens ?? 0)
      )
        return;
      const rates = resolveAppliedRates(
        modelInfo,
        turn.inputTokens + (turn.cacheReadInputTokens ?? 0) + (turn.cacheCreationInputTokens ?? 0),
        turnPricingInstants(turn)
      );
      if (!rates || Object.values(rates).some(value => !Number.isFinite(value) || value < 0)) return;
    }
    const sums = (
      key:
        'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens' | 'cacheWrite1hInputTokens'
    ) => turns.reduce((sum, turn) => sum + (turn[key] ?? 0), 0);
    if (
      fields.some(
        (value, index) =>
          value !== undefined &&
          value !==
            sums(
              [
                'inputTokens',
                'outputTokens',
                'cacheReadInputTokens',
                'cacheCreationInputTokens',
                'cacheWrite1hInputTokens',
              ][index] as Parameters<typeof sums>[0]
            )
      )
    )
      return;
  }
  const at = [new Date(startTime), new Date()];
  const stampBasis = turns?.length ? { turns } : { tierBasisTokens: basis, cacheWrite1hTokens: hourWrites, at };
  const stamp = buildUsagePriceStamp(modelInfo, stampBasis);
  if (!stamp.rates || Object.values(stamp.rates).some(value => !Number.isFinite(value) || value < 0)) return;
  const costUsd = turns?.length
    ? getTurnsCost(modelInfo, turns)
    : getTextModelCost(modelInfo, info.inputTokens, info.outputTokens ?? 0, reads, writes, basis, hourWrites, at);
  if (!Number.isFinite(costUsd) || costUsd < 0 || (costUsd === 0 && !modelInfo.freeToRun)) return;
  return {
    provider: modelInfo.backend,
    model: modelInfo.id,
    status,
    costUsd,
    providerInputTokens: info.inputTokens,
    ...(info.outputTokens !== undefined ? { providerOutputTokens: info.outputTokens } : {}),
    ...(info.cacheReadInputTokens !== undefined ? { cachedInputTokens: reads } : {}),
    ...(info.cacheCreationInputTokens !== undefined ? { cacheWriteTokens: writes } : {}),
    ...stamp,
    latencyMs: Math.max(0, Date.now() - startTime),
  };
}

export function createMementoFailureObserver({
  userId,
  logger,
  remainingTimeInMillis,
}: {
  userId: string;
  logger: Pick<Logger, 'warn'>;
  remainingTimeInMillis?: () => number;
}) {
  return async (failure: MementoEvaluationFailureUsage): Promise<void> => {
    try {
      if (!remainingTimeInMillis) {
        logger.warn('Memento failure usage skipped', { reason: 'missing_budget' });
        return;
      }
      const usage = mementoFailureFact(failure);
      if (!usage) {
        logger.warn('Memento failure usage skipped', { reason: 'unresolved_usage' });
        return;
      }
      const result = await recordMementoFailureUsage({ userId, usage, remainingTimeInMillis });
      if (result.status !== 'recorded') logger.warn('Memento failure usage not recorded', result);
    } catch {
      logger.warn('Memento failure usage not recorded', { reason: 'observer_failed' });
    }
  };
}
