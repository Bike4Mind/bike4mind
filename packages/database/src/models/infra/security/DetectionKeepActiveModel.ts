import '../../../registerMongoosePlugins';
import mongoose, { Schema, type Model } from 'mongoose';

/**
 * An admin's decision that an account named in a confirmed detection may stay active. Keyed by the
 * account, so it covers every case naming it, until it is undone. The reason lives in the audit log.
 */
export type DetectionKeepActiveDocument = {
  /** The kept account's user id. */
  _id: string;
  keptBy: string | null;
  keptAt: Date;
};

const schema = new Schema<DetectionKeepActiveDocument>(
  {
    _id: { type: String, required: true },
    keptBy: { type: String, default: null },
    keptAt: { type: Date, required: true },
  },
  { versionKey: false, collection: 'DetectionKeepActive' }
);

export const DetectionKeepActiveModel: Model<DetectionKeepActiveDocument> =
  (mongoose.models.DetectionKeepActive as Model<DetectionKeepActiveDocument>) ??
  mongoose.model<DetectionKeepActiveDocument>('DetectionKeepActive', schema);

export const detectionKeepActiveRepository = {
  /** False when the account was already kept; the first admin's decision stands. */
  async keep(userId: string, keptBy: string, now = new Date()): Promise<boolean> {
    const previous = await DetectionKeepActiveModel.findOneAndUpdate(
      { _id: userId },
      { $setOnInsert: { keptBy, keptAt: now } },
      { upsert: true, returnDocument: 'before', runValidators: true }
    ).lean();
    return previous === null;
  },

  /** False when the account was not kept. */
  async undo(userId: string): Promise<boolean> {
    const { deletedCount } = await DetectionKeepActiveModel.deleteOne({ _id: userId });
    return deletedCount === 1;
  },

  async findByUserIds(userIds: string[]): Promise<DetectionKeepActiveDocument[]> {
    if (userIds.length === 0) return [];
    return DetectionKeepActiveModel.find({ _id: { $in: userIds } }).lean<DetectionKeepActiveDocument[]>();
  },

  /** Account deletion: drops the decision about the user and unnames them on the ones they made. */
  async removeUser(userId: string): Promise<void> {
    await DetectionKeepActiveModel.deleteOne({ _id: userId });
    await DetectionKeepActiveModel.updateMany({ keptBy: userId }, { $set: { keptBy: null } }, { runValidators: true });
  },
};
