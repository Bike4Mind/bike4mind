import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  LAKE_FOLLOW_SOURCES,
  type ILakeFollow,
  type ILakeFollowRepository,
  type LakeFollowSource,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';

const ModelName = 'LakeFollow';

export interface ILakeFollowModel extends Model<ILakeFollow> {}

export class LakeFollowRepository extends BaseRepository<ILakeFollow> implements ILakeFollowRepository {
  constructor(private lakeFollowModel: ILakeFollowModel) {
    super(lakeFollowModel);
    this.lakeFollowModel = lakeFollowModel;
  }

  async follow(userId: string, dataLakeId: string, source: LakeFollowSource): Promise<void> {
    await this.lakeFollowModel.updateOne(
      { userId, dataLakeId },
      { $setOnInsert: { source } },
      { upsert: true, runValidators: true }
    );
  }

  async unfollow(userId: string, dataLakeId: string): Promise<void> {
    await this.lakeFollowModel.deleteOne({ userId, dataLakeId });
  }

  async listLakeIdsForUser(userId: string): Promise<string[]> {
    const rows = await this.lakeFollowModel.find({ userId }, { dataLakeId: 1 }).lean();
    return rows.map(row => row.dataLakeId);
  }

  async countByLakes(lakeIds: string[]): Promise<Record<string, number>> {
    if (lakeIds.length === 0) return {};
    const rows = await this.lakeFollowModel.aggregate<{ _id: string; count: number }>([
      { $match: { dataLakeId: { $in: lakeIds } } },
      { $group: { _id: '$dataLakeId', count: { $sum: 1 } } },
    ]);
    return Object.fromEntries(rows.map(row => [row._id, row.count]));
  }

  async deleteAllForUser(userId: string): Promise<number> {
    const res = await this.lakeFollowModel.deleteMany({ userId });
    return res.deletedCount ?? 0;
  }
}

// Ids are plain strings, matching DataLakeAccessGrant.dataLakeId and the Favorite userId.
export const LakeFollowSchema: Schema<ILakeFollow> = new Schema<ILakeFollow>(
  {
    userId: { type: String, required: true },
    dataLakeId: { type: String, required: true },
    source: { type: String, enum: [...LAKE_FOLLOW_SOURCES], required: true },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

LakeFollowSchema.index({ userId: 1, dataLakeId: 1 }, { unique: true });
LakeFollowSchema.index({ dataLakeId: 1 });

export const LakeFollow: ILakeFollowModel =
  (mongoose.models[ModelName] as unknown as ILakeFollowModel) ??
  model<ILakeFollow, ILakeFollowModel>(ModelName, LakeFollowSchema);

export const lakeFollowRepository = new LakeFollowRepository(LakeFollow);

export default LakeFollow;
