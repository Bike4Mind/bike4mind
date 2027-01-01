import {
  isPricingInstant,
  oneHourCacheWriteRate,
  pricingTierForTokens,
  resolveAppliedRates,
  sumOneHourCacheWrites,
  turnPricingInstants,
  type ModelInfo,
  type TurnUsage,
} from './models';
import {
  USAGE_EVENT_TURN_USAGE_CAP,
  type IUsageEventTurn,
  type UsagePriceStamp,
} from './types/entities/UsageEventTypes';

/** What the cost was priced over; mirrors the arguments of getTurnsCost / getTextModelCost. */
export type UsagePriceStampBasis = {
  /** The getTurnsCost input. More than one turn also stamps the per-turn breakdown. */
  turns?: readonly TurnUsage[];
  /** The tierBasisTokens of the getTextModelCost call; read when there are no turns. */
  tierBasisTokens?: number;
  /**
   * The cost priced a local estimate rather than provider usage: cache writes are not billed at
   * all. Rate the stamp the same way, or the stored rates would recompute to a charge that was
   * never made.
   */
  localEstimate?: boolean;
  /** 1-hour cache writes of an aggregate basis; with turns, their own counts are summed instead. */
  cacheWrite1hTokens?: number;
  /** The getTextModelCost `at` of an aggregate basis; read when there are no turns. */
  at?: Date | readonly Date[];
};

// Same whole-prompt basis getTurnsCost tiers each request on.
const promptTokens = (turn: TurnUsage): number =>
  turn.inputTokens + (turn.cacheReadInputTokens ?? 0) + (turn.cacheCreationInputTokens ?? 0);

const turnEntry = (turn: TurnUsage, tierKey: number): IUsageEventTurn => ({
  inputTokens: turn.inputTokens,
  outputTokens: turn.outputTokens,
  ...(turn.imageInputTokens ? { imageInputTokens: turn.imageInputTokens } : {}),
  ...(turn.cacheReadInputTokens ? { cacheReadTokens: turn.cacheReadInputTokens } : {}),
  ...(turn.cacheCreationInputTokens ? { cacheWriteTokens: turn.cacheCreationInputTokens } : {}),
  ...(turn.cacheWrite1hInputTokens ? { cacheWrite1hTokens: turn.cacheWrite1hInputTokens } : {}),
  tierKey,
  ...(isPricingInstant(turn.startedAt) ? { startedAt: turn.startedAt } : {}),
  ...(isPricingInstant(turn.finishedAt) ? { finishedAt: turn.finishedAt } : {}),
});

/**
 * Price provenance for a text-model UsageEvent: where the rates came from and which tier of them
 * priced the call, so a refund or audit can recompute the charge. Pass the same turns or tier basis
 * the cost was computed from.
 *
 * `rates` is the tier of the largest turn, priced at that turn's own instants (turnPricingInstants).
 * Multiple requests or a separate image charge add `turnUsage`, with one entry per request. Past
 * USAGE_EVENT_TURN_USAGE_CAP the entries after the first CAP - 1 collapse into one summed tail (its
 * tierKey is the highest tier in it, and it carries no timestamps) and `turnUsageTruncated` is set.
 * A model with no priced tier gets the source only, since there is no tier to name.
 *
 * `rates` describes one tier at one off-peak multiplier, so a row it stamps is exactly recomputable
 * only when every turn priced at both. When turns differ, each entry's tierKey and timestamps say
 * how it priced but its rates are not stored, and a truncated tail sums turns of several tiers
 * under one key: treat such a row as indicative, not auditable to the cent.
 *
 * Never throws: the stamp is analytics on a settlement path, and a malformed model must not take
 * the charge or the UsageEvent down with it.
 */
export function buildUsagePriceStamp(model: ModelInfo, basis: UsagePriceStampBasis): UsagePriceStamp {
  try {
    return stampFor(model, basis);
  } catch {
    return { priceSource: model.priceSource ?? 'literal' };
  }
}

function stampFor(model: ModelInfo, basis: UsagePriceStampBasis): UsagePriceStamp {
  const turns = basis.turns ?? [];
  const largest = turns.reduce<TurnUsage | undefined>(
    (found, turn) => (found && promptTokens(found) >= promptTokens(turn) ? found : turn),
    undefined
  );
  const tierBasisTokens = largest ? promptTokens(largest) : (basis.tierBasisTokens ?? 0);
  const resolved = resolveAppliedRates(
    model,
    tierBasisTokens,
    largest ? turnPricingInstants(largest) : (basis.at ?? [])
  );
  const rates = resolved && basis.localEstimate ? { ...resolved, cacheWrite: 0 } : resolved;

  const stamp: UsagePriceStamp = {
    priceSource: model.priceSource ?? 'literal',
    ...(model.priceSource === 'catalog' && model.priceRowId ? { priceRowId: model.priceRowId } : {}),
    ...(rates ? { rates } : {}),
  };
  const oneHourWrites = basis.localEstimate
    ? 0
    : turns.length
      ? sumOneHourCacheWrites(turns)
      : (basis.cacheWrite1hTokens ?? 0);
  if (oneHourWrites > 0) {
    stamp.cacheWrite1hTokens = oneHourWrites;
    if (stamp.rates) stamp.rates = { ...stamp.rates, cacheWrite1h: oneHourCacheWriteRate(stamp.rates) };
  }
  if (!rates || (turns.length < 2 && !turns[0]?.imageInputTokens)) return stamp;

  const tierOf = (turn: TurnUsage): number => pricingTierForTokens(model, promptTokens(turn)) ?? rates.tierKey;
  if (turns.length <= USAGE_EVENT_TURN_USAGE_CAP) {
    return { ...stamp, turnUsage: turns.map(turn => turnEntry(turn, tierOf(turn))) };
  }

  const kept = turns.slice(0, USAGE_EVENT_TURN_USAGE_CAP - 1);
  const tail = turns.slice(USAGE_EVENT_TURN_USAGE_CAP - 1);
  const tailSum = tail.reduce<TurnUsage>(
    (sum, turn) => ({
      inputTokens: sum.inputTokens + turn.inputTokens,
      outputTokens: sum.outputTokens + turn.outputTokens,
      imageInputTokens: (sum.imageInputTokens ?? 0) + (turn.imageInputTokens ?? 0),
      cacheReadInputTokens: (sum.cacheReadInputTokens ?? 0) + (turn.cacheReadInputTokens ?? 0),
      cacheCreationInputTokens: (sum.cacheCreationInputTokens ?? 0) + (turn.cacheCreationInputTokens ?? 0),
      cacheWrite1hInputTokens: (sum.cacheWrite1hInputTokens ?? 0) + (turn.cacheWrite1hInputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 }
  );
  const tailTier = tail.reduce((highest, turn) => Math.max(highest, tierOf(turn)), 0);
  return {
    ...stamp,
    turnUsage: [...kept.map(turn => turnEntry(turn, tierOf(turn))), turnEntry(tailSum, tailTier)],
    turnUsageTruncated: true,
  };
}
