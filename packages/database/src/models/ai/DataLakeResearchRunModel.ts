import '../../registerMongoosePlugins';
import mongoose, { Model, Schema } from 'mongoose';
import type {
  ResearchBudgetLedgerRow,
  ResearchKeysetPage,
  LakeEventPageBefore,
  IDataLakeResearchRun,
  IDataLakeResearchRunDocument,
  IDataLakeResearchRunRepository,
  ResearchRunTotals,
  ResearchRunTrigger,
  SettleResearchRunInput,
} from '@bike4mind/common';
import {
  emptyResearchRunTotals,
  RESEARCH_RUN_STALE_AFTER_MS,
  RESEARCH_RUN_STATUSES,
  RESEARCH_RUN_STOP_REASONS,
  RESEARCH_RUN_TRIGGERS,
  RESEARCH_SOURCES,
  RESEARCH_UNLISTED_SOURCES,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { ResearchItemRuleSchema, keysetFilter } from './DataLakeResearchConfigModel';

const ModelName = 'DataLakeResearchRun';

interface IDataLakeResearchRunModel extends Model<IDataLakeResearchRunDocument> {}

/** The levers as executed. Mirrors `ResearchRunLevers`; see DataLakeResearchTypes.ts. */
const ResearchRunLeversSchema = {
  // No default on the snapshot: one taken before feeds has neither, and the executor upgrades it.
  source: { type: String, enum: RESEARCH_SOURCES },
  feedUrl: { type: String },
  query: { type: String, required: true },
  model: { type: String },
  maxResults: { type: Number, required: true },
  maxProposals: { type: Number, required: true },
  recencyDays: { type: Number, default: null },
  trustedDomains: { type: [String], default: [] },
  reviewDomains: { type: [String], default: [] },
  // No default: a snapshot taken before the tiers has none, and the executor upgrades it.
  unlistedSources: { type: String, enum: RESEARCH_UNLISTED_SOURCES },
  // No default on the snapshot: one taken before auto-admit has neither, and the executor upgrades it.
  autoAdmitTrusted: { type: Boolean },
  maxAutoAdmits: { type: Number },
  allowedDomains: { type: [String], default: [] },
  blockedDomains: { type: [String], default: [] },
  minRelevance: { type: Number, required: true },
  costCeilingMicroUsd: { type: Number, required: true },
  proposedTags: { type: [String], default: [] },
  // No default on the snapshot: one taken before item rules has none, and the executor upgrades it.
  itemRules: { type: [ResearchItemRuleSchema], default: undefined },
};

const ResearchRunTotalsSchema = {
  searchHits: { type: Number, default: 0 },
  filteredBySource: { type: Number, default: 0 },
  // No default: a run stored before the split must read undefined, not 0, so its combined count keeps its label.
  unlistedDropped: { type: Number },
  unresolvedRedirect: { type: Number, default: 0 },
  belowRelevance: { type: Number, default: 0 },
  judgeFailed: { type: Number, default: 0 },
  fetchFailed: { type: Number, default: 0 },
  proposed: { type: Number, default: 0 },
  autoAdmitted: { type: Number, default: 0 },
  autoAdmitSkipped: { type: Number, default: 0 },
  duplicatePending: { type: Number, default: 0 },
  alreadyInLake: { type: Number, default: 0 },
  suppressedByTombstone: { type: Number, default: 0 },
  unusableSource: { type: Number, default: 0 },
  notJudged: { type: Number, default: 0 },
  blockedByRule: { type: Number, default: 0 },
  reviewedByRule: { type: Number, default: 0 },
};

/**
 * One execution of a saved research config (#1682). The row is what a proposal's
 * `provenance.runId` points back at, so it outlives the config it ran from and answers "where did
 * this come from and what did it cost" for as long as the lake holds the file.
 */
const DataLakeResearchRunSchema = new Schema<IDataLakeResearchRunDocument>(
  {
    dataLakeId: { type: String, required: true },
    configId: { type: String, required: true },
    levers: { type: ResearchRunLeversSchema, required: true },
    trigger: { type: String, enum: RESEARCH_RUN_TRIGGERS, required: true },
    startedByUserId: { type: String, default: null },
    // No default: absent marks a run queued before the payer was stored.
    payerOrganizationId: { type: String },
    apiKeyId: { type: String, default: null },
    status: { type: String, enum: RESEARCH_RUN_STATUSES, required: true, default: 'queued' },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    stopReason: { type: String, enum: RESEARCH_RUN_STOP_REASONS, default: null },
    spentMicroUsd: { type: Number, default: 0 },
    totals: { type: ResearchRunTotalsSchema, default: () => emptyResearchRunTotals() },
    // Beside the totals, not in them: a waiting item is not an outcome bucket.
    feedBacklog: { type: Number, default: null },
    judgeModel: { type: String, default: null },
    error: { type: String, default: null },
  },
  {
    timestamps: true,
    versionKey: false,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// One lake's run history, newest first - the panel's only list read.
DataLakeResearchRunSchema.index({ dataLakeId: 1, createdAt: -1, _id: -1 });
// The rate-limit count: how many runs this lake started in a window.
DataLakeResearchRunSchema.index({ dataLakeId: 1, status: 1, createdAt: -1 });
// The lake feed's finished-run read, paged on completion time.
DataLakeResearchRunSchema.index({ dataLakeId: 1, completedAt: -1, _id: -1 });

export const DataLakeResearchRunModel: IDataLakeResearchRunModel =
  (mongoose.models[ModelName] as IDataLakeResearchRunModel) ||
  mongoose.model<IDataLakeResearchRunDocument, IDataLakeResearchRunModel>(ModelName, DataLakeResearchRunSchema);

class DataLakeResearchRunRepository
  extends BaseRepository<IDataLakeResearchRunDocument>
  implements IDataLakeResearchRunRepository
{
  constructor(private runModel: mongoose.Model<IDataLakeResearchRunDocument>) {
    super(runModel);
  }

  async createRun(
    input: Omit<IDataLakeResearchRun, 'status' | 'spentMicroUsd' | 'totals'>
  ): Promise<IDataLakeResearchRunDocument> {
    const doc = await this.runModel.create({
      ...input,
      status: 'queued',
      spentMicroUsd: 0,
      totals: emptyResearchRunTotals(),
    });
    return doc.toJSON() as IDataLakeResearchRunDocument;
  }

  async listByLake(dataLakeId: string, options?: ResearchKeysetPage): Promise<IDataLakeResearchRunDocument[]> {
    const query = this.runModel.find({ dataLakeId, ...keysetFilter(options?.after) }).sort({ createdAt: -1, _id: -1 });
    if (options?.limit) query.limit(options.limit);
    const docs = await query;
    return docs.map(d => d.toJSON() as IDataLakeResearchRunDocument);
  }

  async listFinishedBefore(dataLakeId: string, page: LakeEventPageBefore): Promise<IDataLakeResearchRunDocument[]> {
    const docs = await this.runModel
      .find({
        dataLakeId,
        status: { $in: ['completed', 'failed'] },
        completedAt: { $ne: null },
        ...keysetFilter(page.before, 'completedAt'),
      })
      .sort({ completedAt: -1, _id: -1 })
      .limit(page.limit);
    return docs.map(d => d.toJSON() as IDataLakeResearchRunDocument);
  }

  async findByIdInLake(id: string, dataLakeId: string): Promise<IDataLakeResearchRunDocument | null> {
    const doc = await this.runModel.findOne({ _id: id, dataLakeId }).catch(() => null);
    return (doc?.toJSON() as IDataLakeResearchRunDocument) ?? null;
  }

  async claimForExecution(id: string, startedAt: Date): Promise<IDataLakeResearchRunDocument | null> {
    // `status: 'queued'` in the FILTER is the whole at-least-once guard. Never a read then a write:
    // SQS redelivers, and a second pass over the loop would spend a second ceiling.
    //
    // Deliberately NOT a blanket `.catch(() => null)`. Null here means "the row was not queued",
    // and the handler treats that as work already done: it returns successfully and SQS deletes
    // the message. Reporting a connect timeout or a stepdown that way would leave the row `queued`
    // with nothing left to redeliver it, and `countActiveByLake` would then refuse every later run
    // on the lake. A fault has to propagate so the handler rethrows and SQS retries.
    //
    // A malformed id is the one exception, and it is not a fault: it is a definitive answer that
    // no such row exists, deterministic across every redelivery, so throwing it would only buy a
    // DLQ entry. Guarded ahead of the query the way `ModelDiscoveryRunModel.runById` does it,
    // rather than caught after, so the two cases can never be confused for one another.
    if (!mongoose.isValidObjectId(id)) return null;

    const doc = await this.runModel.findOneAndUpdate(
      { _id: id, status: 'queued' },
      { $set: { status: 'running', startedAt } },
      { returnDocument: 'after' }
    );
    return (doc?.toJSON() as IDataLakeResearchRunDocument) ?? null;
  }

  /** The `$set` body shared by every settle variant below - only the status filter differs. */
  private settleFields(input: SettleResearchRunInput) {
    const { status, completedAt, stopReason, spentMicroUsd, totals, feedBacklog, judgeModel, error } = input;
    return {
      status,
      completedAt,
      stopReason: stopReason ?? null,
      spentMicroUsd,
      totals,
      feedBacklog: feedBacklog ?? null,
      judgeModel: judgeModel ?? null,
      error: error ?? null,
    };
  }

  /**
   * Returns whether this call actually settled the row (false when it was already terminal). The
   * EXECUTOR's own settle: `runLakeResearch.ts` always calls this after `claimForExecution` has
   * already flipped the row to `running`, so the guard covers `running` (its normal case) and
   * `queued` (a compatibility arm, not a path that caller takes). A route settling a
   * row it does NOT own the claim on must use `settleQueuedRun` instead - see that method's own
   * comment for why admitting `running` here would be the wrong guard for that caller.
   */
  async settleRun(id: string, input: SettleResearchRunInput): Promise<boolean> {
    const result = await this.runModel.updateOne(
      { _id: id, status: { $in: ['queued', 'running'] } },
      { $set: this.settleFields(input) }
    );
    return result.matchedCount > 0;
  }

  /**
   * Queued-only settle for a caller that does NOT hold the execution claim -
   * `queueResearchRun`'s enqueue-failure path, which wrote the row but never got a message
   * to the executor. Matches ONLY `status: 'queued'`: if the executor has already claimed the run
   * (flipped it to `running`) this is a no-op and returns false, so the caller knows the executor -
   * not this caller - now owns the run's outcome, rather than clobbering an in-flight claimed run
   * with a `failed` settle the executor never asked for.
   */
  async settleQueuedRun(id: string, input: SettleResearchRunInput): Promise<boolean> {
    const result = await this.runModel.updateOne({ _id: id, status: 'queued' }, { $set: this.settleFields(input) });
    return result.matchedCount > 0;
  }

  async recordProgress(
    id: string,
    spentMicroUsd: number,
    totals: ResearchRunTotals,
    judgeModel?: string
  ): Promise<void> {
    await this.runModel.updateOne(
      { _id: id },
      { $set: { spentMicroUsd, totals, ...(judgeModel !== undefined ? { judgeModel } : {}) } }
    );
  }

  async listBudgetLedgerRows(
    dataLakeId: string,
    since: Date,
    excludeRunId?: string
  ): Promise<ResearchBudgetLedgerRow[]> {
    const docs = await this.runModel
      .find({
        dataLakeId,
        createdAt: { $gte: since },
        ...(excludeRunId && mongoose.isValidObjectId(excludeRunId) ? { _id: { $ne: excludeRunId } } : {}),
      })
      .select('status startedAt createdAt spentMicroUsd levers.costCeilingMicroUsd')
      .lean();
    return docs.map(d => ({
      status: d.status,
      startedAt: d.startedAt,
      createdAt: d.createdAt,
      spentMicroUsd: d.spentMicroUsd ?? 0,
      costCeilingMicroUsd: d.levers?.costCeilingMicroUsd ?? 0,
    }));
  }

  async countStartedSince(dataLakeId: string, since: Date, triggers?: readonly ResearchRunTrigger[]): Promise<number> {
    return this.runModel.countDocuments({
      dataLakeId,
      createdAt: { $gte: since },
      ...(triggers ? { trigger: { $in: triggers } } : {}),
    });
  }

  /**
   * Rows that still hold the one-at-a-time guard shut.
   *
   * Bounded by AGE, because nothing reaps a run whose catch never executed - a hard Lambda timeout,
   * an OOM, a container replaced mid-run all leave `running` behind, and a message that dies before
   * its handler leaves `queued`. An unbounded count would turn any of those into a permanent
   * lockout: no cancel endpoint, no reaper cron, no admin surface back. Past the bound SQS has
   * already redelivered and given up, so a row still in either state is abandoned, not in flight.
   *
   * MUST STAY IN SYNC with `isResearchRunInFlight` (`DataLakeResearchTypes.ts`), the in-memory
   * spelling of this query that the run history and the "Run now" button read. If the two drift,
   * the UI locks out a lake this count would let start a run.
   */
  async countActiveByLake(dataLakeId: string): Promise<number> {
    return this.runModel.countDocuments(this.activeFilter(dataLakeId));
  }

  async findActiveRunTrigger(dataLakeId: string): Promise<ResearchRunTrigger | null> {
    const run = await this.runModel.findOne(this.activeFilter(dataLakeId)).select('trigger').lean();
    return run?.trigger ?? null;
  }

  private activeFilter(dataLakeId: string): mongoose.QueryFilter<IDataLakeResearchRunDocument> {
    const activeSince = new Date(Date.now() - RESEARCH_RUN_STALE_AFTER_MS);
    return {
      dataLakeId,
      $or: [
        { status: 'running', startedAt: { $gte: activeSince } },
        { status: 'queued', createdAt: { $gte: activeSince } },
      ],
    };
  }

  async deleteForLake(dataLakeId: string): Promise<number> {
    const res = await this.runModel.deleteMany({ dataLakeId });
    return res.deletedCount ?? 0;
  }
}

export const dataLakeResearchRunRepository = new DataLakeResearchRunRepository(DataLakeResearchRunModel);
