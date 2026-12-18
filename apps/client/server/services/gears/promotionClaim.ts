import { creditService, userService } from '@bike4mind/services';
import { withTransaction } from '@bike4mind/database';
import {
  gearPromotionRepository,
  type IGearPromotionDocument,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { buildCreditRewardAdapters } from '@bike4mind/server-utils/credits/creditRewardAdapters';
import { evaluateGears, gearTxId, type GearKey } from './catalog';
import { evaluatePromotion, gearPromoTxId, loadPromotionContext } from './promotions';

export interface PromotionClaimResponse {
  status: number;
  body: Record<string, unknown>;
}

class PromotionPoolExhausted extends Error {}

/** Answers for every state but `ready`, which pays. */
const REFUSALS: Record<string, PromotionClaimResponse> = {
  ended: { status: 409, body: { error: 'promotion_ended' } },
  exhausted: { status: 409, body: { error: 'pool_exhausted' } },
  not_done: { status: 409, body: { error: 'not_completed' } },
  // Generic on purpose: the answer must not tell a caller whether an address was on the campaign.
  not_available: { status: 403, body: { error: 'not_eligible' } },
};

/**
 * POST /api/gears/claim with a `promotion`: pays one gear promotion's bonus, and the gear's own
 * reward too when that is claimable, so the card's one button settles both.
 *
 * Everything moves in one transaction: the gear reward, the bonus, and the promotion's pool
 * reservation. The reservation is a conditional increment, so concurrent claims can never
 * reserve past `poolCredits`; one that cannot fit rolls the whole claim back. The bonus is
 * once per person by its ledger transactionId `gear-promo:<key>:<userId>`.
 */
export async function claimGearPromotion(
  userId: string,
  gearKey: GearKey,
  promotionKey: string
): Promise<PromotionClaimResponse> {
  const promotion = await gearPromotionRepository.findByKey(promotionKey);
  if (!promotion || promotion.status === 'draft' || promotion.gearKey !== gearKey) {
    return { status: 404, body: { error: 'Promotion not found' } };
  }
  const state = await evaluatePromotion(promotion, await loadPromotionContext(userId));
  if (state === 'claimed')
    return { status: 200, body: { key: gearKey, promotion: promotionKey, alreadyClaimed: true } };
  if (state === 'queued') return { status: 202, body: { key: gearKey, promotion: promotionKey, queued: true } };
  if (state !== 'ready') return REFUSALS[state];

  const {
    evaluations: [gear],
  } = await evaluateGears(userId, [gearKey]);
  const gearCredits =
    gear && gear.unlocked && gear.rewardEligible && !gear.alreadyRewarded && gear.credits > 0 ? gear.credits : 0;

  try {
    const outcomes = await userService.refundBudgetOnFailure(() =>
      withTransaction(() => payGearAndBonus(userId, gearKey, gearCredits, promotion))
    );
    return respond(gearKey, promotionKey, outcomes);
  } catch (err) {
    if (err instanceof PromotionPoolExhausted) return REFUSALS.exhausted;
    // Rolled back whole. The one outcome worth answering is a concurrent claim that won.
    const after = await evaluatePromotion(promotion, await loadPromotionContext(userId));
    if (after === 'claimed' || after === 'queued') {
      return { status: 200, body: { key: gearKey, promotion: promotionKey, alreadyClaimed: true } };
    }
    throw err;
  }
}

type ClaimOutcomes = {
  gear?: creditService.PayCreditRewardOutcome;
  bonus: creditService.PayCreditRewardOutcome;
};

async function payGearAndBonus(
  userId: string,
  gearKey: GearKey,
  gearCredits: number,
  promotion: IGearPromotionDocument
): Promise<ClaimOutcomes> {
  // A duplicate insert has already aborted the transaction; throw out of it rather than retry.
  const adapters = buildCreditRewardAdapters({ duplicateTransactionId: 'throw', inTransaction: true });
  const gear =
    gearCredits > 0
      ? await creditService.payCreditReward(
          {
            transactionId: gearTxId(userId, gearKey),
            userId,
            credits: gearCredits,
            source: 'gear',
            reason: `gear unlock: ${gearKey}`,
            description: `Gear unlock reward: ${gearKey}`,
          },
          adapters
        )
      : undefined;
  const bonus = await creditService.payCreditReward(
    {
      transactionId: gearPromoTxId(promotion.key, userId),
      userId,
      credits: promotion.credits,
      source: 'gear_promotion',
      reason: `gear promotion: ${promotion.key}`,
      description: `Gear promotion bonus: ${promotion.key}`,
      metadata: {
        promotionKey: promotion.key,
        gearKey,
        campaignChannel: promotion.campaignRef.channel,
        campaignId: promotion.campaignRef.id,
      },
    },
    adapters
  );
  // A queued bonus is owed, so it holds its share of the pool as a paid one does.
  if (bonus.outcome === 'paid' || bonus.outcome === 'queued') {
    const reserved = await gearPromotionRepository.reserveCredits(String(promotion._id), promotion.credits);
    if (!reserved) throw new PromotionPoolExhausted();
  }
  return { gear, bonus };
}

function respond(gearKey: GearKey, promotionKey: string, { gear, bonus }: ClaimOutcomes): PromotionClaimResponse {
  if (bonus.outcome === 'blocked') return { status: 403, body: { error: 'account_blocked' } };
  if (bonus.outcome === 'duplicate') {
    return { status: 200, body: { key: gearKey, promotion: promotionKey, alreadyClaimed: true } };
  }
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
    },
  };
}
