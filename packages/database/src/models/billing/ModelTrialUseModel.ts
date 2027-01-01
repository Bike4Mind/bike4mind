import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';

/**
 * Free tries of the trial model an account has used (packages/server-utils/src/billing/modelTrial.ts). Keyed by the
 * user id, so the unique `_id` index is what makes a claim atomic. Deleted with the account.
 */
type ModelTrialUse = { _id: string; used: number };

const modelTrialUseSchema = new Schema<ModelTrialUse>(
  {
    _id: { type: String, required: true },
    used: { type: Number, required: true, min: 0 },
  },
  { versionKey: false, timestamps: true }
);

export const ModelTrialUseModel: mongoose.Model<ModelTrialUse> =
  (mongoose.models.ModelTrialUse as mongoose.Model<ModelTrialUse>) ??
  mongoose.model<ModelTrialUse>('ModelTrialUse', modelTrialUseSchema);

const isDuplicate = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

export const modelTrialUseRepository = {
  async used(userId: string): Promise<number> {
    const row = await ModelTrialUseModel.findById(userId, { used: 1 }).lean();
    return row?.used ?? 0;
  },

  /** Takes one try while fewer than `limit` are used; false when none is left. Safe under parallel requests. */
  async claim(userId: string, limit: number): Promise<boolean> {
    if (!(limit >= 1)) return false;
    const underLimit = { _id: userId, used: { $lt: limit } };
    try {
      await ModelTrialUseModel.updateOne(underLimit, { $inc: { used: 1 } }, { upsert: true, runValidators: true });
      return true;
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      // The row exists: either no try is left, or a parallel first claim just created it.
      const { modifiedCount } = await ModelTrialUseModel.updateOne(
        underLimit,
        { $inc: { used: 1 } },
        { runValidators: true }
      );
      return modifiedCount === 1;
    }
  },

  /** Gives one claimed try back. */
  async giveBack(userId: string): Promise<void> {
    await ModelTrialUseModel.updateOne(
      { _id: userId, used: { $gt: 0 } },
      { $inc: { used: -1 } },
      { runValidators: true }
    );
  },
};
