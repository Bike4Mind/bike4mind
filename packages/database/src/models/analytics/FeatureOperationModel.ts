import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  COMPLETION_SOURCES,
  FEATURE_OPERATION_FEATURES,
  FEATURE_OPERATION_OUTCOMES,
  FEATURE_OUTCOME_SOURCES,
  type FeatureOperationFeature,
  type FeatureOperationOutcome,
  type IFeatureOperation,
  type IMongoDocument,
} from '@bike4mind/common';

export type IFeatureOperationDocument = IFeatureOperation &
  IMongoDocument & {
    /** The request was dispatched by an MCP tool call, which counts itself as the API request. */
    countedByCaller?: boolean;
  };

/** One row per user operation (feature + quest id): its attempts and final outcome, for adoption reporting. */
const FeatureOperationSchema = new Schema<IFeatureOperationDocument>(
  {
    feature: { type: String, required: true, enum: [...FEATURE_OPERATION_FEATURES] },
    operationId: { type: String, required: true },
    userId: { type: String, required: true },
    client: { type: String, required: true, enum: COMPLETION_SOURCES.filter(source => source !== 'system') },
    outcomeSource: { type: String, required: true, enum: [...FEATURE_OUTCOME_SOURCES] },
    registryVersion: { type: Number, required: true },
    attempts: { type: Number, required: true },
    firstAttemptAt: { type: Date, required: true },
    lastAttemptAt: { type: Date, required: true },
    outcome: { type: String, required: false, enum: [...FEATURE_OPERATION_OUTCOMES] },
    outcomeReason: { type: String, required: false },
    outcomeAt: { type: Date, required: false },
    countedByCaller: { type: Boolean, required: false },
  },
  { timestamps: true, collection: 'feature_operations' }
);

FeatureOperationSchema.index({ operationId: 1, feature: 1 }, { unique: true });
FeatureOperationSchema.index({ firstAttemptAt: 1, feature: 1 });
FeatureOperationSchema.index({ userId: 1, feature: 1, firstAttemptAt: -1 });

export type IFeatureOperationModel = Model<IFeatureOperationDocument>;

export const FeatureOperation: IFeatureOperationModel =
  (mongoose.models.FeatureOperation as IFeatureOperationModel) ||
  model<IFeatureOperationDocument, IFeatureOperationModel>('FeatureOperation', FeatureOperationSchema);

/**
 * When attempt recording began for each feature. Written once, on the first recorded attempt, so a reporting window
 * that starts earlier is known to be incomplete rather than assumed covered.
 */
export interface IFeatureOperationCoverage {
  feature: FeatureOperationFeature;
  since: Date;
}

const FeatureOperationCoverageSchema = new Schema<IFeatureOperationCoverage & IMongoDocument>(
  {
    feature: { type: String, required: true, unique: true, enum: [...FEATURE_OPERATION_FEATURES] },
    since: { type: Date, required: true },
  },
  { timestamps: true, collection: 'feature_operation_coverage' }
);

export type IFeatureOperationCoverageModel = Model<IFeatureOperationCoverage & IMongoDocument>;

export const FeatureOperationCoverage: IFeatureOperationCoverageModel =
  (mongoose.models.FeatureOperationCoverage as IFeatureOperationCoverageModel) ||
  model<IFeatureOperationCoverage & IMongoDocument, IFeatureOperationCoverageModel>(
    'FeatureOperationCoverage',
    FeatureOperationCoverageSchema
  );

export type FeatureAttemptInput = Pick<
  IFeatureOperationDocument,
  'feature' | 'operationId' | 'userId' | 'client' | 'outcomeSource' | 'registryVersion' | 'countedByCaller'
> & { at: Date };

/** A retry of the same operation adds an attempt and clears the previous outcome until the retry settles. */
export async function recordFeatureAttempt(input: FeatureAttemptInput): Promise<void> {
  const { at, feature, operationId, ...fields } = input;
  await FeatureOperation.updateOne(
    { feature, operationId },
    {
      $setOnInsert: { ...fields, firstAttemptAt: at },
      $set: { lastAttemptAt: at },
      $inc: { attempts: 1 },
      $unset: { outcome: '', outcomeReason: '', outcomeAt: '' },
    },
    { upsert: true, runValidators: true }
  );
}

export async function markFeatureCoverage(feature: FeatureOperationFeature, since: Date): Promise<void> {
  await FeatureOperationCoverage.updateOne(
    { feature },
    { $setOnInsert: { since } },
    { upsert: true, runValidators: true }
  );
}

// Strongest first: a batch that produced anything succeeded, and a failure outranks a stop.
const OUTCOME_RANK: Record<FeatureOperationOutcome, number> = { succeeded: 3, failed: 2, stopped: 1 };

/**
 * Settle an operation that was recorded as an attempt; an operation id with no attempt row is ignored, so outcomes
 * from before recording began are never counted. A weaker outcome never replaces a stronger one (jobs of one batch
 * settle one by one); a retry clears the outcome first.
 */
export async function recordFeatureOutcome(input: {
  /** Omitted where only the quest id is known; a quest backs at most one recorded operation. */
  feature?: FeatureOperationFeature;
  operationId: string;
  outcomeSource: IFeatureOperation['outcomeSource'];
  outcome: FeatureOperationOutcome;
  reason?: string;
  at: Date;
}): Promise<boolean> {
  const stronger = FEATURE_OPERATION_OUTCOMES.filter(other => OUTCOME_RANK[other] > OUTCOME_RANK[input.outcome]);
  const result = await FeatureOperation.updateOne(
    {
      ...(input.feature && { feature: input.feature }),
      operationId: input.operationId,
      outcomeSource: input.outcomeSource,
      outcome: { $nin: stronger },
    },
    input.reason
      ? { $set: { outcome: input.outcome, outcomeAt: input.at, outcomeReason: input.reason } }
      : { $set: { outcome: input.outcome, outcomeAt: input.at }, $unset: { outcomeReason: '' } },
    { runValidators: true }
  );
  return result.matchedCount > 0;
}
