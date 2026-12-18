import '../../../registerMongoosePlugins';
import mongoose from 'mongoose';
import {
  ActivityInsightsReceipt,
  type IActivityInsightsReceipt,
  ACTIVITY_INSIGHTS_MAX_SUBJECTS,
} from '@bike4mind/common';

interface Report extends IActivityInsightsReceipt {
  key: string;
  expiresAt: Date;
}
const schema = new mongoose.Schema<Report>(
  {
    key: { type: String, required: true },
    reportId: { type: String, required: true },
    ownerToken: { type: String, required: true },
    intentHash: { type: String, required: true },
    state: {
      type: String,
      enum: ['running', 'retryable', 'delivery_pending', 'delivery_accepted', 'completed'],
      required: true,
    },
    admissionGeneration: { type: Number, min: 0, max: 2, required: true },
    leaseExpiresAt: { type: Number, required: true },
    subjectsBound: { type: Boolean, required: true },
    subjectIds: {
      type: [String],
      required: true,
      validate: (ids: string[]) => ids.length <= ACTIVITY_INSIGHTS_MAX_SUBJECTS,
    },
    result: {
      type: new mongoose.Schema(
        {
          message: { type: String, required: true, maxlength: 100_000 },
          displayDate: { type: String, required: true, maxlength: 128 },
          hasInsights: { type: Boolean, required: true },
          hadProviderCall: { type: Boolean, required: true },
        },
        { _id: false }
      ),
      required: false,
    },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
schema.index({ key: 1 }, { unique: true });
schema.index({ subjectIds: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ActivityInsightsReport =
  (mongoose.models.ActivityInsightsReport as mongoose.Model<Report> | undefined) ??
  mongoose.model<Report>('ActivityInsightsReport', schema);

function receipt(document: Report): IActivityInsightsReceipt {
  return ActivityInsightsReceipt.parse(
    Object.fromEntries(
      Object.keys(ActivityInsightsReceipt.shape)
        .filter(key => document[key as keyof Report] !== undefined)
        .map(key => [key, document[key as keyof Report]])
    )
  );
}
export const activityInsightsReportRepository = {
  async read(key: string): Promise<IActivityInsightsReceipt | null> {
    const document = await ActivityInsightsReport.findOne({ key, expiresAt: { $gt: new Date() } }).lean();
    return document ? receipt(document) : null;
  },
  async claim(
    key: string,
    value: IActivityInsightsReceipt,
    ttlMs: number
  ): Promise<{ claimed: boolean; existingData?: IActivityInsightsReceipt }> {
    const parsed = ActivityInsightsReceipt.parse(value);
    if (parsed.subjectsBound || parsed.subjectIds.length || parsed.result)
      throw new Error('Fresh activity report must be an empty unbound placeholder');
    try {
      await ActivityInsightsReport.create({
        _id: new mongoose.Types.ObjectId(parsed.reportId),
        key,
        ...parsed,
        expiresAt: new Date(Date.now() + ttlMs),
      });
      return { claimed: true };
    } catch (error) {
      if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000) throw error;
      const existingData = await this.read(key);
      if (!existingData) throw new Error('Activity report expired or erased; recovery required');
      return { claimed: false, existingData };
    }
  },
  async replaceOwned(key: string, ownerToken: string, value: IActivityInsightsReceipt): Promise<boolean> {
    const parsed = ActivityInsightsReceipt.parse(value);
    const result = await ActivityInsightsReport.updateOne(
      {
        _id: new mongoose.Types.ObjectId(parsed.reportId),
        key,
        ownerToken,
        expiresAt: { $gt: new Date() },
        subjectIds: { $not: { $elemMatch: { $nin: parsed.subjectIds } } },
      },
      { $set: parsed },
      { runValidators: true }
    );
    return result.matchedCount === 1;
  },
  async deleteOwned(key: string, ownerToken: string, reportId: string): Promise<void> {
    await ActivityInsightsReport.deleteOne({ _id: new mongoose.Types.ObjectId(reportId), key, ownerToken });
  },
};
