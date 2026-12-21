import { Logger } from '@bike4mind/observability';
import { DEFAULT_CAMPAIGN_TIME_ZONE, formatCampaignDeadline } from '@bike4mind/common';
import {
  computePoolMaxCredits,
  gearPromotionRepository,
  promotionClaimBy,
  type CampaignRef,
  type IGearPromotionDocument,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';

/**
 * Campaign-side upkeep for gear promotions (campaign bonuses), shared by the admin API
 * (apps/client/server/services/gears/promotionAdmin.ts) and the email workers:
 * - each bonus's computed cap follows the campaign's delivered recipients once it is sent;
 * - `{{gearLink}}` / `{{gearLink:<key>}}` resolve to the bonus's Gears page link;
 * - `{{bonusEndsAt}}` / `{{bonusClaimBy}}` (and `:<key>` forms) resolve to its deadlines in its time zone.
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

type BonusDeadlineSource = Pick<IGearPromotionDocument, 'key' | 'endsAt' | 'claimGraceDays' | 'timeZone'>;

const deadlinesOf = (promotion: BonusDeadlineSource) => {
  const timeZone = promotion.timeZone ?? DEFAULT_CAMPAIGN_TIME_ZONE;
  return {
    endsAt: formatCampaignDeadline(promotion.endsAt, timeZone),
    claimBy: formatCampaignDeadline(promotionClaimBy(promotion), timeZone),
  };
};

/**
 * `bonusEndsAt` / `bonusClaimBy` for the first bonus by creation order (the same one `gearLink` points at)
 * and `bonusEndsAt:<key>` / `bonusClaimBy:<key>` for each. Empty for a campaign without bonuses, so its
 * tokens stay in the text, where findUnresolvedBonusTokens finds them.
 */
export function bonusDeadlineVariables(promotions: readonly BonusDeadlineSource[]): Record<string, string> {
  const vars: Record<string, string> = {};
  promotions.forEach((promotion, index) => {
    const { endsAt, claimBy } = deadlinesOf(promotion);
    if (index === 0) Object.assign(vars, { bonusEndsAt: endsAt, bonusClaimBy: claimBy });
    vars[`bonusEndsAt:${promotion.key}`] = endsAt;
    vars[`bonusClaimBy:${promotion.key}`] = claimBy;
  });
  return vars;
}

/**
 * Template variables for a campaign's bonuses, from one lookup. `gearLinks`: `gearLink` (its first bonus
 * by creation order) and `gearLink:<key>` for each; a campaign without bonuses still gets `gearLink`, to
 * the Gears page. `deadlines`: bonusDeadlineVariables.
 */
export async function campaignBonusVariables(
  campaignRef: CampaignRef,
  baseUrl: string
): Promise<{ gearLinks: Record<string, string>; deadlines: Record<string, string> }> {
  const promotions = await gearPromotionRepository.listByCampaign(campaignRef);
  return {
    gearLinks: {
      gearLink: gearPageLink(baseUrl, promotions[0]?.key),
      ...Object.fromEntries(promotions.map(p => [`gearLink:${p.key}`, gearPageLink(baseUrl, p.key)])),
    },
    deadlines: bonusDeadlineVariables(promotions),
  };
}

const BONUS_TOKEN = /{{(bonus(?:EndsAt|ClaimBy)(?::[^{}]*)?)}}/g;

/** The distinct `{{bonusEndsAt...}}` / `{{bonusClaimBy...}}` tokens in `texts`, as written. */
export function findBonusTokens(...texts: ReadonlyArray<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const match of text?.matchAll(BONUS_TOKEN) ?? []) found.add(match[0]);
  return [...found];
}

/** Bonus tokens left in rendered output: each names a deadline the campaign has no bonus for. */
export const findUnresolvedBonusTokens = findBonusTokens;

/** The bonus tokens in `texts` that `deadlines` (bonusDeadlineVariables) cannot fill. */
export const unresolvableBonusTokens = (
  deadlines: Record<string, string>,
  ...texts: ReadonlyArray<string | null | undefined>
): string[] => findBonusTokens(...texts).filter(token => !(token.slice(2, -2) in deadlines));

/**
 * Lists the bonus tokens a campaign's content uses that none of its bonuses fills, for the send checks
 * (assertBonusTokensResolvable in server-utils email/campaignSendSafeguards).
 */
export async function unresolvableCampaignBonusTokens(
  campaignRef: CampaignRef,
  texts: ReadonlyArray<string | null | undefined>
): Promise<string[]> {
  if (findBonusTokens(...texts).length === 0) return [];
  const deadlines = bonusDeadlineVariables(await gearPromotionRepository.listByCampaign(campaignRef));
  return unresolvableBonusTokens(deadlines, ...texts);
}

/** A `{{gearLink:<key>}}` left after substitution names no bonus on the campaign. */
const UNKNOWN_GEAR_LINK = /{{gearLink:[^{}]*}}/g;

/** Points every unresolved `{{gearLink:<key>}}` at the Gears page. Run after the variables are substituted. */
export const resolveUnknownGearLinks = (source: string, baseUrl: string, encode: (value: string) => string = v => v) =>
  source.replace(UNKNOWN_GEAR_LINK, () => encode(gearPageLink(baseUrl)));
