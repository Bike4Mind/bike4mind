import '../../registerMongoosePlugins';
import mongoose, { Model, Schema } from 'mongoose';
import {
  CLIENT_SURFACES,
  CreditHolderType,
  GENERATION_JOB_DELIVERY_KINDS,
  GENERATION_JOB_ID_PATTERN,
  GENERATION_JOB_KINDS,
  GENERATION_JOB_SOURCES,
  GENERATION_JOB_STATES,
  TERMINAL_GENERATION_JOB_STATES,
  type GenerationJobCommit,
  type GenerationJobCommitGuard,
  type GenerationJobCreateInput,
  type GenerationJobKind,
  type GenerationJobState,
  type StalledJobLimits,
  type IGenerationJob,
  type IGenerationJobDocument,
  type IGenerationJobRepository,
  type ListByRequesterQuery,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';

const ModelName = 'GenerationJob';

interface IGenerationJobModel extends Model<IGenerationJobDocument> {}

const GenerationJobSchema = new Schema<IGenerationJobDocument>(
  {
    kind: { type: String, enum: [...GENERATION_JOB_KINDS], required: true },
    ownerType: { type: String, enum: [CreditHolderType.User, CreditHolderType.Organization], required: true },
    ownerId: { type: String, required: true },
    requestedBy: { type: String, required: true },
    apiKeyId: { type: String },
    source: { type: String, enum: [...GENERATION_JOB_SOURCES], required: true },
    client: { type: String, enum: [...CLIENT_SURFACES] },
    impersonated: { type: Boolean },
    notCounted: { type: Boolean },
    state: { type: String, enum: [...GENERATION_JOB_STATES], required: true },
    // Kind-specific; validated by the kind's Zod schemas at the service boundary, not by Mongoose.
    payload: { type: Schema.Types.Mixed, required: true },
    progress: { type: Number },
    pollCount: { type: Number, default: 0 },
    attempts: { type: Number, default: 0 },
    cancelRequested: { type: Boolean, default: false },
    submitAttemptedAt: { type: Date, default: null },
    leaseUntil: { type: Date, default: null },
    nextPollAt: { type: Date, default: null },
    deadlineAt: { type: Date, required: true },
    idempotencyKey: { type: String },
    creditHold: { type: Schema.Types.Mixed, default: null },
    // Validated by CompletionRunAttributionSchema at the route; stored as sent for the settlement ledger row.
    run: { type: Schema.Types.Mixed },
    runClaim: new Schema(
      { runId: { type: String, required: true }, credits: { type: Number, required: true } },
      { _id: false }
    ),
    settledCredits: { type: Number },
    error: new Schema(
      {
        code: { type: String, required: true },
        message: { type: String, required: true },
        providerStatus: { type: Number },
        retryAfterSeconds: { type: Number },
        cutOffByStepDeadline: { type: Boolean },
      },
      { _id: false }
    ),
    // Raw provider payloads can be large and are never returned to clients.
    rawProviderError: { type: Schema.Types.Mixed, select: false },
    terminalHandlingClaimedAt: { type: Date, default: null },
    terminalHandledAt: { type: Date, default: null },
    groupCompletionNotifiedAt: { type: Date, default: null },
    questId: { type: String },
    delivery: new Schema(
      {
        kind: { type: String, enum: [...GENERATION_JOB_DELIVERY_KINDS], required: true },
        workspaceId: { type: String, required: true },
        channelId: { type: String, required: true },
        threadTs: { type: String, required: true },
      },
      { _id: false }
    ),
  },
  { timestamps: true, versionKey: false, minimize: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

// Built in production by the ensure-generation-job-indexes migration, not by autoIndex.
GenerationJobSchema.index({ ownerType: 1, ownerId: 1, createdAt: -1 });
GenerationJobSchema.index({ state: 1, nextPollAt: 1 });
GenerationJobSchema.index({ state: 1, terminalHandledAt: 1, updatedAt: 1 });
// Serves the public list endpoint (newest first per requester); kind/state/source are residual filters.
GenerationJobSchema.index({ requestedBy: 1, _id: -1 });
// Serves findByGroup, run once per finished take to see whether its group is done.
GenerationJobSchema.index(
  { requestedBy: 1, 'payload.groupId': 1 },
  { partialFilterExpression: { 'payload.groupId': { $type: 'string' } } }
);
GenerationJobSchema.index(
  { ownerType: 1, ownerId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

export const GenerationJobModel: IGenerationJobModel =
  (mongoose.models[ModelName] as IGenerationJobModel) ||
  mongoose.model<IGenerationJobDocument, IGenerationJobModel>(ModelName, GenerationJobSchema);

const NON_TERMINAL = GENERATION_JOB_STATES.filter(state => !TERMINAL_GENERATION_JOB_STATES.includes(state));
// Storing is excluded: the provider already produced (and billed) the output, so a cancel saves nothing.
const CANCELLABLE: GenerationJobState[] = ['pending', 'running'];
const toJob = (doc: { toJSON(): unknown } | null) => (doc ? (doc.toJSON() as IGenerationJobDocument) : null);
const unleased = (now: Date) => ({ $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] });

const commitGuardFilter = (guard: GenerationJobCommitGuard): mongoose.QueryFilter<IGenerationJobDocument> =>
  guard.kind === 'lease'
    ? { leaseUntil: guard.leaseToken }
    : { state: 'pending', submitAttemptedAt: null, ...unleased(guard.now) };

class GenerationJobRepository extends BaseRepository<IGenerationJobDocument> implements IGenerationJobRepository {
  constructor(private jobModel: mongoose.Model<IGenerationJobDocument>) {
    super(jobModel);
  }

  async createJob({ id, ...input }: GenerationJobCreateInput) {
    if (id !== undefined && !GENERATION_JOB_ID_PATTERN.test(id)) {
      throw new Error(`generation job id must be a lowercase 24-hex ObjectId string, got '${id}'`);
    }
    const doc = await this.jobModel.create(id === undefined ? input : { ...input, _id: id });
    return doc.toJSON() as IGenerationJobDocument;
  }

  async findByIdempotencyKey(ownerType: IGenerationJob['ownerType'], ownerId: string, key: string) {
    return toJob(await this.jobModel.findOne({ ownerType, ownerId, idempotencyKey: key }));
  }

  /**
   * The user's own-credit job holds created since `since` that have neither settled nor been released, for the
   * new-account spend cap (newAccountSpendCapAdapters.ts). A settled hold is excluded because its ledger row
   * already counts it. Served by the { ownerType, ownerId, createdAt } index.
   */
  async findOutstandingHoldsForUser(userId: string, since: Date): Promise<Array<{ at: Date; credits: number }>> {
    const docs = await this.jobModel
      .find({
        ownerType: CreditHolderType.User,
        ownerId: userId,
        createdAt: { $gte: since },
        creditHold: { $ne: null },
        settledCredits: { $exists: false },
        terminalHandledAt: null,
      })
      .select({ creditHold: 1, createdAt: 1 })
      .lean<Array<{ creditHold: { reservedCredits: number }; createdAt: Date }>>();
    return docs.map(doc => ({ at: doc.createdAt, credits: doc.creditHold.reservedCredits }));
  }

  /**
   * Credits reserved by the user's own-credit jobs of `kind` created since `since` that are still running, or
   * succeeded and not settled yet. Served by the { ownerType, ownerId, createdAt } index.
   */
  async sumUnsettledCreditsForUser(userId: string, kind: GenerationJobKind, since: Date): Promise<number> {
    const [result] = await this.jobModel.aggregate<{ total: number }>([
      {
        $match: {
          ownerType: CreditHolderType.User,
          ownerId: userId,
          createdAt: { $gte: since },
          kind,
          state: { $in: [...NON_TERMINAL, 'succeeded'] },
          creditHold: { $ne: null },
          settledCredits: { $exists: false },
          terminalHandledAt: null,
        },
      },
      { $group: { _id: null, total: { $sum: '$creditHold.reservedCredits' } } },
    ]);
    return result?.total ?? 0;
  }

  // Leasable: unleased (or lease expired) and either still in flight or terminal with handling not done.
  // That includes claimed-but-unhandled terminal jobs: leasing them lets the engine alarm on them,
  // but the claim stays held so settle/release are never re-run.
  async acquireLease(id: string, now: Date, leaseUntil: Date) {
    return toJob(
      await this.jobModel.findOneAndUpdate(
        {
          _id: id,
          $and: [unleased(now), { $or: [{ state: { $in: NON_TERMINAL } }, { terminalHandledAt: null }] }],
        },
        { $set: { leaseUntil } },
        { returnDocument: 'after' }
      )
    );
  }

  async markSubmitAttempted(id: string, at: Date, { markRunning }: { markRunning: boolean }) {
    return toJob(
      await this.jobModel.findOneAndUpdate(
        { _id: id, cancelRequested: { $ne: true } },
        { $set: { submitAttemptedAt: at, ...(markRunning && { state: 'running' }) } },
        { returnDocument: 'after' }
      )
    );
  }

  // Every engine step ends here: one write that applies the step's result and releases the lease.
  async commit(id: string, update: GenerationJobCommit, guard: GenerationJobCommitGuard) {
    return toJob(
      await this.jobModel.findOneAndUpdate(
        { _id: id, ...commitGuardFilter(guard) },
        { $set: { ...update, leaseUntil: null } },
        { returnDocument: 'after' }
      )
    );
  }

  async requestCancel(id: string, { beforeSubmitOnly }: { beforeSubmitOnly: boolean }) {
    const cancellable: mongoose.QueryFilter<IGenerationJobDocument> = beforeSubmitOnly
      ? { state: 'pending', submitAttemptedAt: null }
      : { state: { $in: CANCELLABLE } };
    return toJob(
      await this.jobModel.findOneAndUpdate(
        { _id: id, ...cancellable },
        { $set: { cancelRequested: true } },
        { returnDocument: 'after' }
      )
    );
  }

  async claimTerminalHandling(id: string, at: Date) {
    const result = await this.jobModel.updateOne(
      { _id: id, state: { $in: TERMINAL_GENERATION_JOB_STATES }, terminalHandlingClaimedAt: null },
      { $set: { terminalHandlingClaimedAt: at } }
    );
    return result.modifiedCount === 1;
  }

  async markTerminalHandled(id: string, at: Date) {
    await this.jobModel.updateOne({ _id: id }, { $set: { terminalHandledAt: at } });
  }

  async findByGroup(requestedBy: string, groupId: string) {
    const docs = await this.jobModel.find({ requestedBy, kind: 'image', 'payload.groupId': groupId }).sort({ _id: 1 });
    return docs.map(doc => doc.toJSON() as IGenerationJobDocument);
  }

  async claimGroupCompletionNotice(id: string, at: Date) {
    const result = await this.jobModel.updateOne(
      { _id: id, groupCompletionNotifiedAt: null },
      { $set: { groupCompletionNotifiedAt: at } }
    );
    return result.modifiedCount === 1;
  }

  async recordSettlement(id: string, settledCredits: number) {
    await this.jobModel.updateOne({ _id: id }, { $set: { settledCredits } });
  }

  async listByRequester({ requestedBy, kind, state, source, beforeId, compositionId, limit }: ListByRequesterQuery) {
    const docs = await this.jobModel
      .find({
        requestedBy,
        kind,
        ...(state && { state }),
        ...(source && { source }),
        ...(compositionId && { 'payload.request.compositionId': compositionId }),
        ...(beforeId && { _id: { $lt: new mongoose.Types.ObjectId(beforeId) } }),
      })
      .sort({ _id: -1 })
      .limit(limit);
    return docs.map(doc => doc.toJSON() as IGenerationJobDocument);
  }

  /**
   * Oldest first: in-flight jobs by nextPollAt, then terminal jobs by updatedAt, each within its own limit. Two
   * queries because Mongo sorts a null nextPollAt (every terminal job) first. A stuck-claimed terminal job matches every sweep forever, so it must
   * never crowd out real recovery; each sweep's lease bumps its updatedAt, which also rotates it behind older ones.
   * Served by the { state, nextPollAt } and { state, terminalHandledAt, updatedAt } indexes.
   */
  async findStalled(overdueBefore: Date, limits: StalledJobLimits) {
    const inFlight =
      limits.inFlight > 0
        ? await this.jobModel
            .find({ state: { $in: NON_TERMINAL }, nextPollAt: { $lt: overdueBefore } })
            .sort({ nextPollAt: 1 })
            .limit(limits.inFlight)
        : [];
    const terminal =
      limits.terminal > 0
        ? await this.jobModel
            .find({
              state: { $in: TERMINAL_GENERATION_JOB_STATES },
              terminalHandledAt: null,
              $or: [
                { terminalHandlingClaimedAt: null, updatedAt: { $lt: overdueBefore } },
                // Claimed long ago and never finished (worker died mid-handling). Re-enqueued only so the
                // engine's stuck path alarms every sweep; onTerminal is never re-run because settle/release
                // are non-idempotent $inc, so this is at-most-once plus an alarm, never a retry.
                { terminalHandlingClaimedAt: { $lt: overdueBefore } },
              ],
            })
            .sort({ updatedAt: 1 })
            .limit(limits.terminal)
        : [];
    return [...inFlight, ...terminal].map(doc => doc.toJSON() as IGenerationJobDocument);
  }
}

export const generationJobRepository = new GenerationJobRepository(GenerationJobModel);
