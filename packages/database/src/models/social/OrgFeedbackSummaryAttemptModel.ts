import '../../registerMongoosePlugins';
import { createHash, randomUUID } from 'node:crypto';
import mongoose, { Schema, type Model } from 'mongoose';
import { CreditHolderType, type IAttributedUsageEventInput, type OrgFeedbackSummaryArtifact } from '@bike4mind/common';
import { User } from '../auth/UserModel';
import { Organization } from '../infra/admin/OrganizationModel';
import { UsageEvent } from '../billing/UsageEventModel';
import { OperationDeadlineError, withinDeadline } from '../../utils/operationDeadline';
import { OrgFeedbackSummaryJob } from './OrgFeedbackSummaryJobModel';

export type OrgFeedbackSummaryUsageFact = Omit<
  IAttributedUsageEventInput,
  'requestId' | 'userId' | 'ownerId' | 'ownerType'
>;

export type OrgFeedbackSummaryOutcome = {
  usage?: OrgFeedbackSummaryUsageFact;
  artifact?: OrgFeedbackSummaryArtifact;
  failure?: { name: string; message: string };
  failed?: boolean;
};

export interface OrgFeedbackSummaryAttemptRecord {
  _id: string;
  summaryJobId?: string;
  requestedBy?: string;
  organizationId?: string;
  requestId?: string;
  usageEventId?: string;
  state: 'registered' | 'dispatched' | 'outcome_known' | 'erased' | 'completed';
  dispatchToken?: string;
  dispatchedAt?: Date;
  provider?: string;
  model?: string;
  outcome?: OrgFeedbackSummaryOutcome;
  accounting: 'pending' | 'recorded' | 'unresolved';
  artifactStored: boolean;
  revision: number;
  createdAt: Date;
}

const attemptSchema = new Schema<OrgFeedbackSummaryAttemptRecord>(
  {
    _id: { type: String, required: true },
    summaryJobId: String,
    requestedBy: String,
    organizationId: String,
    requestId: String,
    usageEventId: String,
    state: { type: String, enum: ['registered', 'dispatched', 'outcome_known', 'erased', 'completed'], required: true },
    dispatchToken: String,
    dispatchedAt: Date,
    provider: String,
    model: String,
    outcome: Schema.Types.Mixed,
    accounting: { type: String, enum: ['pending', 'recorded', 'unresolved'], required: true },
    artifactStored: { type: Boolean, required: true },
    revision: { type: Number, required: true },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false }
);
attemptSchema.index({ requestedBy: 1 });
attemptSchema.index({ accounting: 1, state: 1 });

export const OrgFeedbackSummaryAttempt: Model<OrgFeedbackSummaryAttemptRecord> =
  (mongoose.models.OrgFeedbackSummaryAttempt as Model<OrgFeedbackSummaryAttemptRecord> | undefined) ??
  mongoose.model<OrgFeedbackSummaryAttemptRecord>('OrgFeedbackSummaryAttempt', attemptSchema);

type SubjectFence = { _id: string; erased: boolean; revision: number };
const fenceSchema = new Schema<SubjectFence>(
  { _id: { type: String, required: true }, erased: { type: Boolean, required: true }, revision: Number },
  { versionKey: false }
);
export const OrgFeedbackSummarySubjectFence: Model<SubjectFence> =
  (mongoose.models.OrgFeedbackSummarySubjectFence as Model<SubjectFence> | undefined) ??
  mongoose.model<SubjectFence>('OrgFeedbackSummarySubjectFence', fenceSchema);

type SummaryResult = { _id: string; outcome: OrgFeedbackSummaryOutcome; expiresAt: Date };
const resultSchema = new Schema<SummaryResult>(
  { _id: { type: String, required: true }, outcome: Schema.Types.Mixed, expiresAt: { type: Date, required: true } },
  { versionKey: false }
);
resultSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const OrgFeedbackSummaryResult: Model<SummaryResult> =
  (mongoose.models.OrgFeedbackSummaryResult as Model<SummaryResult> | undefined) ??
  mongoose.model<SummaryResult>('OrgFeedbackSummaryResult', resultSchema);

const idFor = (kind: string, id: string) =>
  createHash('sha256').update(`org-feedback-summary:${kind}:${id}`).digest('hex');
// Server-side limit on each operation and commit, and how long a caller waits for one operation or transaction.
const maxTimeMS = 20_000;
const bounded = <T>(operation: () => Promise<T>) => withinDeadline(maxTimeMS, operation);
// The consuming Lambda's timeout (infra/queues.ts, questExportQueue subscriber); no worker can own an older dispatch.
export const ORG_FEEDBACK_SUMMARY_STALE_DISPATCH_MS = 10 * 60 * 1000;

function database() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db)
    throw new Error('Organization feedback recovery requires an established database connection');
  return mongoose.connection.db;
}

export class OrgFeedbackSummaryRecoveryError extends Error {
  constructor(message = 'Organization feedback summary requires recording recovery') {
    super(message);
    this.name = 'OrgFeedbackSummaryRecoveryError';
  }
}

export class OrgFeedbackSummaryAttemptStore {
  private attempts() {
    return database().collection<OrgFeedbackSummaryAttemptRecord>(OrgFeedbackSummaryAttempt.collection.name);
  }

  private fences() {
    return database().collection<SubjectFence>(OrgFeedbackSummarySubjectFence.collection.name);
  }

  private results() {
    return database().collection<SummaryResult>(OrgFeedbackSummaryResult.collection.name);
  }

  async get(summaryJobId: string): Promise<OrgFeedbackSummaryAttemptRecord | null> {
    const attempt = await bounded(() =>
      this.attempts().findOne({ _id: idFor('attempt', summaryJobId) }, { maxTimeMS })
    );
    if (attempt?.state !== 'outcome_known') return attempt;
    const result = await bounded(() =>
      this.results().findOne({ _id: attempt._id, expiresAt: { $gt: new Date() } }, { maxTimeMS })
    );
    return {
      ...attempt,
      outcome: {
        ...attempt.outcome,
        ...(result?.outcome ?? {}),
        ...(!result && attempt.outcome?.failed
          ? { failure: { name: 'Error', message: 'Summary provider failed; retained result has expired' } }
          : {}),
      },
    };
  }

  /**
   * An OperationDeadlineError means "outcome unknown", not "did not happen": a commit already in flight
   * when the deadline passes can still land. Callers re-read state or retry the revision-guarded write.
   */
  private transaction<T>(work: (session: mongoose.mongo.ClientSession) => Promise<T>): Promise<T> {
    return withinDeadline(maxTimeMS, async expired => {
      const session = await mongoose.connection.startSession();
      try {
        return await session.withTransaction(
          async () => {
            // Once the caller has stopped waiting, neither retry nor commit.
            if (expired()) throw new OperationDeadlineError(maxTimeMS);
            const result = await work(session);
            if (expired()) throw new OperationDeadlineError(maxTimeMS);
            return result;
          },
          { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, maxCommitTimeMS: maxTimeMS }
        );
      } finally {
        await session.endSession();
      }
    });
  }

  private async guardOwner(
    owner: { requestedBy?: string; organizationId?: string },
    session: mongoose.mongo.ClientSession
  ) {
    if (!mongoose.isObjectIdOrHexString(owner.requestedBy) || !mongoose.isObjectIdOrHexString(owner.organizationId))
      throw new OrgFeedbackSummaryRecoveryError('Organization feedback summary owner is unavailable');
    const userId = owner.requestedBy!;
    const fence = await this.fences().updateOne(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { _id: idFor('subject', userId), erased: false },
      { $inc: { revision: 1 } },
      { session, maxTimeMS }
    );
    if (fence.matchedCount !== 1) throw new OrgFeedbackSummaryRecoveryError('Organization feedback subject is erased');
    // These writes serialize against account purge markers and organization deletion.
    const user = await database()
      .collection(User.collection.name)
      .updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        {
          _id: new mongoose.Types.ObjectId(userId),
          deletedAt: null,
          'deletion.purgeStartedAt': null,
          'accountFilePurge.startedAt': null,
        },
        { $inc: { __v: 1 } },
        { session, maxTimeMS }
      );
    const organization = await database()
      .collection(Organization.collection.name)
      .updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: new mongoose.Types.ObjectId(owner.organizationId), deletedAt: null },
        { $inc: { __v: 1 } },
        { session, maxTimeMS }
      );
    if (user.matchedCount !== 1 || organization.matchedCount !== 1)
      throw new OrgFeedbackSummaryRecoveryError('Organization feedback summary owner is unavailable');
  }

  async register(input: { summaryJobId: string; requestedBy: string; organizationId: string }) {
    // DocumentDB cannot create a collection inside the first attempt's transaction.
    for (const model of [OrgFeedbackSummaryAttempt, OrgFeedbackSummarySubjectFence, OrgFeedbackSummaryResult]) {
      try {
        await bounded(() => database().createCollection(model.collection.name, { maxTimeMS }));
      } catch (error) {
        if ((error as { code?: number }).code !== 48) throw error;
      }
    }
    const existing = await this.get(input.summaryJobId);
    if (existing) {
      if (
        existing.state === 'erased' ||
        existing.requestedBy !== input.requestedBy ||
        existing.organizationId !== input.organizationId
      )
        throw new OrgFeedbackSummaryRecoveryError('Summary attempt owner is unavailable');
      return existing;
    }
    const record: OrgFeedbackSummaryAttemptRecord = {
      _id: idFor('attempt', input.summaryJobId),
      ...input,
      requestId: randomUUID(),
      usageEventId: new mongoose.Types.ObjectId().toHexString(),
      state: 'registered',
      accounting: 'pending',
      artifactStored: false,
      revision: 0,
      createdAt: new Date(),
    };
    try {
      await this.transaction(async session => {
        await this.fences().updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: idFor('subject', input.requestedBy) },
          { $setOnInsert: { erased: false, revision: 0 } },
          { upsert: true, session, maxTimeMS }
        );
        await this.guardOwner(input, session);
        const job = await database()
          .collection(OrgFeedbackSummaryJob.collection.name)
          .updateOne(
            // update-validators-off: Native driver operations do not support Mongoose validators.
            {
              summaryJobId: input.summaryJobId,
              requestedBy: input.requestedBy,
              organizationId: input.organizationId,
              status: 'pending',
            },
            { $inc: { __v: 1 } },
            { session, maxTimeMS }
          );
        if (job.matchedCount !== 1) throw new OrgFeedbackSummaryRecoveryError('Summary job is no longer pending');
        await this.attempts().insertOne(record, { session, maxTimeMS });
      });
      return record;
    } catch (error) {
      const recovered = await this.get(input.summaryJobId);
      if (recovered) return recovered;
      throw error;
    }
  }

  async claimDispatch(
    attempt: OrgFeedbackSummaryAttemptRecord,
    model: { backend: string; id: string }
  ): Promise<string | null> {
    const dispatchToken = randomUUID();
    try {
      return await this.transaction(async session => {
        await this.guardOwner(attempt, session);
        const result = await this.attempts().updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: attempt._id, state: 'registered', requestedBy: attempt.requestedBy },
          {
            $set: {
              state: 'dispatched',
              dispatchToken,
              dispatchedAt: new Date(),
              provider: model.backend,
              model: model.id,
            },
            $inc: { revision: 1 },
          },
          { session, maxTimeMS }
        );
        if (result.modifiedCount !== 1) return null;
        const job = await database()
          .collection(OrgFeedbackSummaryJob.collection.name)
          .updateOne(
            // update-validators-off: Native driver operations do not support Mongoose validators.
            {
              summaryJobId: attempt.summaryJobId,
              requestedBy: attempt.requestedBy,
              organizationId: attempt.organizationId,
              status: { $ne: 'completed' },
            },
            { $set: { status: 'processing' }, $inc: { __v: 1 } },
            { session, maxTimeMS }
          );
        if (job.matchedCount !== 1) throw new OrgFeedbackSummaryRecoveryError('Summary job is unavailable');
        return dispatchToken;
      });
    } catch (error) {
      const saved = await this.get(attempt.summaryJobId!);
      if (saved?.state === 'dispatched' && saved.dispatchToken === dispatchToken) return dispatchToken;
      throw error;
    }
  }

  async stageOutcome(attempt: OrgFeedbackSummaryAttemptRecord, token: string, outcome: OrgFeedbackSummaryOutcome) {
    await this.transaction(async session => {
      await this.guardOwner(attempt, session);
      const result = await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'dispatched', dispatchToken: token, requestedBy: attempt.requestedBy },
        {
          $set: {
            state: 'outcome_known',
            outcome: { usage: outcome.usage, failed: Boolean(outcome.failure) },
            accounting: outcome.usage ? 'pending' : 'unresolved',
          },
          $inc: { revision: 1 },
        },
        { session, maxTimeMS }
      );
      if (result.modifiedCount !== 1) throw new OrgFeedbackSummaryRecoveryError();
      await this.results().insertOne(
        {
          _id: attempt._id,
          outcome: { artifact: outcome.artifact, failure: outcome.failure },
          expiresAt: new Date(attempt.createdAt.getTime() + 14 * 24 * 60 * 60 * 1000),
        },
        { session, maxTimeMS }
      );
    });
  }

  async flushUsage(summaryJobId: string): Promise<OrgFeedbackSummaryAttemptRecord> {
    await this.transaction(async session => {
      const attempt = await this.attempts().findOne({ _id: idFor('attempt', summaryJobId) }, { session, maxTimeMS });
      if (!attempt || attempt.state === 'erased') throw new OrgFeedbackSummaryRecoveryError();
      if (attempt.state === 'completed') return;
      if (attempt.state !== 'outcome_known')
        throw new OrgFeedbackSummaryRecoveryError('Provider outcome is unresolved; inference will not be repeated');
      if (attempt.accounting !== 'pending') return;
      await this.guardOwner(attempt, session);
      const fact = attempt.outcome?.usage;
      if (!fact || fact.creditsCharged !== 0)
        throw new OrgFeedbackSummaryRecoveryError('Invalid summary usage receipt');
      const document = new UsageEvent({
        ...fact,
        _id: new mongoose.Types.ObjectId(attempt.usageEventId),
        requestId: attempt.requestId,
        userId: attempt.requestedBy,
        ownerId: attempt.organizationId,
        ownerType: CreditHolderType.Organization,
        createdAt: attempt.dispatchedAt,
        updatedAt: attempt.dispatchedAt,
      });
      const validationError = document.validateSync();
      if (validationError) throw validationError;
      const events = database().collection(UsageEvent.collection.name);
      const existing = await events.findOne({ _id: document._id }, { session, maxTimeMS });
      if (!existing) await events.insertOne(document.toObject({ virtuals: false }), { session, maxTimeMS });
      else if (existing.requestId !== attempt.requestId || existing.costUsd !== fact.costUsd)
        throw new OrgFeedbackSummaryRecoveryError('Summary usage identity conflict');
      const result = await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'outcome_known', revision: attempt.revision },
        { $set: { accounting: 'recorded' }, $inc: { revision: 1 } },
        { session, maxTimeMS }
      );
      if (result.modifiedCount !== 1) throw new OrgFeedbackSummaryRecoveryError();
    });
    const attempt = await this.get(summaryJobId);
    if (!attempt || attempt.state === 'erased') throw new OrgFeedbackSummaryRecoveryError();
    return attempt;
  }

  async markArtifactStored(summaryJobId: string): Promise<void> {
    await this.transaction(async session => {
      const attempt = await this.attempts().findOne({ _id: idFor('attempt', summaryJobId) }, { session, maxTimeMS });
      if (!attempt || attempt.state !== 'outcome_known') throw new OrgFeedbackSummaryRecoveryError();
      await this.guardOwner(attempt, session);
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'outcome_known', revision: attempt.revision },
        { $set: { artifactStored: true }, $inc: { revision: 1 } },
        { session, maxTimeMS }
      );
    });
  }

  async retire(summaryJobId: string): Promise<void> {
    await this.transaction(async session => {
      const attempt = await this.attempts().findOne({ _id: idFor('attempt', summaryJobId) }, { session, maxTimeMS });
      if (!attempt || attempt.state === 'completed' || attempt.state === 'erased') return;
      if (attempt.state !== 'outcome_known' || attempt.accounting === 'pending')
        throw new OrgFeedbackSummaryRecoveryError();
      await this.guardOwner(attempt, session);
      await this.results().deleteOne({ _id: attempt._id }, { session, maxTimeMS });
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'outcome_known', revision: attempt.revision },
        {
          $set: { state: 'completed' },
          $unset: {
            requestedBy: '',
            organizationId: '',
            summaryJobId: '',
            requestId: '',
            outcome: '',
            dispatchToken: '',
            usageEventId: '',
          },
          $inc: { revision: 1 },
        },
        { session, maxTimeMS }
      );
    });
  }

  async markFailed(
    owner: { summaryJobId: string; requestedBy: string; organizationId: string },
    errorMessage: string,
    dispatchToken?: string,
    observedOutcome = false
  ): Promise<boolean> {
    return this.transaction(async session => {
      const attempt = await this.attempts().findOne(
        { _id: idFor('attempt', owner.summaryJobId) },
        { session, maxTimeMS }
      );
      if (attempt?.state === 'completed' || attempt?.state === 'erased') return false;
      // An abandoned dispatch keeps its attempt unresolved (no repeated inference) but must not pin the job window.
      const abandonedDispatch =
        attempt?.state === 'dispatched' &&
        attempt.dispatchedAt !== undefined &&
        Date.now() - attempt.dispatchedAt.getTime() > ORG_FEEDBACK_SUMMARY_STALE_DISPATCH_MS;
      if (
        attempt &&
        (attempt.state === 'dispatched' || attempt.state === 'outcome_known') &&
        attempt.dispatchToken !== dispatchToken &&
        !(attempt.state === 'outcome_known' && observedOutcome) &&
        !abandonedDispatch
      )
        return false;
      if (attempt) {
        if (attempt.requestedBy !== owner.requestedBy || attempt.organizationId !== owner.organizationId) return false;
        const unsent = attempt.state === 'registered';
        await this.attempts().updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: attempt._id, revision: attempt.revision },
          {
            ...(unsent
              ? {
                  $set: { state: 'completed', accounting: 'unresolved' },
                  $unset: { requestedBy: '', organizationId: '', summaryJobId: '', requestId: '', usageEventId: '' },
                }
              : {}),
            $inc: { revision: 1 },
          },
          { session, maxTimeMS }
        );
      }
      const job = await database()
        .collection(OrgFeedbackSummaryJob.collection.name)
        .updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          {
            summaryJobId: owner.summaryJobId,
            requestedBy: owner.requestedBy,
            organizationId: owner.organizationId,
            status: { $ne: 'completed' },
          },
          { $set: { status: 'failed', errorMessage, activeKey: owner.summaryJobId }, $inc: { __v: 1 } },
          { session, maxTimeMS }
        );
      return job.matchedCount === 1;
    });
  }

  async eraseSubject(userId: string): Promise<void> {
    await bounded(() =>
      this.fences().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: idFor('subject', userId) },
        { $set: { erased: true }, $inc: { revision: 1 } },
        { upsert: true, maxTimeMS }
      )
    );
    const attempts = await bounded(() =>
      this.attempts()
        .find({ requestedBy: userId }, { projection: { _id: 1 }, maxTimeMS })
        .toArray()
    );
    if (attempts.length)
      // Results are keyed by the attempt id as a string; normalise in case a row was written with an ObjectId.
      await bounded(() =>
        this.results().deleteMany({ _id: { $in: attempts.map(attempt => String(attempt._id)) } }, { maxTimeMS })
      );
    await bounded(() =>
      this.attempts().updateMany(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { requestedBy: userId },
        {
          $set: { state: 'erased', accounting: 'unresolved' },
          $unset: {
            requestedBy: '',
            organizationId: '',
            summaryJobId: '',
            requestId: '',
            outcome: '',
            dispatchToken: '',
            usageEventId: '',
          },
          $inc: { revision: 1 },
        },
        { maxTimeMS }
      )
    );
  }
}

export const orgFeedbackSummaryAttemptStore = new OrgFeedbackSummaryAttemptStore();

export async function purgeOrgFeedbackSummaryAttempts(userId: string): Promise<void> {
  await orgFeedbackSummaryAttemptStore.eraseSubject(userId);
}
