import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  FEATURE_OPERATION_CLIENTS,
  FEATURE_OPERATION_FEATURES,
  FEATURE_RELEASE_KINDS,
  FEATURE_RELEASE_NOTE_MAX,
  FEATURE_RELEASE_PLANS,
  type IFeatureRelease,
  type IMongoDocument,
} from '@bike4mind/common';
import { ANALYTICS_DAY_PATTERN } from './AnalyticsUserDayModel';

export type IFeatureReleaseDocument = IFeatureRelease & IMongoDocument;

/** Admin-recorded launch, rollout and eligibility history per feature, read by feature adoption reporting. */
const FeatureReleaseSchema = new Schema<IFeatureReleaseDocument>(
  {
    feature: { type: String, required: true, enum: [...FEATURE_OPERATION_FEATURES] },
    kind: { type: String, required: true, enum: [...FEATURE_RELEASE_KINDS] },
    effectiveDay: { type: String, required: true, match: ANALYTICS_DAY_PATTERN },
    clients: {
      type: [{ type: String, enum: [...FEATURE_OPERATION_CLIENTS] }],
      default: [],
    },
    plans: { type: String, required: true, enum: [...FEATURE_RELEASE_PLANS] },
    note: { type: String, required: true, maxlength: FEATURE_RELEASE_NOTE_MAX },
    createdBy: { type: String, required: true },
  },
  { timestamps: true, collection: 'feature_releases' }
);

FeatureReleaseSchema.index({ feature: 1, effectiveDay: 1, createdAt: 1 });

export type IFeatureReleaseModel = Model<IFeatureReleaseDocument>;

export const FeatureRelease: IFeatureReleaseModel =
  (mongoose.models.FeatureRelease as IFeatureReleaseModel) ||
  model<IFeatureReleaseDocument, IFeatureReleaseModel>('FeatureRelease', FeatureReleaseSchema);
