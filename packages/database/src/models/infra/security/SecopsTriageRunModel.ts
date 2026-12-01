import mongoose, { Document, Model, model, Schema, Types } from 'mongoose';

export type SecopsTriageRunStatus = 'completed' | 'failed' | 'skipped';

export interface SecopsTriageRunCounts {
  created: number;
  updated: number;
  reopened: number;
  closed: number;
  suppressed: number;
  belowThreshold: number;
  overCap: number;
}

export interface SecopsTriageRunItem {
  id: string;
  stage: string;
  scanSource: string;
  status: SecopsTriageRunStatus;
  /** Why a run was skipped: 'disabled', 'invalid_config', 'no_github_connection' or a repository check reason. */
  reason?: string;
  dryRun: boolean;
  findingCount: number;
  counts?: SecopsTriageRunCounts;
  error?: string;
  startedAt: Date;
  durationMs?: number;
}

export type RecordSecopsTriageRunInput = Omit<SecopsTriageRunItem, 'id'>;

/** One document per SecOps triage worker invocation, read by the admin status endpoint. */
export interface ISecopsTriageRunDocument extends Document {
  stage: string;
  scanSource: string;
  status: SecopsTriageRunStatus;
  reason?: string;
  dryRun: boolean;
  findingCount: number;
  counts?: SecopsTriageRunCounts;
  error?: string;
  startedAt: Date;
  durationMs?: number;
  createdAt: Date;
  updatedAt: Date;
}

const RETENTION_SECONDS = 90 * 24 * 60 * 60;
const ERROR_MAX_LENGTH = 500;

const CountsSchema = new Schema<SecopsTriageRunCounts>(
  {
    created: { type: Number, required: true },
    updated: { type: Number, required: true },
    reopened: { type: Number, required: true },
    closed: { type: Number, required: true },
    suppressed: { type: Number, required: true },
    belowThreshold: { type: Number, required: true },
    overCap: { type: Number, required: true },
  },
  { _id: false }
);

export const SecopsTriageRunSchema: Schema<ISecopsTriageRunDocument> = new Schema<ISecopsTriageRunDocument>(
  {
    stage: { type: String, required: true },
    scanSource: { type: String, required: true },
    status: { type: String, enum: ['completed', 'failed', 'skipped'], required: true },
    reason: { type: String, required: false },
    dryRun: { type: Boolean, required: true },
    findingCount: { type: Number, required: true },
    counts: { type: CountsSchema, required: false },
    error: { type: String, required: false },
    startedAt: { type: Date, required: true },
    durationMs: { type: Number, required: false },
  },
  { timestamps: true, versionKey: false }
);

SecopsTriageRunSchema.index({ stage: 1, startedAt: -1 });
SecopsTriageRunSchema.index({ startedAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export const SecopsTriageRunModel: Model<ISecopsTriageRunDocument> =
  (mongoose.models.SecopsTriageRun as unknown as Model<ISecopsTriageRunDocument>) ??
  model<ISecopsTriageRunDocument>('SecopsTriageRun', SecopsTriageRunSchema);

type LeanRun = Omit<ISecopsTriageRunDocument, keyof Document> & { _id: Types.ObjectId };

const toItem = (doc: LeanRun): SecopsTriageRunItem => ({
  id: doc._id.toString(),
  stage: doc.stage,
  scanSource: doc.scanSource,
  status: doc.status,
  ...(doc.reason ? { reason: doc.reason } : {}),
  dryRun: doc.dryRun,
  findingCount: doc.findingCount,
  ...(doc.counts
    ? {
        counts: {
          created: doc.counts.created,
          updated: doc.counts.updated,
          reopened: doc.counts.reopened,
          closed: doc.counts.closed,
          suppressed: doc.counts.suppressed,
          belowThreshold: doc.counts.belowThreshold,
          overCap: doc.counts.overCap,
        },
      }
    : {}),
  ...(doc.error ? { error: doc.error } : {}),
  startedAt: doc.startedAt,
  ...(typeof doc.durationMs === 'number' ? { durationMs: doc.durationMs } : {}),
});

interface ISecopsTriageExecutionDocument {
  _id: string;
  completed: boolean;
  ownerToken?: string;
  retryable?: boolean;
  leaseExpiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export const SecopsTriageExecutionModel =
  (mongoose.models.SecopsTriageExecution as Model<ISecopsTriageExecutionDocument> | undefined) ??
  model<ISecopsTriageExecutionDocument>(
    'SecopsTriageExecution',
    new Schema<ISecopsTriageExecutionDocument>(
      {
        _id: { type: String, required: true },
        completed: { type: Boolean, required: true, default: false },
        ownerToken: { type: String },
        retryable: { type: Boolean, default: false },
        leaseExpiresAt: { type: Date },
      },
      { timestamps: true, versionKey: false }
    )
  );

function checkedExecutionId(executionId: string): string {
  if (!/^secops-execution-[a-f0-9]{64}$/.test(executionId)) throw new Error('Invalid SecOps execution identity');
  return executionId;
}

export class SecopsTriageRunRepository {
  async executionStatus(executionId: string): Promise<'running' | 'retryable' | 'expired' | 'completed' | null> {
    const execution = await SecopsTriageExecutionModel.findById(checkedExecutionId(executionId)).lean();
    if (!execution) return null;
    if (execution.completed) return 'completed';
    if (execution.retryable) return 'retryable';
    if (execution.ownerToken && execution.leaseExpiresAt && execution.leaseExpiresAt.getTime() <= Date.now())
      return 'expired';
    return 'running';
  }

  async claimExecution(
    executionId: string,
    ownerToken: string,
    retry = false,
    leaseExpiresAt?: Date
  ): Promise<boolean> {
    if (!ownerToken) throw new Error('Invalid SecOps execution owner');
    if (
      (retry && !leaseExpiresAt) ||
      (leaseExpiresAt && (!Number.isFinite(leaseExpiresAt.getTime()) || leaseExpiresAt.getTime() <= Date.now()))
    ) {
      throw new Error('Invalid SecOps execution lease');
    }
    const id = checkedExecutionId(executionId);
    if (retry) {
      const reclaimed = await SecopsTriageExecutionModel.updateOne(
        {
          _id: id,
          completed: false,
          ownerToken: { $type: 'string' },
          $or: [{ retryable: true }, { leaseExpiresAt: { $lte: new Date() } }],
        },
        { $set: { ownerToken, retryable: false, ...(leaseExpiresAt ? { leaseExpiresAt } : {}) } },
        { runValidators: true }
      );
      return reclaimed.matchedCount === 1;
    }
    try {
      await SecopsTriageExecutionModel.create({
        _id: id,
        completed: false,
        ownerToken,
        retryable: false,
        ...(leaseExpiresAt ? { leaseExpiresAt } : {}),
      });
      return true;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) return false;
      throw error;
    }
  }

  async releaseExecution(executionId: string, ownerToken: string): Promise<void> {
    if (!ownerToken) throw new Error('Invalid SecOps execution owner');
    const result = await SecopsTriageExecutionModel.updateOne(
      {
        _id: checkedExecutionId(executionId),
        completed: false,
        retryable: false,
        ownerToken,
        $or: [{ leaseExpiresAt: { $exists: false } }, { leaseExpiresAt: { $gt: new Date() } }],
      },
      { $set: { retryable: true } },
      { runValidators: true }
    );
    if (result.matchedCount !== 1) throw new Error('SecOps execution release was not persisted');
  }

  async completeExecution(executionId: string, ownerToken: string): Promise<void> {
    if (!ownerToken) throw new Error('Invalid SecOps execution owner');
    const result = await SecopsTriageExecutionModel.updateOne(
      {
        _id: checkedExecutionId(executionId),
        retryable: false,
        ownerToken,
        $or: [{ completed: true }, { leaseExpiresAt: { $exists: false } }, { leaseExpiresAt: { $gt: new Date() } }],
      },
      { $set: { completed: true } },
      { runValidators: true }
    );
    if (result.matchedCount !== 1) throw new Error('SecOps execution completion was not persisted');
  }

  async record(input: RecordSecopsTriageRunInput): Promise<SecopsTriageRunItem> {
    const doc = await SecopsTriageRunModel.create({
      ...input,
      ...(input.error !== undefined ? { error: input.error.slice(0, ERROR_MAX_LENGTH) } : {}),
    });
    return toItem(doc.toObject() as unknown as LeanRun);
  }

  /** The stage's most recent runs, newest first. */
  async findRecentByStage(stage: string, limit = 10): Promise<SecopsTriageRunItem[]> {
    const docs = await SecopsTriageRunModel.find({ stage })
      .sort({ startedAt: -1, _id: -1 })
      .limit(limit)
      .lean<LeanRun[]>();
    return docs.map(toItem);
  }

  /** The stage's newest run of each scan source, newest first. */
  async findLatestPerSourceByStage(stage: string): Promise<SecopsTriageRunItem[]> {
    const docs = await SecopsTriageRunModel.aggregate<LeanRun>([
      { $match: { stage } },
      // startedAt alone, so the { stage, startedAt } index serves this sort without an in-memory one.
      { $sort: { startedAt: -1 } },
      { $group: { _id: '$scanSource', run: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$run' } },
      { $sort: { startedAt: -1, _id: -1 } },
    ]);
    return docs.map(toItem);
  }
}

export const secopsTriageRunRepository = new SecopsTriageRunRepository();
