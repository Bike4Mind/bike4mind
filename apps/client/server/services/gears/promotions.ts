import { isInternalActor, parseInternalStaffDomains, type InternalActorFields } from '@bike4mind/common';
import { UsageEvent } from '@bike4mind/database/models/billing/UsageEventModel';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { creditTransactionRepository } from '@bike4mind/database/models/billing/CreditTransactionModel';
import { heldCreditRewardRepository } from '@bike4mind/database/models/billing/HeldCreditRewardModel';
import { emailSendAttemptRepository } from '@bike4mind/database/models/infra/email/EmailSendAttemptModel';
import {
  gearPromotionRepository,
  type CampaignChannel,
  type CampaignRef,
  type IGearPromotionDocument,
} from '@bike4mind/database/models/content/GearPromotionModel';
import { isRewardRecipientBlocked, type RewardPartyFields } from '@bike4mind/services/creditService/payCreditReward';
import type { GearPromotionState, GearPromotionView } from '@client/lib/gears/promotion';
import { accountAgeInDays, loadGearMinAccountAgeDays, type GearKey } from './catalog';

/**
 * Gear promotions: a time-boxed bonus on top of one gear, for the recipients of one campaign
 * who complete the gear's action inside the window. Shared by GET /api/gears/status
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
  /** Whether the user completed the action, verifiably and server-side, inside [from, to). */
  completedBetween(userId: string, from: Date, to: Date, params: PromotionParams): Promise<boolean>;
}

function minConnectedSeconds(params: PromotionParams): number {
  const value = params.minConnectedSeconds;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_MIN_CONNECTED_SECONDS;
}

/**
 * The actions a promotion can reward, keyed by the gear they belong to. A gear without an entry
 * cannot be promoted: each needs a completion check the server can trust.
 */
const PROMOTION_ACTIONS: Partial<Record<GearKey, PromotionAction>> = {
  voice: {
    // Both voice writers record a charged `voice` usage event (analytics rows, written by the
    // server when it bills the call). The agent path (settleVoiceHold.ts) writes one row per
    // call with `units` = connected seconds. The realtime path (websocket/voiceSessionEnded.ts)
    // writes one row per response with `latencyMs` = time since the session started, so a
    // charged response that late in the session means the call lasted that long.
    async completedBetween(userId, from, to, params) {
      const seconds = minConnectedSeconds(params);
      const found = await UsageEvent.exists({
        userId,
        feature: 'voice',
        createdAt: { $gte: from, $lt: to },
        creditsCharged: { $gt: 0 },
        $or: [
          { provider: 'elevenlabs', units: { $gte: seconds } },
          { provider: 'openai', latencyMs: { $gte: seconds * 1000 } },
        ],
      });
      return found !== null;
    },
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

export const isPromotableGear = (key: string): key is GearKey => Object.hasOwn(PROMOTION_ACTIONS, key);

type RecipientAccount = RewardPartyFields &
  InternalActorFields & {
    createdAt?: Date | null;
    isPersona?: boolean | null;
  };

export interface PromotionContext {
  userId: string;
  now: Date;
  /** Whether the account may receive any promotion payout at all. */
  accountEligible: boolean;
}

/**
 * The account-level gates, shared by every promotion: the gear payout gates (verified email,
 * minimum account age, isRewardRecipientBlocked), plus no persona or internal account
 * (isInternalActor: staff-domain email, admin, Internal-flagged, test, system or service account).
 */
export async function loadPromotionContext(userId: string, now = new Date()): Promise<PromotionContext> {
  const [user, minAccountAgeDays] = await Promise.all([
    User.findById(userId, {
      email: 1,
      emailVerified: 1,
      createdAt: 1,
      isAdmin: 1,
      isInternal: 1,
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
    !user.isPersona &&
    !isInternalActor(user, staffDomains) &&
    accountAgeInDays(userId, user.createdAt) >= minAccountAgeDays;
  return { userId, now, accountEligible };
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

  if (promotion.status !== 'active' || now < promotion.startsAt || now >= promotion.endsAt) return 'ended';
  const action = isPromotableGear(promotion.gearKey) ? PROMOTION_ACTIONS[promotion.gearKey] : undefined;
  if (!context.accountEligible || !action) return 'not_available';
  if (!(await isCampaignRecipient(promotion.campaignRef, userId))) return 'not_available';
  if (promotion.grantedCredits + promotion.credits > promotion.poolCredits) return 'exhausted';

  const done = await action.completedBetween(userId, promotion.startsAt, now, promotion.params ?? {});
  return done ? 'ready' : 'not_done';
}

export const toPromotionView = (promotion: IGearPromotionDocument, state: GearPromotionState): GearPromotionView => ({
  key: promotion.key,
  credits: promotion.credits,
  state,
  endsAt: new Date(promotion.endsAt).toISOString(),
  title: promotion.title ?? null,
  blurb: promotion.blurb ?? null,
});

/** States a promotion is shown in on its own, without the user arriving from its link. */
const LISTED_STATES: ReadonlySet<GearPromotionState> = new Set(['ready', 'not_done', 'queued', 'claimed']);
const STATE_PRIORITY: GearPromotionState[] = ['ready', 'not_done', 'queued', 'claimed'];

/**
 * The promotion to show on each gear for this user. A promotion named by `requestedKey` (the
 * `?gear=` landing) is shown in any state, so the page can explain an ended or unavailable
 * bonus; any other shows only while its window is open and the user can still act on it or
 * has claimed it. A draft is never shown.
 */
export async function promotionsByGear(
  userId: string,
  requestedKey?: string
): Promise<Map<GearKey, GearPromotionView>> {
  const now = new Date();
  const started = await gearPromotionRepository.listStarted(now);
  const requested =
    requestedKey && !started.some(p => p.key === requestedKey)
      ? await gearPromotionRepository.findByKey(requestedKey)
      : null;
  const candidates = [...started, ...(requested && requested.status !== 'draft' ? [requested] : [])].filter(p =>
    isPromotableGear(p.gearKey)
  );
  const byGear = new Map<GearKey, GearPromotionView>();
  if (candidates.length === 0) return byGear;

  const context = await loadPromotionContext(userId, now);
  const evaluated = await Promise.all(
    candidates.map(async promotion => ({ promotion, state: await evaluatePromotion(promotion, context) }))
  );
  const rank = ({ promotion, state }: (typeof evaluated)[number]) =>
    promotion.key === requestedKey ? -1 : STATE_PRIORITY.indexOf(state);
  const shown = evaluated
    .filter(
      ({ promotion, state }) => promotion.key === requestedKey || (LISTED_STATES.has(state) && now < promotion.endsAt)
    )
    .sort((a, b) => rank(a) - rank(b));
  for (const { promotion, state } of shown) {
    const gearKey = promotion.gearKey as GearKey;
    if (!byGear.has(gearKey)) byGear.set(gearKey, toPromotionView(promotion, state));
  }
  return byGear;
}
