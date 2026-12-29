import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';

/** Outlives the UTC day a claim is for, so late repeats from a queue still find it. */
export const FEATURE_USED_CLAIM_TTL_SECONDS = 3 * 24 * 60 * 60;

/**
 * Marks one `feature_used` event as taken, so only one process sends it. Holds the event id, a salted
 * hash, and nothing else about the user.
 */
export interface IFeatureUsedClaim {
  // The event id is the _id, so a claim is unique without waiting for a secondary index build.
  _id: string;
  createdAt: Date;
}

const FeatureUsedClaimSchema = new Schema<IFeatureUsedClaim>(
  {
    _id: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false, collection: 'feature_used_claims' }
);

FeatureUsedClaimSchema.index({ createdAt: 1 }, { expireAfterSeconds: FEATURE_USED_CLAIM_TTL_SECONDS });

export type IFeatureUsedClaimModel = Model<IFeatureUsedClaim>;

export const FeatureUsedClaim: IFeatureUsedClaimModel =
  (mongoose.models.FeatureUsedClaim as IFeatureUsedClaimModel) ||
  model<IFeatureUsedClaim, IFeatureUsedClaimModel>('FeatureUsedClaim', FeatureUsedClaimSchema);

/** Whether this call is the first to claim `eventId`. */
export async function claimFeatureUsed(eventId: string, at: Date = new Date()): Promise<boolean> {
  const result = await FeatureUsedClaim.updateOne(
    { _id: eventId },
    { $setOnInsert: { createdAt: at } },
    { upsert: true, runValidators: true }
  );
  return result.upsertedCount === 1;
}
