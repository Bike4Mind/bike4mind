import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  LAKE_DIGEST_CLAIM_RETENTION_DAYS,
  type ILakeDigestClaim,
  type ILakeDigestClaimRepository,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';

const ModelName = 'LakeDigestClaim';

export interface ILakeDigestClaimModel extends Model<ILakeDigestClaim> {}

export class LakeDigestClaimRepository extends BaseRepository<ILakeDigestClaim> implements ILakeDigestClaimRepository {
  constructor(private claimModel: ILakeDigestClaimModel) {
    super(claimModel);
    this.claimModel = claimModel;
  }

  async claim(userId: string, periodKey: string): Promise<boolean> {
    const expiresAt = new Date(Date.now() + LAKE_DIGEST_CLAIM_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    try {
      // lastErrorObject.upserted is set only when this call performed the insert.
      const result = await this.claimModel.findOneAndUpdate(
        { userId, periodKey },
        { $setOnInsert: { userId, periodKey, expiresAt } },
        { upsert: true, includeResultMetadata: true, runValidators: true }
      );
      return Boolean(result.lastErrorObject?.upserted);
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
  }

  async release(userId: string, periodKey: string): Promise<void> {
    await this.claimModel.deleteOne({ userId, periodKey });
  }
}

const LakeDigestClaimSchema = new Schema<ILakeDigestClaim>(
  {
    userId: { type: String, required: true },
    periodKey: { type: String, required: true },
    expiresAt: { type: Date, required: true },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Uniqueness is the dedupe: the claim is an upsert whose "did I win" signal is this index.
LakeDigestClaimSchema.index({ userId: 1, periodKey: 1 }, { unique: true });
LakeDigestClaimSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const LakeDigestClaim: ILakeDigestClaimModel =
  (mongoose.models[ModelName] as unknown as ILakeDigestClaimModel) ??
  model<ILakeDigestClaim, ILakeDigestClaimModel>(ModelName, LakeDigestClaimSchema);

export const lakeDigestClaimRepository = new LakeDigestClaimRepository(LakeDigestClaim);

export default LakeDigestClaim;
