import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import { EXPLORE_PUBLIC_METRICS, type ExplorePublicMetric } from '@bike4mind/common';
import { ANALYTICS_DAY_PATTERN } from './AnalyticsUserDayModel';

/**
 * How often signed-out visitors did something in Explore on one UTC day. Holds the day, the metric and
 * the count only: nothing about a visitor or a page may be added here.
 */
export type IExploreDailyTotal = {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  metric: ExplorePublicMetric;
  count: number;
};

const ExploreDailyTotalSchema = new Schema<IExploreDailyTotal>(
  {
    day: { type: String, required: true, match: ANALYTICS_DAY_PATTERN },
    metric: { type: String, required: true, enum: [...EXPLORE_PUBLIC_METRICS] },
    count: { type: Number, required: true, default: 0 },
  },
  { versionKey: false, collection: 'explore_daily_totals' }
);

// Unique so concurrent first events of a day land on one row.
ExploreDailyTotalSchema.index({ day: 1, metric: 1 }, { unique: true });

export type IExploreDailyTotalModel = Model<IExploreDailyTotal>;

export const ExploreDailyTotal: IExploreDailyTotalModel =
  (mongoose.models.ExploreDailyTotal as IExploreDailyTotalModel) ||
  model<IExploreDailyTotal, IExploreDailyTotalModel>('ExploreDailyTotal', ExploreDailyTotalSchema);

export const exploreDailyTotalRepository = {
  /** Counts one event on the UTC day of `at`. */
  async increment(metric: ExplorePublicMetric, at: Date = new Date()): Promise<void> {
    const day = at.toISOString().slice(0, 10);
    // MongoDB retries an upsert that loses the race to insert the row, given the unique index.
    await ExploreDailyTotal.updateOne({ day, metric }, { $inc: { count: 1 } }, { upsert: true, runValidators: true });
  },
};
