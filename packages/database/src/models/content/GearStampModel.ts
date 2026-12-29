import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

/**
 * GearStamp - a first-use record for Gears (the feature tour and its rewards) whose
 * actions leave no other queryable trace. Most gears are DERIVED (see
 * apps/client/server/services/gears/catalog.ts); a stamp exists only where derivation is impossible.
 *
 * The collection also holds one `unlocked:<gear>` row per gear a user has been seen to unlock, which
 * is analytics bookkeeping and never an unlock check (apps/client/server/services/gears/unlocks.ts).
 *
 * One row per (userId, key), unique compound index; writers upsert and treat
 * E11000 as success. Rows are permanent.
 */
export interface IGearStampDocument extends Document {
  id: string;
  userId: string;
  key: string;
  createdAt: Date;
  updatedAt: Date;
}

const GearStampSchema = new Schema(
  {
    userId: { type: String, required: true },
    key: { type: String, required: true, maxlength: 64 },
  },
  {
    timestamps: true,
    collection: 'gear_stamps',
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

GearStampSchema.index({ userId: 1, key: 1 }, { unique: true });

export const GearStamp: Model<IGearStampDocument> =
  (mongoose.models.GearStamp as mongoose.Model<IGearStampDocument>) ||
  model<IGearStampDocument>('GearStamp', GearStampSchema);

export class GearStampRepository extends BaseRepository<IGearStampDocument> {
  constructor(m: Model<IGearStampDocument>) {
    super(m);
  }

  /** Idempotent stamp: upsert; duplicate = already stamped = success. True when this call wrote the row. */
  async stamp(userId: string, key: string): Promise<boolean> {
    const { upsertedCount } = await this.model.updateOne(
      { userId, key },
      { $setOnInsert: { userId, key } },
      { upsert: true }
    );
    return upsertedCount === 1;
  }

  async stampedKeys(userId: string): Promise<Set<string>> {
    const rows = await this.model.find({ userId }).select('key').lean<Array<{ key: string }>>();
    return new Set(rows.map(r => r.key));
  }
}

export const gearStampRepository = new GearStampRepository(GearStamp);
