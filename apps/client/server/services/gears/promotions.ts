import {
  isInternalStaffEmail,
  isNonPersonAccount,
  parseInternalStaffDomains,
  type NonPersonAccountFields,
} from '@bike4mind/common';
import { voiceCallRepository } from '@bike4mind/database/models/billing/VoiceCallModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { heldCreditRewardRepository } from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import {
  gearPromotionRepository,
  type CampaignChannel,
  type CampaignRef,
  type IGearPromotionDocument,
  promotionClaimBy,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { gearPromotionCampaignRepository } from '@bike4mind/database/models/content/GearPromotionCampaignModel';
import { gearPromotionEarningRepository } from '@bike4mind/database/models/content/GearPromotionEarningModel';
import { isRewardRecipientBlocked, type RewardPartyFields } from '@bike4mind/services/creditService/payCreditReward';
import type { GearPromotionState, GearPromotionView } from '@client/lib/gears/promotion';
import { z } from 'zod';
import { accountAgeInDays, loadGearMinAccountAgeDays, type GearKey } from './catalog';

/**
 * Gear promotions: time-boxed bonuses for the recipients of one campaign who complete an action
 * inside the bonus's window. A campaign can carry several, each shown on its action's gear. Shared by GET /api/gears/status
 * and POST /api/gears/claim, so the state a user sees and the payout it allows are decided by
 * the same code. The model is packages/database/src/models/content/GearPromotionModel.ts.
 *
 * Unlike a gear, a promotion rewards the action done inside its window, whatever the user's
 * history, so the same mechanism serves "try it" and "try it again" campaigns.
 */

export const gearPromoTxId = (promoKey: string, userId: string) => `gear-promo:${promoKey}:${userId}`;

export const DEFAULT_MIN_CONNECTED_SECONDS = 30;

type PromotionParams = Record<string, unknown>;

interface PromotionAction {
  /** The gear whose card shows the bonus, and whose own reward the claim also settles. */
  gearKey: GearKey;
  /** The trigger params this action accepts, checked when an admin writes a promotion (promotionAdmin.ts). */
  paramsSchema: z.ZodType<PromotionParams>;
  /** Whether the user completed the action, verifiably and server-side, inside [from, to). */
  completedBetween(userId: string, from: Date, to: Date, params: PromotionParams): Promise<boolean>;
}

function minConnectedSeconds(params: PromotionParams): number {
  const value = params.minConnectedSeconds;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_MIN_CONNECTED_SECONDS;
}

/**
 * The actions a `{ kind: 'action' }` trigger can name, by id. Each needs a completion check the
 * server can trust; an action without an entry cannot be promoted.
 */
const PROMOTION_ACTIONS: Record<string, PromotionAction> = {
  'b4m.voice.call_completed': {
    gearKey: 'voice',
    paramsSchema: z.strictObject({ minConnectedSeconds: z.number().int().min(1).max(3600).optional() }),
    // A finished call, from the row both voice paths write when the call's hold settles
    // (VoiceCallModel.ts). Anchored to the call's end: an open call has no row yet, the call must
    // end inside the window, and only connected time inside the window counts toward the minimum.
    completedBetween: (userId, from, to, params) =>
      voiceCallRepository.hasCompletedCallBetween(userId, from, to, minConnectedSeconds(params)),
  },
};

/**
 * Who a campaign reached, per channel. A promotion names its campaign by CampaignRef, so a new
 * channel (in-app notice, push, Slack) needs only an entry here and in CAMPAIGN_CHANNELS
 * (GearPromotionModel.ts). An entry must answer from the channel's own delivery records.
 */
interface CampaignRecipients {
  wasDeliveredTo(campaignId: string, userId: string): Promise<boolean>;
}

const CAMPAIGN_RECIPIENTS: Record<CampaignChannel, CampaignRecipients> = {
  email: {
    wasDeliveredTo: (jobId, userId) => emailSendAttemptRepository.wasSentToUser(jobId, userId),
  },
};

export const isCampaignRecipient = (campaignRef: CampaignRef, userId: string): Promise<boolean> =>
  CAMPAIGN_RECIPIENTS[campaignRef.channel].wasDeliveredTo(campaignRef.id, userId);

export const isPromotionAction = (action: string): boolean => Object.hasOwn(PROMOTION_ACTIONS, action);

/** The actions an admin can attach a bonus to, with the gear each shows on and its params' schema. */
export const promotionActionEntries = (): {
  action: string;
  gearKey: GearKey;
  paramsSchema: z.ZodType<PromotionParams>;
}[] =>
  Object.entries(PROMOTION_ACTIONS).map(([action, { gearKey, paramsSchema }]) => ({ action, gearKey, paramsSchema }));

/**
 * The action this code can evaluate and pay for the promotion, or undefined for a trigger or
 * reward kind it does not know (a doc written by newer code), which then shows as unavailable.
 */
function resolvePromotion(promotion: IGearPromotionDocument): PromotionAction | undefined {
  const { trigger, reward } = promotion;
  if (trigger?.kind !== 'action' || reward?.kind !== 'credits') return undefined;
  return isPromotionAction(trigger.action) ? PROMOTION_ACTIONS[trigger.action] : undefined;
}

/** The gear a promotion is shown on and claimed through, when this code can run it. */
export const promotionGearKey = (promotion: IGearPromotionDocument): GearKey | undefined =>
  resolvePromotion(promotion)?.gearKey;

/** Credits the promotion pays one person; 0 for a reward kind that is not credits. */
export const promotionCredits = (promotion: IGearPromotionDocument): number =>
  promotion.reward?.kind === 'credits' ? promotion.reward.amount : 0;

/** Mirrors GearPromotionRepository.reserve: the credits cap is required, the first-N limit optional. */
const poolCovers = (promotion: IGearPromotionDocument, credits: number): boolean => {
  const { maxCredits, maxClaims } = promotion.pool ?? {};
  const grantedCredits = promotion.granted?.credits ?? 0;
  const grantedClaims = promotion.granted?.claims ?? 0;
  return (
    typeof maxCredits === 'number' &&
    grantedCredits + credits <= maxCredits &&
    (maxClaims == null || grantedClaims + 1 <= maxClaims)
  );
};

/** The campaign's per-person ceiling, or null when it has none. */
export async function campaignCeiling(campaignRef: CampaignRef): Promise<number | null> {
  return (await gearPromotionCampaignRepository.findByCampaign(campaignRef))?.perPersonMaxCredits ?? null;
}

type RecipientAccount = RewardPartyFields &
  NonPersonAccountFields & {
    email?: string | null;
    emailVerified?: boolean | null;
    createdAt?: Date | null;
  };

export interface PromotionContext {
  userId: string;
  now: Date;
  /** Whether the account may receive any promotion payout at all. */
  accountEligible: boolean;
  /** The account's email is on a staff domain now. Counted apart in the stats; never affects eligibility. */
  isStaff: boolean;
}

/**
 * The account-level gates, shared by every promotion: the gear payout gates (verified email,
 * minimum account age, isRewardRecipientBlocked), plus a person behind the account
 * (isNonPersonAccount). Staff can earn a bonus: the campaign's audience decides who is in.
 */
export async function loadPromotionContext(userId: string, now = new Date()): Promise<PromotionContext> {
  const [user, minAccountAgeDays] = await Promise.all([
    User.findById(userId, {
      email: 1,
      emailVerified: 1,
      createdAt: 1,
      isSystem: 1,
      isPersona: 1,
      serviceAccountOrganizationId: 1,
      isBanned: 1,
      disputePending: 1,
      moderation: 1,
      deletedAt: 1,
      isSynthetic: 1,
      'signupGrant.blocked': 1,
      'signupGrant.unlockForfeited': 1,
    }).lean<RecipientAccount>(),
    loadGearMinAccountAgeDays(),
  ]);
  const staffDomains = parseInternalStaffDomains(process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS);
  const accountEligible =
    !!user &&
    !isRewardRecipientBlocked(user) &&
    !!user.emailVerified &&
    !isNonPersonAccount(user) &&
    accountAgeInDays(userId, user.createdAt) >= minAccountAgeDays;
  return { userId, now, accountEligible, isStaff: isInternalStaffEmail(user?.email, staffDomains) };
}

/** One promotion's state for one user. Claimed and queued win over everything else. */
export async function evaluatePromotion(
  promotion: IGearPromotionDocument,
  context: PromotionContext
): Promise<GearPromotionState> {
  const { userId, now } = context;
  const transactionId = gearPromoTxId(promotion.key, userId);
  const [paid, [held]] = await Promise.all([
    creditTransactionRepository.findOne({ transactionId }),
    heldCreditRewardRepository.findByTransactionIds([transactionId]),
  ]);
  if (paid) return 'claimed';
  if (held?.status === 'held') return 'queued';
  // A voided or paused row was refused at release: payCreditReward refuses every later claim of it.
  if (held) return 'not_available';

  if (promotion.status === 'paused') return 'paused';
  if (promotion.status !== 'active') return 'ended';
  if (now < promotion.startsAt) return 'not_started';
  // The action must finish inside [startsAt, endsAt); a finished one stays claimable until claim-by.
  if (now >= promotionClaimBy(promotion)) return 'ended';
  const action = resolvePromotion(promotion);
  if (!context.accountEligible || !action) return 'not_available';
  if (!(await isCampaignRecipient(promotion.campaignRef, userId))) return 'not_available';
  const credits = promotionCredits(promotion);
  if (!poolCovers(promotion, credits)) return 'exhausted';
  const ceiling = await campaignCeiling(promotion.campaignRef);
  if (ceiling !== null) {
    const earned = await gearPromotionEarningRepository.creditsEarned(promotion.campaignRef, userId);
    if (earned + credits > ceiling) return 'limit_reached';
  }

  const params = promotion.trigger.kind === 'action' ? promotion.trigger.params : {};
  const windowEnd = now < promotion.endsAt ? now : promotion.endsAt;
  const done = await action.completedBetween(userId, promotion.startsAt, windowEnd, params ?? {});
  if (done) return 'ready';
  return now < promotion.endsAt ? 'not_done' : 'ended';
}

export const toPromotionView = (promotion: IGearPromotionDocument, state: GearPromotionState): GearPromotionView => ({
  key: promotion.key,
  credits: promotionCredits(promotion),
  state,
  startsAt: new Date(promotion.startsAt).toISOString(),
  endsAt: new Date(promotion.endsAt).toISOString(),
  claimBy: promotionClaimBy(promotion).toISOString(),
  title: promotion.title ?? null,
  blurb: promotion.blurb ?? null,
});

/** States a promotion is shown in on its own, without the user arriving from its link. */
const LISTED_STATES: ReadonlySet<GearPromotionState> = new Set(['ready', 'not_done', 'queued', 'claimed']);
const STATE_PRIORITY: GearPromotionState[] = ['ready', 'not_done', 'queued', 'claimed'];

/**
 * The promotions to show on each gear for this user, most actionable first (several bonuses on
 * one campaign can share an action, so a gear can carry more than one). A promotion named by
 * `requestedKey` (the `?gear=` landing) leads its gear's list and is shown in any state, so the page can explain an ended or unavailable
 * bonus; any other shows only while its window is open and the user can still act on it or
 * has claimed it. A draft is never shown.
 */
export async function promotionsByGear(
  userId: string,
  requestedKey?: string
): Promise<Map<GearKey, GearPromotionView[]>> {
  const now = new Date();
  const started = await gearPromotionRepository.listStarted(now);
  const requested =
    requestedKey && !started.some(p => p.key === requestedKey)
      ? await gearPromotionRepository.findByKey(requestedKey)
      : null;
  const candidates = [...started, ...(requested && requested.status !== 'draft' ? [requested] : [])].filter(
    p => promotionGearKey(p) !== undefined
  );
  const byGear = new Map<GearKey, GearPromotionView[]>();
  if (candidates.length === 0) return byGear;

  const context = await loadPromotionContext(userId, now);
  const evaluated = await Promise.all(
    candidates.map(async promotion => ({ promotion, state: await evaluatePromotion(promotion, context) }))
  );
  const rank = ({ promotion, state }: (typeof evaluated)[number]) =>
    promotion.key === requestedKey ? -1 : STATE_PRIORITY.indexOf(state);
  const shown = evaluated
    .filter(
      ({ promotion, state }) =>
        promotion.key === requestedKey || (LISTED_STATES.has(state) && now < promotionClaimBy(promotion))
    )
    .sort((a, b) => rank(a) - rank(b));
  for (const { promotion, state } of shown) {
    const gearKey = promotionGearKey(promotion);
    if (gearKey) byGear.set(gearKey, [...(byGear.get(gearKey) ?? []), toPromotionView(promotion, state)]);
  }
  return byGear;
}
