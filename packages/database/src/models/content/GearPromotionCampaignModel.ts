import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import { CampaignRefSchemaDefinition, type CampaignRef } from './GearPromotionModel';

/**
 * GearPromotionCampaign - limits shared by every promotion on one campaign. Optional: a
 * campaign with no row has no per-person ceiling. Room for later campaign-wide rules
 * (e.g. a combo bonus over its promotions) without touching the promotions themselves.
 */
export interface IGearPromotionCampaignDocument extends Document {
  id: string;
  campaignRef: CampaignRef;
  /** Most credits one person can earn from all of the campaign's promotions; null for none. */
  perPersonMaxCredits?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

const GearPromotionCampaignSchema = new Schema(
  {
    campaignRef: { type: new Schema(CampaignRefSchemaDefinition, { _id: false }), required: true },
    perPersonMaxCredits: { type: Number, default: null, min: 1, max: 10_000_000 },
  },
  { timestamps: true, collection: 'gear_promotion_campaigns', toJSON: { virtuals: true } }
);

GearPromotionCampaignSchema.index({ 'campaignRef.channel': 1, 'campaignRef.id': 1 }, { unique: true });

export const GearPromotionCampaign: Model<IGearPromotionCampaignDocument> =
  (mongoose.models.GearPromotionCampaign as mongoose.Model<IGearPromotionCampaignDocument>) ||
  model<IGearPromotionCampaignDocument>('GearPromotionCampaign', GearPromotionCampaignSchema);

export class GearPromotionCampaignRepository extends BaseRepository<IGearPromotionCampaignDocument> {
  constructor(m: Model<IGearPromotionCampaignDocument>) {
    super(m);
  }

  async findByCampaign(campaignRef: CampaignRef): Promise<IGearPromotionCampaignDocument | null> {
    return this.model
      .findOne({ 'campaignRef.channel': campaignRef.channel, 'campaignRef.id': campaignRef.id })
      .lean<IGearPromotionCampaignDocument>();
  }

  /** Sets (or clears, with null) the campaign's per-person ceiling, creating its row on first use. */
  async setPerPersonMaxCredits(campaignRef: CampaignRef, perPersonMaxCredits: number | null): Promise<void> {
    await this.model.updateOne(
      { 'campaignRef.channel': campaignRef.channel, 'campaignRef.id': campaignRef.id },
      { $set: { perPersonMaxCredits }, $setOnInsert: { campaignRef } },
      { upsert: true, runValidators: true }
    );
  }
}

export const gearPromotionCampaignRepository = new GearPromotionCampaignRepository(GearPromotionCampaign);
