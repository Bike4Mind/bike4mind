import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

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

/**
 * GearPromotion - a time-boxed credit bonus on top of one gear, earned by recipients of one
 * campaign (on any channel, see CampaignRef) who complete the gear's action inside the window. Paid once per person
 * (ledger transactionId `gear-promo:<key>:<userId>`) and never past `poolCredits` in total.
 *
 * `grantedCredits` is the running total reserved by claims; the claim route raises it in the
 * same transaction as the payout (see reserveCredits), so a rollback hands it back.
 * Eligibility and the action checks live in apps/client/server/services/gears/promotions.ts.
 */
export interface IGearPromotionDocument extends Document {
  id: string;
  /** Slug carried in the campaign link (`/gears?gear=<key>`); immutable once active. */
  key: string;
  /** The promoted gear's GearKey. Only gears with a promotion action can be promoted. */
  gearKey: string;
  /** Bonus paid to each person. */
  credits: number;
  /** Ceiling on the sum of all bonuses paid or queued. */
  poolCredits: number;
  grantedCredits: number;
  startsAt: Date;
  endsAt: Date;
  /** The campaign whose recipients can earn it. */
  campaignRef: CampaignRef;
  /** Per-action knobs, e.g. `{ minConnectedSeconds: 30 }` for voice. */
  params: Record<string, unknown>;
  status: GearPromotionStatus;
  title?: string | null;
  /** Card and banner text, e.g. "Finish a voice call of 30 seconds or more by Dec 25." */
  blurb?: string | null;
  createdBy?: string | null;
  activatedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const GearPromotionSchema = new Schema(
  {
    key: { type: String, required: true, maxlength: 64, match: /^[a-z0-9][a-z0-9-]*$/ },
    gearKey: { type: String, required: true, maxlength: 64 },
    credits: { type: Number, required: true, min: 1, max: 1_000_000 },
    poolCredits: { type: Number, required: true, min: 1, max: 100_000_000 },
    grantedCredits: { type: Number, required: true, default: 0, min: 0 },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    campaignRef: {
      type: new Schema(
        {
          channel: { type: String, required: true, enum: [...CAMPAIGN_CHANNELS] },
          id: { type: String, required: true },
        },
        { _id: false }
      ),
      required: true,
    },
    params: { type: Schema.Types.Mixed, default: {} },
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

GearPromotionSchema.index({ key: 1 }, { unique: true });
GearPromotionSchema.index({ status: 1, startsAt: 1, endsAt: 1 });
GearPromotionSchema.index({ 'campaignRef.channel': 1, 'campaignRef.id': 1 });

export const GearPromotion: Model<IGearPromotionDocument> =
  (mongoose.models.GearPromotion as mongoose.Model<IGearPromotionDocument>) ||
  model<IGearPromotionDocument>('GearPromotion', GearPromotionSchema);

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

  /**
   * Adds `credits` to the promotion's running total unless that would pass its pool. Returns
   * false when the pool cannot cover it. Run it inside the payout's transaction so a rollback
   * releases the reservation.
   */
  async reserveCredits(id: string, credits: number): Promise<boolean> {
    const updated = await this.model.findOneAndUpdate(
      { _id: id, status: 'active', $expr: { $lte: [{ $add: ['$grantedCredits', credits] }, '$poolCredits'] } },
      { $inc: { grantedCredits: credits } },
      { new: true, projection: { _id: 1 }, runValidators: true }
    );
    return updated !== null;
  }
}

export const gearPromotionRepository = new GearPromotionRepository(GearPromotion);
