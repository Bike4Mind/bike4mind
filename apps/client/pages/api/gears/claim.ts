import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { z } from 'zod';
import { creditService, userService } from '@bike4mind/services';
import { withTransaction } from '@bike4mind/database';
import { buildCreditRewardAdapters } from '@bike4mind/server-utils/credits/creditRewardAdapters';
import { GEAR_DEFAULTS, GEAR_KINDS, evaluateGears, gearTxId, type GearKey } from '@server/services/gears/catalog';
import { claimGearPromotion } from '@server/services/gears/promotionClaim';
import { emitGearCompleted } from '@server/analytics/gearEvents';
import { GEAR_PROMOTION_KEY_PATTERN } from '@client/lib/gears/promotion';

/**
 * POST /api/gears/claim - pay out one gear's reward, at the user's request.
 *
 * The client only names the gear. Whether it is claimable is decided here, by
 * the same evaluation GET /api/gears/status reports from, so a stale card or a
 * hand-made request cannot pay for a gear whose conditions are not met.
 *
 * Safe to repeat: the ledger's unique transactionId means a second claim, or a
 * concurrent one, never pays twice. It answers `alreadyClaimed` instead.
 *
 * Pays from the trickle pool via creditService.payCreditReward. A dry pool queues the
 * reward (202 `queued`) for the hourly release, and the queued row counts as claimed.
 *
 * The ledger row and the balance are written in one transaction: a ledger row with no
 * balance behind it would read as paid here forever and the reward would be lost.
 *
 * With `promotion`, the claim is for a gear promotion's bonus (server/services/gears/promotionClaim.ts),
 * and pays the gear's own reward in the same transaction when that is claimable too.
 */
const BodySchema = z.object({
  key: z.enum(GEAR_DEFAULTS.map(g => g.key) as [GearKey, ...GearKey[]]),
  promotion: z.string().regex(GEAR_PROMOTION_KEY_PATTERN).optional(),
});

// jwtOnly: claiming pays credits and is a click in the Gears UI, so there is no
// reason for an API key to reach it.
const handler = baseApi({ auth: 'jwtOnly' }).post(
  asyncHandler(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = BodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid request' });
    const { key, promotion } = parsed.data;
    const kind = GEAR_KINDS[key];
    if (promotion) {
      const { status, body } = await claimGearPromotion(String(userId), key, promotion);
      const credits = typeof body.creditsAwarded === 'number' ? body.creditsAwarded : undefined;
      // A repeat of a queued claim also answers `queued`; it sends the same eventId, so it counts once.
      // A refused bonus still settles the gear's own reward, at 0 credits when the balance is at its cap.
      if (credits !== undefined || body.queued === true || body.promotionRefused) {
        await emitGearCompleted(req, {
          key,
          kind,
          credits: body.queued === true ? credits : (credits ?? 0),
          queued: body.queued === true,
          // The bonus was refused and the gear's own reward paid alone.
          ...(!body.promotionRefused && { promotion }),
        });
      }
      return res.status(status).json(body);
    }

    const {
      evaluations: [gear],
    } = await evaluateGears(String(userId), [key]);
    // Disabled in Manage Gears: the card is gone, so there is nothing to claim.
    if (!gear) return res.status(404).json({ error: 'Gear not found' });
    if (gear.alreadyRewarded) return res.status(200).json({ key, alreadyClaimed: true });
    if (!gear.unlocked) return res.status(409).json({ error: 'not_unlocked' });
    if (!gear.rewardEligible) return res.status(409).json({ error: 'reward_pending', reason: gear.pendingReason });
    if (gear.credits <= 0) return res.status(409).json({ error: 'no_reward' });

    const transactionId = gearTxId(String(userId), key);
    let result: creditService.PayCreditRewardOutcome;
    try {
      // The budget draw commits outside the transaction, so a rollback hands it back.
      result = await userService.refundBudgetOnFailure(() =>
        withTransaction(() =>
          creditService.payCreditReward(
            {
              transactionId,
              userId: String(userId),
              credits: gear.credits,
              source: 'gear',
              reason: `gear unlock: ${key}`,
              description: `Gear unlock reward: ${key}`,
            },
            // A duplicate insert has already aborted the transaction; throw out of it rather than retry.
            buildCreditRewardAdapters({ duplicateTransactionId: 'throw', inTransaction: true })
          )
        )
      );
    } catch (err) {
      // Anything that got this far rolled back whole, so nothing is recorded as paid and a
      // retry pays. The one exception worth answering is a claim that won in the meantime.
      const {
        evaluations: [after],
      } = await evaluateGears(String(userId), [key]);
      if (after?.alreadyRewarded) return res.status(200).json({ key, alreadyClaimed: true });
      throw err;
    }
    // Only the request that wrote the ledger row reports the payout, so two quick clicks do not each announce it.
    if (result.outcome === 'paid') {
      await emitGearCompleted(req, { key, kind, credits: result.creditsAdded });
      return res.status(200).json({ key, creditsAwarded: result.creditsAdded });
    }
    if (result.outcome === 'queued') {
      await emitGearCompleted(req, { key, kind, queued: true });
      return res.status(202).json({ key, queued: true });
    }
    if (result.outcome === 'blocked') return res.status(403).json({ error: 'account_blocked' });
    return res.status(200).json({ key, alreadyClaimed: true });
  })
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
