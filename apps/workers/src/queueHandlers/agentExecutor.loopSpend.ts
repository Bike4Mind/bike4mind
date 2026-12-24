import type { IAgentExecution } from '@bike4mind/database';

type LoopSpendParent = Pick<IAgentExecution, 'loopId' | 'loopSpendId' | 'creditCap'>;

/**
 * Fields that make a background subagent of a loop run spend against that loop. A background child outlives its
 * parent and bills on its own, so without these its credits would be outside the run's cap and both daily loop
 * budgets. The child gets what is left of the parent's cap (`parentSpent` is the parent's own spend plus its
 * background children's), and `loopSpendId` (not `loopId`, which would make it a loop run) lets the budget sums
 * find it. Empty for a run that is not part of a loop.
 */
export function backgroundChildLoopFields(
  parent: LoopSpendParent,
  parentSpent: number
): { loopSpendId?: string; creditCap?: number } {
  const loopSpendId = parent.loopId ?? parent.loopSpendId;
  if (!loopSpendId) return {};
  return {
    loopSpendId,
    ...(parent.creditCap != null && { creditCap: Math.max(parent.creditCap - parentSpent, 0) }),
  };
}

/** What a capped run has spent against its cap: its own credits plus those of its background subagents. */
export function cappedRunSpend(ownCredits: number, backgroundChildCredits: number): number {
  return ownCredits + backgroundChildCredits;
}
