import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import type { IMongoDocument } from '@bike4mind/common';
import { ANALYTICS_DAY_PATTERN } from './AnalyticsUserDayModel';

export interface IAnalyticsDailySignups {
  legit: number;
  suspected: number;
  unclassified: number;
  bySignal: Record<string, number>;
}

/** Public API users: counted separately and never part of dau/wau/mau. */
export interface IAnalyticsDailyApiUsers {
  dau: number;
  wau: number;
  mau: number;
}

/**
 * Activity of the internal accounts the top-level counts exclude (admin, system, synthetic, staff domain).
 * userIds lets WAU/MAU be re-derived as the union over the window without per-user rows for them.
 */
export interface IAnalyticsDailyInternal {
  dau: number;
  wau: number;
  mau: number;
  /** Distinct users on either side in the window; less than wau + internal wau when a user's flags changed in it. */
  allWau: number;
  allMau: number;
  /** False while a row in the MAU window predates internal counts, so the window undercounts. */
  windowComplete: boolean;
  userIds: string[];
  requestsBySource: Record<string, number>;
}

/** Country bucket for a user whose country is not known (never an ISO code, so it cannot collide). */
export const ANALYTICS_UNKNOWN_COUNTRY = 'unknown';

/**
 * Counts by country (ISO 3166-1 alpha-2, or ANALYTICS_UNKNOWN_COUNTRY), over the same population as the
 * top-level counts, so each map sums to its top-level counterpart. Country rule: analytics/countryRollup.ts
 * in @bike4mind/server-utils.
 */
export interface IAnalyticsDailyByCountry {
  /** MAU ending on this day, by each user's country as of the end of the day; sums to `mau`. */
  mau: Record<string, number>;
  /** The day's signup cohort by country; sums to `signups.legit` and `signups.suspected`. */
  signups: Record<string, { legit: number; suspected: number }>;
  /**
   * Paying subscriptions by their payer's country (the subscriber, or an organization's owner), as of the
   * rollup run. Only recorded when the day that just ended is rolled up, since subscriptions keep no history.
   */
  paying?: Record<string, number>;
}

/** One row per UTC day: platform-wide activity and signup totals derived from analytics_user_days. */
export interface IAnalyticsDaily {
  day: string; // YYYY-MM-DD (UTC)
  signups: IAnalyticsDailySignups;
  dau: number;
  wau: number;
  mau: number;
  api?: IAnalyticsDailyApiUsers;
  requestsByFeature: Record<string, number>;
  requestsBySource: Record<string, number>;
  requestsByModel: Record<string, number>;
  creditsConsumed: number;
  /** Absent on rows rolled up before internal counts were recorded; re-run the backfill with --force to fill it. */
  internal?: IAnalyticsDailyInternal;
  /** Absent on rows rolled up before country counts were recorded; re-run the backfill with --force to fill it. */
  byCountry?: IAnalyticsDailyByCountry;
  computedAt: Date;
}

export type IAnalyticsDailyDocument = IAnalyticsDaily & IMongoDocument;

// Same payload guard as the usage-event model breakdown: bounds the stored map.
export const ANALYTICS_BY_MODEL_LIMIT = 100;

const AnalyticsDailySchema = new Schema<IAnalyticsDailyDocument>(
  {
    day: { type: String, required: true, match: ANALYTICS_DAY_PATTERN },
    signups: {
      type: new Schema(
        {
          legit: { type: Number, required: true, default: 0 },
          suspected: { type: Number, required: true, default: 0 },
          unclassified: { type: Number, required: true, default: 0 },
          bySignal: { type: Schema.Types.Mixed, default: {} },
        },
        { _id: false }
      ),
      required: true,
      default: () => ({ legit: 0, suspected: 0, unclassified: 0, bySignal: {} }),
    },
    dau: { type: Number, required: true, default: 0 },
    wau: { type: Number, required: true, default: 0 },
    mau: { type: Number, required: true, default: 0 },
    api: {
      type: new Schema(
        {
          dau: { type: Number, required: true, default: 0 },
          wau: { type: Number, required: true, default: 0 },
          mau: { type: Number, required: true, default: 0 },
        },
        { _id: false }
      ),
      required: false,
    },
    requestsByFeature: { type: Schema.Types.Mixed, default: {} },
    requestsBySource: { type: Schema.Types.Mixed, default: {} },
    requestsByModel: { type: Schema.Types.Mixed, default: {} },
    creditsConsumed: { type: Number, required: true, default: 0 },
    internal: {
      type: new Schema(
        {
          dau: { type: Number, required: true, default: 0 },
          wau: { type: Number, required: true, default: 0 },
          mau: { type: Number, required: true, default: 0 },
          allWau: { type: Number, required: true, default: 0 },
          allMau: { type: Number, required: true, default: 0 },
          windowComplete: { type: Boolean, required: true, default: false },
          userIds: { type: [String], default: [] },
          requestsBySource: { type: Schema.Types.Mixed, default: {} },
        },
        { _id: false, minimize: false }
      ),
      required: false,
    },
    byCountry: {
      type: new Schema(
        {
          mau: { type: Schema.Types.Mixed, default: {} },
          signups: { type: Schema.Types.Mixed, default: {} },
          paying: { type: Schema.Types.Mixed, required: false },
        },
        { _id: false, minimize: false }
      ),
      required: false,
    },
    computedAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false, collection: 'analytics_daily' }
);

AnalyticsDailySchema.index({ day: 1 }, { unique: true });

export type IAnalyticsDailyModel = Model<IAnalyticsDailyDocument>;

export class AnalyticsDailyRepository extends BaseRepository<IAnalyticsDailyDocument> {
  constructor(model: IAnalyticsDailyModel) {
    super(model);
  }

  async upsertDay(day: string, data: Omit<IAnalyticsDaily, 'day'>): Promise<void> {
    // byCountry is set per key so a re-roll that omits one (paying) keeps the stored value.
    const { byCountry, ...rest } = data;
    const countryFields = Object.fromEntries(
      Object.entries(byCountry ?? {}).map(([key, value]) => [`byCountry.${key}`, value])
    );
    await this.model.updateOne({ day }, { $set: { ...rest, ...countryFields, day } }, { upsert: true });
  }
}

export const AnalyticsDaily =
  (mongoose.models['AnalyticsDaily'] as unknown as IAnalyticsDailyModel) ??
  model<IAnalyticsDailyDocument>('AnalyticsDaily', AnalyticsDailySchema);
export const analyticsDailyRepository = new AnalyticsDailyRepository(AnalyticsDaily);
