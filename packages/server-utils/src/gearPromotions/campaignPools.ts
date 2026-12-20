import { Logger } from '@bike4mind/observability';
import {
  computePoolMaxCredits,
  gearPromotionRepository,
  type CampaignRef,
  type IGearPromotionDocument,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';

/**
 * Campaign-side upkeep for gear promotions (campaign bonuses), shared by the admin API
 * (apps/client/server/services/gears/promotionAdmin.ts) and the email workers:
 * - each bonus's computed cap follows the campaign's delivered recipients once it is sent;
 * - `{{gearLink}}` / `{{gearLink:<key>}}` resolve to the bonus's Gears page link.
 */

const promotionCredits = (promotion: Pick<IGearPromotionDocument, 'reward'>): number =>
  promotion.reward?.kind === 'credits' ? promotion.reward.amount : 0;

/** The cap a bonus gets for `recipients`: recipients (or first N) x bonus. */
export const poolMaxCreditsFor = (
  promotion: Pick<IGearPromotionDocument, 'reward' | 'pool'>,
  recipients: number
): number =>
  computePoolMaxCredits({ amount: promotionCredits(promotion), recipients, maxClaims: promotion.pool?.maxClaims });

/**
 * Re-caps every bonus on a sent campaign from the people it actually reached. Called when a send run
 * completes (reconcileEmailJob). A cap never drops below what a bonus has already granted.
 *
 * Only a campaign that has reached a real recipient is re-capped: a test run completes the job too,
 * but reaches no one who can claim, and its count of 0 is not the campaign's audience.
 *
 * No person is behind this write, so a running bonus's cap never rises above the cap a person
 * confirmed (activation, an admin edit, the admin recount), which the platform ceiling was checked
 * against. Below that it follows the delivered count, so a later run can restore it. A draft takes
 * the delivered count as is; activation confirms it.
 */
export async function recomputeCampaignPools(campaignRef: CampaignRef): Promise<void> {
  if (campaignRef.channel !== 'email') return;
  const promotions = (await gearPromotionRepository.listByCampaign(campaignRef)).filter(p => p.status !== 'ended');
  if (promotions.length === 0) return;
  if (!(await emailSendAttemptRepository.hasDeliveredToRealRecipients(campaignRef.id))) return;
  const recipients = await emailSendAttemptRepository.countDeliveredUsers(campaignRef.id);
  for (const promotion of promotions) {
    if (promotionCredits(promotion) === 0) continue;
    // setPoolCap applies the draft/running rule against the row at write time, not this snapshot.
    await gearPromotionRepository.setPoolCap(
      String(promotion._id),
      recipients,
      poolMaxCreditsFor(promotion, recipients)
    );
  }
}

/** Best-effort form for the send pipeline: a failed re-cap is logged and the next completion retries it. */
export async function recomputeCampaignPoolsSafely(campaignRef: CampaignRef): Promise<void> {
  try {
    await recomputeCampaignPools(campaignRef);
  } catch (error) {
    Logger.error('[GEAR_PROMOTION_POOL_RECOMPUTE_FAILED]', { campaignRef, error });
  }
}

export const gearPageLink = (baseUrl: string, key?: string): string =>
  key ? `${baseUrl}/gears?gear=${encodeURIComponent(key)}` : `${baseUrl}/gears`;

/**
 * Template variables for a campaign's bonuses: `gearLink` (its first bonus by creation order) and
 * `gearLink:<key>` for each. A campaign without bonuses still gets `gearLink`, to the Gears page.
 */
export async function gearLinkVariables(campaignRef: CampaignRef, baseUrl: string): Promise<Record<string, string>> {
  const promotions = await gearPromotionRepository.listByCampaign(campaignRef);
  return {
    gearLink: gearPageLink(baseUrl, promotions[0]?.key),
    ...Object.fromEntries(promotions.map(p => [`gearLink:${p.key}`, gearPageLink(baseUrl, p.key)])),
  };
}

/** A `{{gearLink:<key>}}` left after substitution names no bonus on the campaign. */
const UNKNOWN_GEAR_LINK = /{{gearLink:[^{}]*}}/g;

/** Points every unresolved `{{gearLink:<key>}}` at the Gears page. Run after the variables are substituted. */
export const resolveUnknownGearLinks = (source: string, baseUrl: string, encode: (value: string) => string = v => v) =>
  source.replace(UNKNOWN_GEAR_LINK, () => encode(gearPageLink(baseUrl)));
