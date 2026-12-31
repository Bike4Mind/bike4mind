import { creditService, userService } from '@bike4mind/services';
import { withTransaction } from '@bike4mind/database';
import {
  gearPromotionRepository,
  type IGearPromotionDocument,
  promotionClaimBy,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { buildCreditRewardAdapters } from '@bike4mind/server-utils/credits/creditRewardAdapters';
import { evaluateGears, gearTxId, type GearKey } from './catalog';
import { gearPromotionEarningRepository } from '@bike4mind/database/models/content/GearPromotionEarningModel';
import { heldCreditRewardRepository } from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import type { GearPromotionState } from '@client/lib/gears/promotion';
import {
  campaignCeiling,
  evaluatePromotion,
  gearPromoTxId,
  loadPromotionContext,
  promotionCredits,
  promotionGearKey,
} from './promotions';

export interface PromotionClaimResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Every answer to a claim that went through says the bonus's own state in `promotionState`, so the
 * Gears card shows a queued bonus as queued (useGearsStatus.ts). A duplicate that lost a race reads
 * as claimed; the status refetch after a claim corrects it if the winner was queued.
 */
const claimedAlready = (key: GearKey, promotion: string): PromotionClaimResponse => ({
  status: 200,
  body: { key, promotion, alreadyClaimed: true, promotionState: 'claimed' },
});
const queuedAlready = (key: GearKey, promotion: string): PromotionClaimResponse => ({
  status: 202,
  body: { key, promotion, queued: true, promotionState: 'queued' },
});

class PromotionPoolExhausted extends Error {}
class CampaignLimitReached extends Error {}
/** The account credit cap left no room for the bonus (addCredits clamps to it). */
class AtCreditLimit extends Error {}

const AT_CREDIT_LIMIT: PromotionClaimResponse = { status: 409, body: { error: 'credit_limit_reached' } };

/** Answers for the states that refuse a claim. */
const REFUSALS: Record<Exclude<GearPromotionState, 'ready' | 'claimed' | 'queued'>, PromotionClaimResponse> = {
  ended: { status: 409, body: { error: 'promotion_ended' } },
  not_started: { status: 409, body: { error: 'promotion_not_started' } },
  paused: { status: 409, body: { error: 'promotion_paused' } },
  exhausted: { status: 409, body: { error: 'pool_exhausted' } },
  limit_reached: { status: 409, body: { error: 'campaign_limit_reached' } },
  not_done: { status: 409, body: { error: 'not_completed' } },
  // Generic on purpose: the answer must not tell a caller whether an address was on the campaign.
  not_available: { status: 403, body: { error: 'not_eligible' } },
};

/**
 * POST /api/gears/claim with a `promotion`: pays one gear promotion's bonus, and the gear's own
 * reward too when that is claimable, so the card's one button settles both.
 *
 * Everything moves in one transaction: the gear reward, the bonus, the promotion's pool
 * reservation and the person's campaign earnings. Both reservations are conditional
 * increments, so concurrent claims never pass the pool or the campaign's per-person ceiling;
 * one that cannot fit rolls the whole claim back. The bonus is
 * once per person by its ledger transactionId `gear-promo:<key>:<userId>`.
 */
export async function claimGearPromotion(
  userId: string,
  gearKey: GearKey,
  promotionKey: string
): Promise<PromotionClaimResponse> {
  const promotion = await gearPromotionRepository.findByKey(promotionKey);
  if (!promotion || promotion.status === 'draft' || promotionGearKey(promotion) !== gearKey) {
    return { status: 404, body: { error: 'Promotion not found' } };
  }
  const context = await loadPromotionContext(userId);
  const state = await evaluatePromotion(promotion, context);
  if (state === 'claimed') return claimedAlready(gearKey, promotionKey);
  if (state === 'queued') return queuedAlready(gearKey, promotionKey);
  if (state === 'ended' && promotion.status === 'active' && new Date() >= promotionClaimBy(promotion)) {
    return { status: 409, body: { error: 'claim_period_ended' } };
  }
  if (state !== 'ready') return REFUSALS[state];

  const [
    {
      evaluations: [gear],
    },
    ceiling,
  ] = await Promise.all([evaluateGears(userId, [gearKey]), campaignCeiling(promotion.campaignRef)]);
  const gearCredits =
    gear && gear.unlocked && gear.rewardEligible && !gear.alreadyRewarded && gear.credits > 0 ? gear.credits : 0;

  try {
    const outcomes = await userService.refundBudgetOnFailure(() =>
      withTransaction(() => payGearAndBonus(userId, gearKey, gearCredits, promotion, ceiling, context.isStaff))
    );
    return respond(gearKey, promotionKey, outcomes);
  } catch (err) {
    const refusal = bonusRefusalOf(err, promotion);
    if (refusal) {
      // The bonus alone was refused (lost the last pool slot, hit a limit or the deadline in the race
      // after the check above): the gear's own reward still pays, as a claim without the bonus would.
      return gearCredits > 0 ? payGearAlone(userId, gearKey, gearCredits, promotionKey, refusal) : refusal;
    }
    // Rolled back whole. The one outcome worth answering is a concurrent claim that won.
    const after = await evaluatePromotion(promotion, await loadPromotionContext(userId));
    if (after === 'claimed') return claimedAlready(gearKey, promotionKey);
    if (after === 'queued') return queuedAlready(gearKey, promotionKey);
    throw err;
  }
}

/** The answer for an error that refused the bonus alone, or null for any other error. */
function bonusRefusalOf(err: unknown, promotion: IGearPromotionDocument): PromotionClaimResponse | null {
  if (err instanceof PromotionPoolExhausted) {
    // reserve also refuses once claim-by has passed.
    return new Date() >= promotionClaimBy(promotion)
      ? { status: 409, body: { error: 'claim_period_ended' } }
      : REFUSALS.exhausted;
  }
  if (err instanceof CampaignLimitReached) return REFUSALS.limit_reached;
  if (err instanceof AtCreditLimit) return AT_CREDIT_LIMIT;
  return null;
}

/** The gear's own reward, as the gear-only claim pays it (pages/api/gears/claim.ts). */
const gearReward = (userId: string, gearKey: GearKey, credits: number) => ({
  transactionId: gearTxId(userId, gearKey),
  userId,
  credits,
  source: 'gear' as const,
  reason: `gear unlock: ${gearKey}`,
  description: `Gear unlock reward: ${gearKey}`,
});

/**
 * The bonus was refused (`refusal`), which rolled the whole claim back. The gear's own reward still
 * pays, exactly as a claim without the bonus would (clamped to the credit cap like any credit); the
 * bonus's refusal code goes in `promotionRefused` so the Gears page can say why it did not pay.
 */
async function payGearAlone(
  userId: string,
  gearKey: GearKey,
  gearCredits: number,
  promotionKey: string,
  refusal: PromotionClaimResponse
): Promise<PromotionClaimResponse> {
  let gear: creditService.PayCreditRewardOutcome;
  try {
    gear = await userService.refundBudgetOnFailure(() =>
      withTransaction(() =>
        creditService.payCreditReward(
          gearReward(userId, gearKey, gearCredits),
          // A duplicate insert has already aborted the transaction; throw out of it rather than retry.
          buildCreditRewardAdapters({ duplicateTransactionId: 'throw', inTransaction: true })
        )
      )
    );
  } catch (err) {
    // A concurrent claim paid the gear first, so only the bonus answer is left to give.
    const {
      evaluations: [after],
    } = await evaluateGears(userId, [gearKey]);
    if (after?.alreadyRewarded) return refusal;
    throw err;
  }
  if (gear.outcome === 'blocked') return { status: 403, body: { error: 'account_blocked' } };
  // Paid by a concurrent claim, as in the catch above: that claim reports the completion.
  if (gear.outcome === 'duplicate') return refusal;
  const creditsAwarded = gear.outcome === 'paid' ? gear.creditsAdded : 0;
  const queued = gear.outcome === 'queued';
  return {
    status: queued && creditsAwarded === 0 ? 202 : 200,
    body: {
      key: gearKey,
      promotion: promotionKey,
      ...(creditsAwarded > 0 && { creditsAwarded }),
      ...(queued && { queued: true }),
      promotionRefused: refusal.body.error,
    },
  };
}

type ClaimOutcomes = {
  gear?: creditService.PayCreditRewardOutcome;
  bonus: creditService.PayCreditRewardOutcome;
};

async function payGearAndBonus(
  userId: string,
  gearKey: GearKey,
  gearCredits: number,
  promotion: IGearPromotionDocument,
  ceiling: number | null,
  isStaff: boolean
): Promise<ClaimOutcomes> {
  // First write, so a concurrent claim from the same user conflicts here and retries after this one
  // commits. Without it a loser reads the winner's budget draw as contended and queues both rewards,
  // and when the loser's pool reservation lands first, the winner's retry sees those held rows and
  // queues too: nobody is paid.
  await User.updateOne({ _id: userId }, { $set: { updatedAt: new Date() } }, { runValidators: true });
  const credits = promotionCredits(promotion);
  const bonusTxId = gearPromoTxId(promotion.key, userId);
  // payCreditReward also answers 'queued' for a held row another claim already wrote (a retry after
  // losing a race sees it committed), and that claim already reserved for it.
  const [alreadyHeld] = await heldCreditRewardRepository.findByTransactionIds([bonusTxId]);
  // A duplicate insert has already aborted the transaction; throw out of it rather than retry.
  const adapters = buildCreditRewardAdapters({ duplicateTransactionId: 'throw', inTransaction: true });
  const gear =
    gearCredits > 0
      ? await creditService.payCreditReward(gearReward(userId, gearKey, gearCredits), adapters)
      : undefined;
  const bonus = await creditService.payCreditReward(
    {
      transactionId: bonusTxId,
      userId,
      credits,
      source: 'gear_promotion',
      reason: `gear promotion: ${promotion.key}`,
      description: `Gear promotion bonus: ${promotion.key}`,
      metadata: {
        promotionKey: promotion.key,
        gearKey,
        campaignChannel: promotion.campaignRef.channel,
        campaignId: promotion.campaignRef.id,
        // Read back by claimReset.ts, which must lower the staff totals even if the email has changed since.
        ...(isStaff && { staffAtClaim: true }),
      },
    },
    adapters
  );
  // The account credit cap can credit less than the bonus. Nothing credited rolls the claim back, so
  // it stays claimable and is not counted; a partial credit counts only what landed.
  if (bonus.outcome === 'paid' && bonus.creditsAdded <= 0) throw new AtCreditLimit();
  const counted = bonus.outcome === 'paid' ? Math.min(bonus.creditsAdded, credits) : credits;
  // A queued bonus is owed, so it holds its share of the pool and the ceiling as a paid one does,
  // reserved once: by the claim that wrote its held row.
  if (bonus.outcome === 'paid' || (bonus.outcome === 'queued' && !alreadyHeld)) {
    if (!(await gearPromotionRepository.reserve(String(promotion._id), counted, new Date(), isStaff)))
      throw new PromotionPoolExhausted();
    const withinCeiling = await gearPromotionEarningRepository.reserve(promotion.campaignRef, userId, counted, ceiling);
    if (!withinCeiling) throw new CampaignLimitReached();
  }
  return { gear, bonus };
}

function respond(gearKey: GearKey, promotionKey: string, { gear, bonus }: ClaimOutcomes): PromotionClaimResponse {
  if (bonus.outcome === 'blocked') return { status: 403, body: { error: 'account_blocked' } };
  if (bonus.outcome === 'duplicate') return claimedAlready(gearKey, promotionKey);
  const creditsAwarded = [gear, bonus].reduce(
    (sum, outcome) => sum + (outcome?.outcome === 'paid' ? outcome.creditsAdded : 0),
    0
  );
  const queued = gear?.outcome === 'queued' || bonus.outcome === 'queued';
  return {
    status: queued && creditsAwarded === 0 ? 202 : 200,
    body: {
      key: gearKey,
      promotion: promotionKey,
      ...(creditsAwarded > 0 && { creditsAwarded }),
      ...(queued && { queued: true }),
      // `queued` above also covers the gear's own reward; this is the bonus's own state.
      promotionState: bonus.outcome === 'queued' ? 'queued' : 'claimed',
    },
  };
}
