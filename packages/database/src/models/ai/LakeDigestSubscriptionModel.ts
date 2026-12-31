import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  LAKE_DIGEST_CADENCES,
  type LakeDigestCadence,
  type ILakeDigestSubscription,
  type ILakeDigestSubscriptionRepository,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';

const ModelName = 'LakeDigestSubscription';

export interface ILakeDigestSubscriptionModel extends Model<ILakeDigestSubscription> {}

export class LakeDigestSubscriptionRepository
  extends BaseRepository<ILakeDigestSubscription>
  implements ILakeDigestSubscriptionRepository
{
  constructor(private subscriptionModel: ILakeDigestSubscriptionModel) {
    super(subscriptionModel);
    this.subscriptionModel = subscriptionModel;
  }

  async subscribe(
    userId: string,
    dataLakeId: string,
    now: Date,
    cadence?: LakeDigestCadence
  ): Promise<ILakeDigestSubscription> {
    const row = await this.subscriptionModel
      .findOneAndUpdate(
        { userId, dataLakeId },
        {
          ...(cadence ? { $set: { cadence } } : {}),
          $setOnInsert: {
            ...(cadence ? {} : { cadence: 'daily' }),
            coveredThrough: now,
            lastProcessedAt: null,
          },
        },
        { upsert: true, returnDocument: 'after', runValidators: true }
      )
      .lean({ virtuals: true });
    return row as ILakeDigestSubscription;
  }

  async unsubscribe(userId: string, dataLakeId: string): Promise<void> {
    await this.subscriptionModel.deleteOne({ userId, dataLakeId });
  }

  async listByUser(userId: string): Promise<ILakeDigestSubscription[]> {
    const rows = await this.subscriptionModel.find({ userId }).sort({ createdAt: 1 }).lean({ virtuals: true });
    return rows as ILakeDigestSubscription[];
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const res = await this.subscriptionModel.deleteMany({ userId });
    return res.deletedCount ?? 0;
  }

  async listAll(): Promise<ILakeDigestSubscription[]> {
    const rows = await this.subscriptionModel.find({}).lean({ virtuals: true });
    return rows as ILakeDigestSubscription[];
  }

  async recordProcessed(userId: string, dataLakeId: string, processedAt: Date, coveredThrough?: Date): Promise<void> {
    await this.subscriptionModel.updateOne(
      { userId, dataLakeId },
      {
        $set: { lastProcessedAt: processedAt },
        ...(coveredThrough ? { $max: { coveredThrough } } : {}),
      },
      { runValidators: true }
    );
  }

  async deleteAllForLake(dataLakeId: string): Promise<number> {
    const res = await this.subscriptionModel.deleteMany({ dataLakeId });
    return res.deletedCount ?? 0;
  }
}

// Ids are plain strings, matching LakeFollow.
export const LakeDigestSubscriptionSchema: Schema<ILakeDigestSubscription> = new Schema<ILakeDigestSubscription>(
  {
    userId: { type: String, required: true },
    dataLakeId: { type: String, required: true },
    cadence: { type: String, enum: [...LAKE_DIGEST_CADENCES], required: true },
    coveredThrough: { type: Date, required: true },
    lastProcessedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

LakeDigestSubscriptionSchema.index({ userId: 1, dataLakeId: 1 }, { unique: true });
LakeDigestSubscriptionSchema.index({ dataLakeId: 1 });

export const LakeDigestSubscription: ILakeDigestSubscriptionModel =
  (mongoose.models[ModelName] as unknown as ILakeDigestSubscriptionModel) ??
  model<ILakeDigestSubscription, ILakeDigestSubscriptionModel>(ModelName, LakeDigestSubscriptionSchema);

export const lakeDigestSubscriptionRepository = new LakeDigestSubscriptionRepository(LakeDigestSubscription);

export default LakeDigestSubscription;
