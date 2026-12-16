import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import { randomUUID } from 'node:crypto';

export interface LakeMemorySourceCoverageInput {
  dataLakeId: string;
  fabFileId: string;
  ownerUserId: string;
  datalakeTag: string;
  generation: string;
  fingerprint: string;
}

export interface LakeMemorySourceCoverageRow extends LakeMemorySourceCoverageInput {
  token: string;
  status: 'pending' | 'covered' | 'failed';
  coveredAt?: Date;
}

const schema = new Schema<LakeMemorySourceCoverageRow>(
  {
    dataLakeId: { type: String, required: true },
    fabFileId: { type: String, required: true },
    ownerUserId: { type: String, required: true },
    datalakeTag: { type: String, required: true },
    generation: { type: String, required: true },
    fingerprint: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    token: { type: String, required: true },
    status: { type: String, enum: ['pending', 'covered', 'failed'], required: true },
    coveredAt: { type: Date },
  },
  { timestamps: true }
);
schema.index({ dataLakeId: 1, fabFileId: 1 }, { unique: true });
schema.index({ ownerUserId: 1, datalakeTag: 1, fabFileId: 1 });

export const LakeMemorySourceCoverage =
  (mongoose.models.LakeMemorySourceCoverage as mongoose.Model<LakeMemorySourceCoverageRow>) ??
  mongoose.model<LakeMemorySourceCoverageRow>('LakeMemorySourceCoverage', schema);

export const lakeMemorySourceCoverageRepository = {
  async find(dataLakeId: string, fabFileId: string): Promise<LakeMemorySourceCoverageRow | null> {
    return LakeMemorySourceCoverage.findOne({ dataLakeId, fabFileId }).lean();
  },
  async claim(
    input: LakeMemorySourceCoverageInput,
    previousToken: string | null
  ): Promise<LakeMemorySourceCoverageRow | null> {
    const token = randomUUID();
    if (previousToken) {
      return LakeMemorySourceCoverage.findOneAndUpdate(
        { dataLakeId: input.dataLakeId, fabFileId: input.fabFileId, token: previousToken, status: { $ne: 'pending' } },
        { $set: { ...input, token, status: 'pending' }, $unset: { coveredAt: '' } },
        { returnDocument: 'after', runValidators: true }
      ).lean();
    }
    try {
      return (await LakeMemorySourceCoverage.create({ ...input, token, status: 'pending' })).toObject();
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) return null;
      throw error;
    }
  },
  async owns(dataLakeId: string, fabFileId: string, token: string): Promise<boolean> {
    return !!(await LakeMemorySourceCoverage.exists({ dataLakeId, fabFileId, token, status: 'pending' }));
  },
  async complete(dataLakeId: string, fabFileId: string, token: string): Promise<boolean> {
    const result = await LakeMemorySourceCoverage.updateOne(
      { dataLakeId, fabFileId, token, status: 'pending' },
      { $set: { status: 'covered', coveredAt: new Date() } },
      { runValidators: true }
    );
    return result.matchedCount === 1;
  },
  async fail(dataLakeId: string, fabFileId: string, token: string): Promise<void> {
    await LakeMemorySourceCoverage.updateOne(
      { dataLakeId, fabFileId, token, status: 'pending' },
      { $set: { status: 'failed' } },
      { runValidators: true }
    );
  },
  async discard(dataLakeId: string, fabFileId: string, token: string): Promise<void> {
    await LakeMemorySourceCoverage.deleteOne({ dataLakeId, fabFileId, token, status: 'pending' });
  },
  /** Re-point every coverage row of one lake principal to `ownerUserId`, whatever owner it carries now. */
  async reassignOwner(datalakeTag: string, ownerUserId: string): Promise<number> {
    if (!datalakeTag) throw new Error('reassignOwner requires a datalakeTag');
    const res = await LakeMemorySourceCoverage.updateMany(
      { datalakeTag, ownerUserId: { $ne: ownerUserId } },
      { $set: { ownerUserId } },
      { runValidators: true }
    );
    return res.modifiedCount ?? 0;
  },
};
