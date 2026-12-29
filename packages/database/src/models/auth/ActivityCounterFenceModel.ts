import '../../registerMongoosePlugins';
import mongoose, { Schema, type Model } from 'mongoose';

type ActivityCounterFenceDocument = {
  /** The account's user id. An ObjectId, so every spelling of an id reaches the same fence. */
  _id: mongoose.Types.ObjectId;
  sequence: number;
};

const ActivityCounterFenceSchema = new Schema<ActivityCounterFenceDocument>(
  {
    _id: { type: Schema.Types.ObjectId, required: true },
    sequence: { type: Number, required: true, min: 0 },
  },
  { versionKey: false }
);

export const ActivityCounterFence: Model<ActivityCounterFenceDocument> =
  (mongoose.models.ActivityCounterFence as Model<ActivityCounterFenceDocument>) ??
  mongoose.model<ActivityCounterFenceDocument>('ActivityCounterFence', ActivityCounterFenceSchema);

const advance = async (userId: string, session?: mongoose.ClientSession): Promise<void> => {
  const write = ActivityCounterFence.updateOne(
    { _id: userId },
    { $inc: { sequence: 1 } },
    { upsert: true, runValidators: true }
  );
  if (session) write.session(session);
  await write;
};

/**
 * Serializes activity counter writes with account erasure. Both sides write the account's fence, so
 * MongoDB orders them:
 * - the counter writer checks the account and advances the fence in the counters' transaction;
 * - erasure marks or deletes the account, then advances the fence, then clears the counters.
 * A writer that got there first has committed by the time erasure continues, so its rows are cleared
 * too. A later one conflicts, retries and finds the account closed.
 *
 * The fence is not a field on `User`: a plain write to a document held by an open transaction waits on
 * the server and keeps its pooled connection, and credit settlement writes `User` on every completion.
 */
export const activityCounterFence = {
  /** Call in the counters' transaction, or after an erasure marker is stored and before counters are cleared. */
  advance,

  /** Call in the transaction that deletes the account. Advances first: deleting an absent fence orders nothing. */
  async retire(userId: string, session: mongoose.ClientSession): Promise<void> {
    await advance(userId, session);
    await ActivityCounterFence.deleteOne({ _id: userId }, { session });
  },
};
