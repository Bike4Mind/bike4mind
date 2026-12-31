import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import { z } from 'zod';
import BaseRepository from '@bike4mind/db-core';
import { isValidTimeZone } from '@bike4mind/common';

export type GearPromotionStatus = 'draft' | 'active' | 'paused' | 'ended';

/** Channels a promotion's campaign can run on. Each needs a recipient lookup (promotions.ts). */
export const CAMPAIGN_CHANNELS = ['email'] as const;
export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

/** The campaign whose recipients can earn a promotion: a channel and that channel's own id. */
export interface CampaignRef {
  channel: CampaignChannel;
  /** For `email`, the EmailJob id. */
  id: string;
}

export const CampaignRefSchemaDefinition = {
  channel: { type: String, required: true, enum: [...CAMPAIGN_CHANNELS] },
  id: { type: String, required: true },
};

/**
 * What a person must do to earn the promotion. A discriminated union so new shapes (all_of,
 * any_of, sequence) are new members with their own evaluator, never a reshape of stored docs.
 * `action` names an entry in PROMOTION_ACTIONS (apps/client/server/services/gears/promotions.ts),
 * namespaced `<app>.<object>.<event>` (e.g. `b4m.voice.call_completed`) so actions done in other
 * apps can join the same registry without a rename.
 */
export const PROMOTION_ACTION_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*){2}$/;

export const GearPromotionTriggerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('action'),
    action: z.string().max(96).regex(PROMOTION_ACTION_ID_PATTERN),
    params: z.record(z.string(), z.unknown()).default({}),
  }),
]);
export type GearPromotionTrigger = z.infer<typeof GearPromotionTriggerSchema>;

/** What the promotion pays. Non-credit rewards (an unlock, a badge) are future members. */
export const GearPromotionRewardSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('credits'), amount: z.number().int().min(1).max(1_000_000) }),
]);
export type GearPromotionReward = z.infer<typeof GearPromotionRewardSchema>;

/**
 * Ceilings on what the promotion pays out, enforced by reserve().
 * - `maxClaims`: optional "limit to the first N people", for early-bird offers.
 * - `maxCredits`: the computed cap (computePoolMaxCredits), stored so the guard holds even when
 *   no N is set. Admins never type it; a credits reward requires it.
 */
export interface GearPromotionPool {
  maxCredits?: number | null;
  maxClaims?: number | null;
  /** The recipient count `maxCredits` was last computed from (audience estimate, then delivered count). */
  recipients?: number | null;
  /** How many of `recipients` are on a staff domain. Unset on rows saved before it existed. */
  recipientsStaff?: number | null;
  /**
   * The most a person confirmed this running promotion may pay: set by activation, an admin edit of
   * its max spend, and the admin recount. setPoolCap keeps a running promotion's cap at or below it.
   * Unset on promotions activated before it existed; setPoolCap then uses `maxCredits` in its place.
   */
  confirmedMaxCredits?: number | null;
}

/**
 * The credits cap a promotion stores: the bonus times everyone who could claim it, which is the
 * campaign's recipients, or the first N people when that is fewer. No platform limit applies
 * here; one, if wanted, belongs in an admin setting checked where promotions are written.
 */
export function computePoolMaxCredits(input: {
  amount: number;
  recipients: number;
  maxClaims?: number | null;
}): number {
  const people = input.maxClaims == null ? input.recipients : Math.min(input.recipients, input.maxClaims);
  return input.amount * Math.max(people, 1);
}

/**
 * Running totals the claim route reserves against the pool (see reserve), paid and queued bonuses
 * alike. A queued bonus later voided keeps its reservation (and its share of the per-person
 * ceiling in GearPromotionEarning): the release job does not give it back, so a void can only
 * underpay a pool, never overpay it. An admin's claim reset gives back a paid or still queued bonus's
 * reservation (see release), not a voided one's.
 */
export interface GearPromotionGranted {
  credits: number;
  claims: number;
  /** The share of `credits` and `claims` that went to staff-domain emails. Unset until a staff claim. */
  staffCredits?: number;
  staffClaims?: number;
}

/**
 * GearPromotion - one bonus on a campaign: a trigger, a reward, a window and a pool, earned once
 * per person (ledger transactionId `gear-promo:<key>:<userId>`) by the campaign's recipients.
 * A campaign can carry several; its optional per-person ceiling is GearPromotionCampaign.
 * Eligibility and the evaluators live in apps/client/server/services/gears/promotions.ts.
 */
export interface IGearPromotionDocument extends Document {
  id: string;
  /** Slug carried in the campaign link (`/gears?gear=<key>`); immutable once active. */
  key: string;
  campaignRef: CampaignRef;
  trigger: GearPromotionTrigger;
  reward: GearPromotionReward;
  pool: GearPromotionPool;
  granted: GearPromotionGranted;
  startsAt: Date;
  endsAt: Date;
  /** Days after Ends a reader who finished the action inside the window can still claim. Unset: 7. */
  claimGraceDays?: number;
  /** IANA zone Starts/Ends are entered and shown in. Unset (rows saved before zones): DEFAULT_CAMPAIGN_TIME_ZONE. */
  timeZone?: string;
  status: GearPromotionStatus;
  title?: string | null;
  /** Card and banner text, e.g. "Finish a voice call of 30 seconds or more by Dec 25." */
  blurb?: string | null;
  createdBy?: string | null;
  activatedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export const DEFAULT_CLAIM_GRACE_DAYS = 7;
export const MAX_CLAIM_GRACE_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The last moment a claim is accepted: Ends plus the bonus's claim grace days. */
export const promotionClaimBy = (promotion: Pick<IGearPromotionDocument, 'endsAt' | 'claimGraceDays'>): Date =>
  new Date(new Date(promotion.endsAt).getTime() + (promotion.claimGraceDays ?? DEFAULT_CLAIM_GRACE_DAYS) * DAY_MS);

const GearPromotionSchema = new Schema(
  {
    key: { type: String, required: true, maxlength: 64, match: /^[a-z0-9][a-z0-9-]*$/ },
    campaignRef: { type: new Schema(CampaignRefSchemaDefinition, { _id: false }), required: true },
    // Validated by the zod unions in pre('validate'), so a new member needs no schema change here.
    trigger: { type: Schema.Types.Mixed, required: true },
    reward: { type: Schema.Types.Mixed, required: true },
    pool: {
      maxCredits: { type: Number, default: null, min: 1 },
      maxClaims: { type: Number, default: null, min: 1 },
      recipients: { type: Number, default: null, min: 0 },
      recipientsStaff: { type: Number, min: 0 },
      confirmedMaxCredits: { type: Number, default: null, min: 1 },
    },
    granted: {
      credits: { type: Number, required: true, default: 0, min: 0 },
      claims: { type: Number, required: true, default: 0, min: 0 },
      staffCredits: { type: Number, min: 0 },
      staffClaims: { type: Number, min: 0 },
    },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    claimGraceDays: { type: Number, default: DEFAULT_CLAIM_GRACE_DAYS, min: 0, max: MAX_CLAIM_GRACE_DAYS },
    // No default: an absent zone marks a legacy row, read as DEFAULT_CAMPAIGN_TIME_ZONE.
    timeZone: { type: String, maxlength: 64, validate: { validator: isValidTimeZone, message: 'Invalid time zone' } },
    status: { type: String, required: true, enum: ['draft', 'active', 'paused', 'ended'], default: 'draft' },
    title: { type: String, default: null, maxlength: 80 },
    blurb: { type: String, default: null, maxlength: 200 },
    createdBy: { type: String, default: null },
    activatedBy: { type: String, default: null },
  },
  {
    timestamps: true,
    collection: 'gear_promotions',
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

GearPromotionSchema.pre('validate', function () {
  this.set('trigger', GearPromotionTriggerSchema.parse(this.get('trigger')));
  const reward = GearPromotionRewardSchema.parse(this.get('reward'));
  this.set('reward', reward);
  if (reward.kind === 'credits' && !this.get('pool.maxCredits')) {
    throw new Error('A credits reward needs pool.maxCredits');
  }
  if (this.get('endsAt') <= this.get('startsAt')) throw new Error('endsAt must be after startsAt');
});

GearPromotionSchema.index({ key: 1 }, { unique: true });
GearPromotionSchema.index({ status: 1, startsAt: 1, endsAt: 1 });
GearPromotionSchema.index({ 'campaignRef.channel': 1, 'campaignRef.id': 1 });

export const GearPromotion: Model<IGearPromotionDocument> =
  (mongoose.models.GearPromotion as mongoose.Model<IGearPromotionDocument>) ||
  model<IGearPromotionDocument>('GearPromotion', GearPromotionSchema);

// A missing counter counts from 0. Its own guard, not pre('validate'): that hook runs on save/create
// only, so a row written by an update or by hand could otherwise skip the cap.
const fitsUnder = (granted: string, add: number, ceiling: string) => ({
  $lte: [{ $add: [{ $ifNull: [granted, 0] }, add] }, ceiling],
});
/** The credits cap is required: a row without a numeric one reserves nothing. */
const withinRequiredCeiling = (granted: string, add: number, ceiling: string) => ({
  $and: [{ $isNumber: ceiling }, fitsUnder(granted, add, ceiling)],
});
/** An optional ceiling (the first-N limit) that is unset does not limit. */
const withinOptionalCeiling = (granted: string, add: number, ceiling: string) => ({
  $or: [{ $eq: [{ $ifNull: [ceiling, null] }, null] }, fitsUnder(granted, add, ceiling)],
});

export class GearPromotionRepository extends BaseRepository<IGearPromotionDocument> {
  constructor(m: Model<IGearPromotionDocument>) {
    super(m);
  }

  async findByKey(key: string): Promise<IGearPromotionDocument | null> {
    return this.model.findOne({ key }).lean<IGearPromotionDocument>();
  }

  /** Active promotions whose window has opened by `now`, ended ones included until their status changes. */
  async listStarted(now: Date): Promise<IGearPromotionDocument[]> {
    return this.model
      .find({ status: 'active', startsAt: { $lte: now } })
      .sort({ endsAt: 1 })
      .lean<IGearPromotionDocument[]>();
  }

  /** A campaign's promotions in creation order, the order `{{gearLink}}` and the admin list use. */
  async listByCampaign(campaignRef: CampaignRef): Promise<IGearPromotionDocument[]> {
    return this.model
      .find({ 'campaignRef.channel': campaignRef.channel, 'campaignRef.id': campaignRef.id })
      .sort({ createdAt: 1, _id: 1 })
      .lean<IGearPromotionDocument[]>();
  }

  /** A channel's promotions across every campaign, newest window first, for the admin Promotions list. */
  async listByChannel(channel: CampaignRef['channel'], limit: number): Promise<IGearPromotionDocument[]> {
    return this.model
      .find({ 'campaignRef.channel': channel })
      .sort({ startsAt: -1, _id: -1 })
      .limit(limit)
      .lean<IGearPromotionDocument[]>();
  }

  /**
   * Moves a promotion from one of `from` to `to`, with `set` applied in the same write, only if its
   * status is still one of `from` and, when `unchanged` is given, its pool and grant totals still
   * match it (a claim can grant in between). Returns the updated promotion, or null when either moved first.
   */
  async transition(
    id: string,
    from: readonly GearPromotionStatus[],
    to: GearPromotionStatus,
    set: Record<string, unknown> = {},
    unchanged?: Pick<IGearPromotionDocument, 'pool' | 'granted'>
  ): Promise<IGearPromotionDocument | null> {
    const poolAndGrants = unchanged && {
      'pool.maxCredits': unchanged.pool.maxCredits ?? null,
      'pool.maxClaims': unchanged.pool.maxClaims ?? null,
      'pool.recipients': unchanged.pool.recipients ?? null,
      'pool.recipientsStaff': unchanged.pool.recipientsStaff ?? null,
      'granted.credits': unchanged.granted.credits,
      'granted.claims': unchanged.granted.claims,
    };
    return this.model
      .findOneAndUpdate(
        { _id: id, status: { $in: [...from] }, ...poolAndGrants },
        { $set: { ...set, status: to } },
        { returnDocument: 'after', runValidators: true }
      )
      .lean<IGearPromotionDocument>();
  }

  /** Deletes the promotion only while it is a draft. Returns whether it did. */
  async deleteDraft(id: string): Promise<boolean> {
    const result = await this.model.deleteOne({ _id: id, status: 'draft' });
    return result.deletedCount === 1;
  }

  /**
   * Re-caps a promotion from the delivered recipient counts and the bonus terms at write time.
   * A recount can overlap an edit, an activation, or a claim:
   * - a draft takes `deliveredMaxCredits`;
   * - an active or paused promotion takes it up to the cap a person confirmed (`pool.confirmedMaxCredits`),
   *   never above it, so a later recount can restore a cap an earlier one lowered;
   * - an ended promotion is left alone;
   * - the cap never drops below what has already been granted.
   */
  async setPoolCap(id: string, { recipients, staff }: { recipients: number; staff: number }): Promise<void> {
    const current = { $ifNull: ['$pool.maxCredits', null] };
    // Rows activated before confirmedMaxCredits existed fall back to the current cap: lower-only, as before.
    const confirmed = { $ifNull: ['$pool.confirmedMaxCredits', current] };
    // Matches computePoolMaxCredits using the amount and first-N limit committed when this write runs.
    const people = { $min: [recipients, { $ifNull: ['$pool.maxClaims', recipients] }] };
    const deliveredMaxCredits = { $multiply: ['$reward.amount', { $max: [people, 1] }] };
    // update-validators-off: aggregation-pipeline update; counts are nonnegative and the cap uses a positive bonus amount
    await this.model.updateOne(
      { _id: id, status: { $ne: 'ended' }, 'reward.kind': 'credits', 'reward.amount': { $gt: 0 } },
      [
        {
          $set: {
            'pool.recipients': recipients,
            'pool.recipientsStaff': staff,
            'pool.maxCredits': {
              $switch: {
                branches: [
                  { case: { $eq: ['$status', 'draft'] }, then: { $max: [deliveredMaxCredits, '$granted.credits'] } },
                  // A running promotion with no confirmed cap cannot pay (reserve needs a number); keep it so.
                  { case: { $eq: [current, null] }, then: current },
                ],
                default: { $max: [{ $min: [deliveredMaxCredits, confirmed] }, '$granted.credits'] },
              },
            },
          },
        },
      ],
      { updatePipeline: true }
    );
  }

  /**
   * Reserves one claim worth `credits` against the pool, unless that would pass any of its
   * ceilings or `now` is at or past its claim-by (the same bound as promotionClaimBy). Returns false
   * when it cannot. `isStaff` also counts it in the staff totals, which limit nothing.
   * Run it inside the payout's transaction so a rollback releases the reservation.
   */
  async reserve(id: string, credits: number, now: Date = new Date(), isStaff = false): Promise<boolean> {
    const claimBy = {
      $add: ['$endsAt', { $multiply: [{ $ifNull: ['$claimGraceDays', DEFAULT_CLAIM_GRACE_DAYS] }, DAY_MS] }],
    };
    const updated = await this.model.findOneAndUpdate(
      {
        _id: id,
        status: 'active',
        $expr: {
          $and: [
            { $lt: [now, claimBy] },
            withinRequiredCeiling('$granted.credits', credits, '$pool.maxCredits'),
            withinOptionalCeiling('$granted.claims', 1, '$pool.maxClaims'),
          ],
        },
      },
      {
        $inc: {
          'granted.credits': credits,
          'granted.claims': 1,
          ...(isStaff && { 'granted.staffCredits': credits, 'granted.staffClaims': 1 }),
        },
      },
      { returnDocument: 'after', projection: { _id: 1 }, runValidators: true }
    );
    return updated !== null;
  }

  /**
   * Gives back one claim worth `credits`, the reverse of reserve(), flooring every counter at 0. Pass the
   * `isStaff` it was reserved with. Applies in any status and after claim-by, so an ended promotion's
   * totals still drop. Returns false when no such promotion exists. Run it inside the reset's transaction.
   */
  async release(id: string, credits: number, isStaff = false): Promise<boolean> {
    const lowered = (counter: string, by: number) => ({
      $max: [0, { $subtract: [{ $ifNull: [counter, 0] }, by] }],
    });
    // update-validators-off: aggregation-pipeline update, which Mongoose cannot validate; $max keeps every counter at its min of 0
    const result = await this.model.updateOne(
      { _id: id },
      [
        {
          $set: {
            'granted.credits': lowered('$granted.credits', credits),
            'granted.claims': lowered('$granted.claims', 1),
            ...(isStaff && {
              'granted.staffCredits': lowered('$granted.staffCredits', credits),
              'granted.staffClaims': lowered('$granted.staffClaims', 1),
            }),
          },
        },
      ],
      { updatePipeline: true }
    );
    return result.matchedCount === 1;
  }
}

export const gearPromotionRepository = new GearPromotionRepository(GearPromotion);
