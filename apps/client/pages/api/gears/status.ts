import { ApiKeyScope } from '@bike4mind/common';
import { z } from 'zod';
import { baseApi } from '@server/middlewares/baseApi';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { GEAR_PRESENTATION } from '@client/lib/gears/presentation';
import { evaluateGears, type GearKey, type GearKind, type GearPendingReason } from '@server/services/gears/catalog';
import { promotionsByGear } from '@server/services/gears/promotions';
import { reportNewUnlocks } from '@server/services/gears/unlocks';
import { GEAR_PROMOTION_KEY_PATTERN, type GearPromotionView } from '@client/lib/gears/promotion';

/**
 * GET /api/gears/status - each gear's unlock and reward state for the Gears page.
 *
 * Two kinds of gear: destination (a feature with a sidenav row of its own) and
 * skill (something done inside other features). Both pay a one-time reward.
 *
 * This endpoint never pays. The reward is paid by POST /api/gears/claim when
 * the user asks for it, so the status can be polled from anywhere in the app
 * without moving anyone's balance. Its one write records a gear first seen
 * unlocked, for analytics (server/services/gears/unlocks.ts).
 *
 * The catalog and the unlock checks live in server/services/gears/catalog.ts.
 *
 * `?gear=<promotionKey>` (the landing from a campaign link) reports that promotion on its gear in
 * any state, so the page can explain an ended or unavailable bonus; see promotionsByGear.
 */

export interface GearStatus {
  key: GearKey;
  kind: GearKind;
  unlocked: boolean;
  credits: number;
  /** Presentation, admin-override-merged over the code defaults. */
  title: string;
  tagline: string;
  intro: string;
  cta: string;
  ctaAction: string;
  /** Unlocked and paid-for conditions met, but the reward is not claimed yet. */
  claimable?: boolean;
  /** The ledger has paid this gear. Independent of `unlocked`, which follows live
   *  data: deleting your only agent re-locks the gear, but the reward stays spent. */
  claimed?: boolean;
  /** Claimed while the trickle pool was dry: held, and paid by the hourly release. */
  rewardQueued?: boolean;
  /** Unlocked, but the payout's stricter condition isn't met yet (e.g.
   *  Published: waiting for a verified non-owner view). */
  rewardPending?: boolean;
  /** Why rewardPending is true - drives the UI copy so each reason shows the right message. */
  pendingReason?: GearPendingReason;
  /** With pendingReason 'too_new': the account age the payout waits for (gearRewardMinAccountAgeDays). */
  minAccountAgeDays?: number;
  /** Gear promotion bonuses on this gear for this user, most actionable first; absent when none apply. */
  promotions?: GearPromotionView[];
}

// An invalid key is ignored rather than refused: the page still loads from a mangled link.
const QuerySchema = z.object({ gear: z.string().regex(GEAR_PROMOTION_KEY_PATTERN).optional() });

const handler = baseApi({ requiredScopes: [ApiKeyScope.ME_READ, ApiKeyScope.ADMIN], grandfatherLegacyKeys: true }).get(
  asyncHandler(async (req, res) => {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    // Connected-app keys hold me:read but reach only the routes pinned in exchangeKeyRouteInventory.
    if (req.apiKeyInfo?.oauthExchangeClientId) {
      return res.status(403).json({ error: 'Keys minted for a connected app cannot call this route' });
    }

    const query = QuerySchema.safeParse(req.query);
    const [{ evaluations, overrides, minAccountAgeDays, stamps }, promotions] = await Promise.all([
      evaluateGears(String(userId)),
      promotionsByGear(String(userId), query.success ? query.data.gear : undefined),
    ]);
    await reportNewUnlocks(req, String(userId), evaluations, stamps);
    const gears: GearStatus[] = evaluations.map(evaluation => {
      const { def, unlocked, credits, rewardEligible, alreadyRewarded, rewardQueued, pendingReason } = evaluation;
      const o = overrides.get(def.key);
      const base = GEAR_PRESENTATION[def.key];
      const gear: GearStatus = {
        key: def.key,
        kind: def.kind,
        unlocked,
        credits,
        title: o?.title ?? base.title,
        tagline: o?.tagline ?? base.tagline,
        intro: o?.intro ?? base.intro,
        cta: o?.cta ?? base.cta,
        ctaAction: o?.ctaAction ?? base.ctaAction,
      };
      if (unlocked && !rewardEligible && !alreadyRewarded) {
        gear.rewardPending = true;
        if (pendingReason) gear.pendingReason = pendingReason;
        if (pendingReason === 'too_new') gear.minAccountAgeDays = minAccountAgeDays;
      }
      if (rewardEligible && credits > 0 && !alreadyRewarded) gear.claimable = true;
      if (alreadyRewarded) gear.claimed = true;
      if (rewardQueued) gear.rewardQueued = true;
      const gearPromotions = promotions.get(def.key);
      if (gearPromotions) gear.promotions = gearPromotions;
      return gear;
    });

    return res.status(200).json({
      gears,
      totalUnlocked: gears.filter(g => g.unlocked).length,
    });
  })
);

export const config = {
  api: { externalResolver: true },
};

export default handler;
