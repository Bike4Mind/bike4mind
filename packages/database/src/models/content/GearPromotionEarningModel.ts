import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import { CampaignRefSchemaDefinition, type CampaignRef } from './GearPromotionModel';

/**
 * GearPromotionEarning - what one person has earned (paid or queued) from one campaign's
 * promotions. Kept for every claim, so a per-person ceiling set later still counts earlier
 * claims. The claim route raises it in the payout's transaction (see reserve).
 */
export interface IGearPromotionEarningDocument extends Document {
  id: string;
  campaignRef: CampaignRef;
  userId: string;
  credits: number;
  createdAt: Date;
  updatedAt: Date;
}

const GearPromotionEarningSchema = new Schema(
  {
    campaignRef: { type: new Schema(CampaignRefSchemaDefinition, { _id: false }), required: true },
    userId: { type: String, required: true },
    credits: { type: Number, required: true, default: 0, min: 0 },
  },
  { timestamps: true, collection: 'gear_promotion_earnings', toJSON: { virtuals: true } }
);

GearPromotionEarningSchema.index({ 'campaignRef.channel': 1, 'campaignRef.id': 1, userId: 1 }, { unique: true });

export const GearPromotionEarning: Model<IGearPromotionEarningDocument> =
  (mongoose.models.GearPromotionEarning as mongoose.Model<IGearPromotionEarningDocument>) ||
  model<IGearPromotionEarningDocument>('GearPromotionEarning', GearPromotionEarningSchema);

const campaignFilter = (campaignRef: CampaignRef, userId: string) => ({
  'campaignRef.channel': campaignRef.channel,
  'campaignRef.id': campaignRef.id,
  userId,
});

export class GearPromotionEarningRepository extends BaseRepository<IGearPromotionEarningDocument> {
  constructor(m: Model<IGearPromotionEarningDocument>) {
    super(m);
  }

  async creditsEarned(campaignRef: CampaignRef, userId: string): Promise<number> {
    const row = await this.model
      .findOne(campaignFilter(campaignRef, userId), { credits: 1 })
      .lean<{ credits: number }>();
    return row?.credits ?? 0;
  }

  /**
   * Adds `credits` to the person's total for the campaign unless that would pass `ceiling`
   * (null: no ceiling). Returns false when it would. Run it inside the payout's transaction:
   * two claims by one person conflict on this row, so the ceiling holds under concurrency.
   */
  async reserve(campaignRef: CampaignRef, userId: string, credits: number, ceiling: number | null): Promise<boolean> {
    const filter = campaignFilter(campaignRef, userId);
    await this.model.updateOne(
      filter,
      { $setOnInsert: { campaignRef, userId, credits: 0 } },
      { upsert: true, runValidators: true }
    );
    const updated = await this.model.updateOne(
      ceiling === null ? filter : { ...filter, credits: { $lte: ceiling - credits } },
      { $inc: { credits } },
      { runValidators: true }
    );
    return updated.modifiedCount === 1;
  }

  /**
   * Takes `credits` off the person's total for the campaign, flooring at 0: the reverse of reserve().
   * Never creates a row; returns false when the person has none. Run it inside the reset's transaction.
   */
  async release(campaignRef: CampaignRef, userId: string, credits: number): Promise<boolean> {
    // update-validators-off: aggregation-pipeline update, which Mongoose cannot validate; $max keeps credits at its min of 0
    const result = await this.model.updateOne(
      campaignFilter(campaignRef, userId),
      [{ $set: { credits: { $max: [0, { $subtract: [{ $ifNull: ['$credits', 0] }, credits] }] } } }],
      { updatePipeline: true }
    );
    return result.matchedCount === 1;
  }
}

export const gearPromotionEarningRepository = new GearPromotionEarningRepository(GearPromotionEarning);
