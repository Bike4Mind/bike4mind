import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';

/** One published exit list, stored whole so a refresh swaps it in a single write. */
type TorExitList = {
  source: string;
  addresses: string[];
  count: number;
  /** When the stored addresses were last confirmed by a good fetch. */
  refreshedAt?: Date;
  lastError?: string;
  lastErrorAt?: Date;
};

const torExitListSchema = new Schema<TorExitList>({
  source: { type: String, required: true, unique: true },
  addresses: { type: [String], default: [] },
  count: { type: Number, required: true, default: 0 },
  refreshedAt: Date,
  lastError: String,
  lastErrorAt: Date,
});

export const TorExitListModel: mongoose.Model<TorExitList> =
  (mongoose.models.TorExitList as mongoose.Model<TorExitList>) ?? mongoose.model('TorExitList', torExitListSchema);

const SOURCE = 'bulk-exit-list';
const LOOKUP_TIMEOUT_MS = 2000;

export const torExitListRepository = {
  /** Whether the stored list has `address`, and how fresh that list is; null before the first good refresh. */
  async lookup(address: string): Promise<{ listed: boolean; refreshedAt: Date } | null> {
    const list = await TorExitListModel.findOne(
      { source: SOURCE },
      { refreshedAt: 1, addresses: { $elemMatch: { $eq: address } } }
    )
      // An explicit null session keeps this read out of a caller's transaction, which a timeout would abort.
      .session(null)
      .maxTimeMS(LOOKUP_TIMEOUT_MS)
      .lean();
    if (!list?.refreshedAt) return null;
    return { listed: (list.addresses?.length ?? 0) > 0, refreshedAt: list.refreshedAt };
  },
  async lastGoodCount(): Promise<number> {
    return (await TorExitListModel.findOne({ source: SOURCE }, { count: 1 }).lean())?.count ?? 0;
  },
  async replace(addresses: Iterable<string>, refreshedAt: Date): Promise<void> {
    const entries = [...addresses];
    await TorExitListModel.updateOne(
      { source: SOURCE },
      { $set: { addresses: entries, count: entries.length, refreshedAt }, $unset: { lastError: 1, lastErrorAt: 1 } },
      { upsert: true, runValidators: true }
    );
  },
  /** Notes a failed refresh and leaves the stored addresses and their age alone. */
  async recordFailure(error: string, at: Date): Promise<void> {
    await TorExitListModel.updateOne(
      { source: SOURCE },
      { $set: { lastError: error, lastErrorAt: at } },
      { upsert: true, runValidators: true }
    );
  },
};
