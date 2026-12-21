import '../../../registerMongoosePlugins';
import { createHash, randomUUID } from 'node:crypto';
import mongoose, { Schema, type Model } from 'mongoose';
import { AttributedUsageEvent, CreditHolderType, type IAttributedUsageEventInput } from '@bike4mind/common';
import { User } from '../../auth/UserModel';
import { Organization } from '../admin/OrganizationModel';
import { UsageEvent } from '../../billing/UsageEventModel';
import { IngestedEmailModel } from './IngestedEmailModel';
import { EmailTriageItemModel, type EmailTriageItemInput } from './EmailTriageItemModel';

export type EmailAnalysisStage = 'analysis' | 'triage';
export type EmailAnalysisUsageFact = Omit<IAttributedUsageEventInput, 'requestId' | 'userId' | 'ownerId' | 'ownerType'>;
export type EmailAnalysisStageResult = {
  reply: string;
  info?: { inputTokens?: number; outputTokens?: number };
  failure?: { name: string; message: string };
};
export type EmailAnalysisStageOutcome = { usage?: EmailAnalysisUsageFact; result: EmailAnalysisStageResult };
export interface EmailAnalysisAttemptRecord {
  _id: string;
  emailId?: string;
  userId?: string;
  organizationId?: string;
  stage: EmailAnalysisStage;
  requestId?: string;
  usageEventId?: string;
  state: 'registered' | 'dispatched' | 'outcome_known' | 'completed' | 'erased';
  accounting: 'pending' | 'recorded' | 'unresolved';
  dispatchToken?: string;
  dispatchedAt?: Date;
  provider?: string;
  model?: string;
  usage?: EmailAnalysisUsageFact;
  failed?: boolean;
  projected: boolean;
  revision: number;
  createdAt: Date;
}
const schema = new Schema<EmailAnalysisAttemptRecord>(
  {
    _id: { type: String, required: true },
    emailId: String,
    userId: String,
    organizationId: String,
    stage: { type: String, enum: ['analysis', 'triage'], required: true },
    requestId: String,
    usageEventId: String,
    state: { type: String, enum: ['registered', 'dispatched', 'outcome_known', 'completed', 'erased'], required: true },
    accounting: { type: String, enum: ['pending', 'recorded', 'unresolved'], required: true },
    dispatchToken: String,
    dispatchedAt: Date,
    provider: String,
    model: String,
    usage: Schema.Types.Mixed,
    failed: Boolean,
    projected: { type: Boolean, required: true },
    revision: { type: Number, required: true },
    createdAt: { type: Date, required: true },
  },
  { versionKey: false }
);
schema.index({ userId: 1 });
schema.index({ emailId: 1 });
export const EmailAnalysisAttempt: Model<EmailAnalysisAttemptRecord> =
  (mongoose.models.EmailAnalysisAttempt as Model<EmailAnalysisAttemptRecord> | undefined) ??
  mongoose.model<EmailAnalysisAttemptRecord>('EmailAnalysisAttempt', schema);
type StageResult = { _id: string; result: EmailAnalysisStageResult; expiresAt: Date };
const resultSchema = new Schema<StageResult>(
  { _id: { type: String, required: true }, result: Schema.Types.Mixed, expiresAt: { type: Date, required: true } },
  { versionKey: false }
);
resultSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const EmailAnalysisResult: Model<StageResult> =
  (mongoose.models.EmailAnalysisResult as Model<StageResult> | undefined) ??
  mongoose.model<StageResult>('EmailAnalysisResult', resultSchema);
type SubjectFence = { _id: string; erased: boolean; revision: number };
const fenceSchema = new Schema<SubjectFence>(
  { _id: { type: String, required: true }, erased: { type: Boolean, required: true }, revision: Number },
  { versionKey: false }
);
export const EmailAnalysisSubjectFence: Model<SubjectFence> =
  (mongoose.models.EmailAnalysisSubjectFence as Model<SubjectFence> | undefined) ??
  mongoose.model<SubjectFence>('EmailAnalysisSubjectFence', fenceSchema);
const timeoutMS = 5_000;
const idFor = (kind: string, value: string) =>
  createHash('sha256').update(`email-analysis:${kind}:${value}`).digest('hex');
const attemptId = (emailId: string, stage: EmailAnalysisStage) => idFor('attempt', `${emailId}:${stage}`);
const subjectId = (userId: string) => idFor('subject', userId);
function database() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db)
    throw new EmailAnalysisRecoveryError('Email recovery requires an established database connection');
  return mongoose.connection.db;
}
export class EmailAnalysisRecoveryError extends Error {
  constructor(message = 'Email analysis requires recording recovery') {
    super(message);
    this.name = 'EmailAnalysisRecoveryError';
  }
}
export class EmailAnalysisAttemptStore {
  private attempts() {
    return database().collection<EmailAnalysisAttemptRecord>(EmailAnalysisAttempt.collection.name);
  }
  private results() {
    return database().collection<StageResult>(EmailAnalysisResult.collection.name);
  }
  private fences() {
    return database().collection<SubjectFence>(EmailAnalysisSubjectFence.collection.name);
  }
  private async transaction<T>(work: (session: mongoose.mongo.ClientSession) => Promise<T>): Promise<T> {
    const session = await mongoose.connection.startSession();
    try {
      return await session.withTransaction(() => work(session), {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        timeoutMS,
        maxCommitTimeMS: timeoutMS,
      });
    } finally {
      await session.endSession();
    }
  }
  private async guardOwner(owner: { userId?: string; organizationId?: string }, session: mongoose.mongo.ClientSession) {
    if (
      !mongoose.isObjectIdOrHexString(owner.userId) ||
      (owner.organizationId && !mongoose.isObjectIdOrHexString(owner.organizationId))
    )
      throw new EmailAnalysisRecoveryError('Email owner is unavailable');
    const fence = await this.fences().updateOne(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { _id: subjectId(owner.userId!), erased: false },
      { $inc: { revision: 1 } },
      { session }
    );
    if (fence.matchedCount !== 1) throw new EmailAnalysisRecoveryError('Email owner is erased');
    const user = await database()
      .collection(User.collection.name)
      .updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        {
          _id: new mongoose.Types.ObjectId(owner.userId),
          deletedAt: null,
          'deletion.purgeStartedAt': null,
          'accountFilePurge.startedAt': null,
        },
        { $inc: { __v: 1 } },
        { session }
      );
    if (user.matchedCount !== 1) throw new EmailAnalysisRecoveryError('Email owner is unavailable');
    if (owner.organizationId) {
      const organization = await database()
        .collection(Organization.collection.name)
        .updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: new mongoose.Types.ObjectId(owner.organizationId), deletedAt: null },
          { $inc: { __v: 1 } },
          { session }
        );
      if (organization.matchedCount !== 1) throw new EmailAnalysisRecoveryError('Email organization is unavailable');
    }
  }
  private async guardEmail(attempt: { emailId?: string; userId?: string }, session: mongoose.mongo.ClientSession) {
    if (!mongoose.isObjectIdOrHexString(attempt.emailId)) throw new EmailAnalysisRecoveryError('Email is unavailable');
    const sourceFence = await this.fences().updateOne(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { _id: idFor('email', attempt.emailId!), erased: false },
      { $inc: { revision: 1 } },
      { session }
    );
    if (sourceFence.matchedCount !== 1) throw new EmailAnalysisRecoveryError('Email is erased');
    const email = await database()
      .collection(IngestedEmailModel.collection.name)
      .updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: new mongoose.Types.ObjectId(attempt.emailId), userId: attempt.userId, deletedAt: null },
        { $inc: { __v: 1 } },
        { session }
      );
    if (email.matchedCount !== 1) throw new EmailAnalysisRecoveryError('Email is unavailable');
  }
  async get(emailId: string, stage: EmailAnalysisStage): Promise<EmailAnalysisAttemptRecord | null> {
    return this.attempts().findOne({ _id: attemptId(emailId, stage) }, { timeoutMS });
  }
  async getResult(attempt: EmailAnalysisAttemptRecord): Promise<EmailAnalysisStageResult | null> {
    return (
      (await this.results().findOne({ _id: attempt._id, expiresAt: { $gt: new Date() } }, { timeoutMS }))?.result ??
      null
    );
  }
  async register(input: { emailId: string; userId: string; organizationId?: string; stage: EmailAnalysisStage }) {
    const existing = await this.get(input.emailId, input.stage);
    if (existing) return existing;
    const attempt: EmailAnalysisAttemptRecord = {
      _id: attemptId(input.emailId, input.stage),
      ...input,
      requestId: randomUUID(),
      usageEventId: new mongoose.Types.ObjectId().toHexString(),
      state: 'registered',
      accounting: 'pending',
      projected: false,
      revision: 0,
      createdAt: new Date(),
    };
    try {
      await this.transaction(async session => {
        await this.fences().updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: subjectId(input.userId) },
          { $setOnInsert: { erased: false, revision: 0 } },
          { upsert: true, session }
        );
        await this.fences().updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: idFor('email', input.emailId) },
          { $setOnInsert: { erased: false, revision: 0 } },
          { upsert: true, session }
        );
        await this.guardOwner(attempt, session);
        await this.guardEmail(attempt, session);
        await this.attempts().insertOne(attempt, { session });
      });
      return attempt;
    } catch (error) {
      const saved = await this.get(input.emailId, input.stage);
      if (saved) return saved;
      throw error;
    }
  }
  private async requireResultRetention(): Promise<void> {
    // Deploy migrations own DDL. Keep inference and result writes gated on the actual TTL index.
    const indexes = await this.results().listIndexes({ timeoutMS }).toArray();
    if (
      !indexes.some(
        index =>
          index.key.expiresAt === 1 &&
          Object.keys(index.key).length === 1 &&
          index.expireAfterSeconds === 0 &&
          !index.partialFilterExpression &&
          !index.buildUUID
      )
    )
      throw new EmailAnalysisRecoveryError('Email analysis result TTL index is missing');
  }
  async claimDispatch(
    attempt: EmailAnalysisAttemptRecord,
    model: { id: string; backend: string }
  ): Promise<string | null> {
    await this.requireResultRetention();
    const token = randomUUID();
    try {
      return await this.transaction(async session => {
        await this.guardOwner(attempt, session);
        await this.guardEmail(attempt, session);
        const result = await this.attempts().updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: attempt._id, state: 'registered', userId: attempt.userId },
          {
            $set: {
              state: 'dispatched',
              dispatchToken: token,
              dispatchedAt: new Date(),
              provider: model.backend,
              model: model.id,
            },
            $inc: { revision: 1 },
          },
          { session }
        );
        return result.modifiedCount === 1 ? token : null;
      });
    } catch (error) {
      const saved = await this.get(attempt.emailId!, attempt.stage);
      if (saved?.state === 'dispatched' && saved.dispatchToken === token) return token;
      throw error;
    }
  }
  async releaseUnsentClaim(attempt: EmailAnalysisAttemptRecord, token: string): Promise<void> {
    await this.transaction(async session => {
      await this.guardOwner(attempt, session);
      await this.guardEmail(attempt, session);
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'dispatched', dispatchToken: token },
        {
          $set: { state: 'registered' },
          $unset: { dispatchToken: '', dispatchedAt: '', provider: '', model: '' },
          $inc: { revision: 1 },
        },
        { session }
      );
    });
  }
  async stageOutcome(
    attempt: EmailAnalysisAttemptRecord,
    token: string,
    outcome: EmailAnalysisStageOutcome
  ): Promise<void> {
    await this.requireResultRetention();
    await this.transaction(async session => {
      await this.guardOwner(attempt, session);
      await this.guardEmail(attempt, session);
      const result = await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'dispatched', dispatchToken: token, userId: attempt.userId },
        {
          $set: {
            state: 'outcome_known',
            usage: outcome.usage,
            failed: Boolean(outcome.result.failure),
            accounting: outcome.usage ? 'pending' : 'unresolved',
          },
          $inc: { revision: 1 },
        },
        { session }
      );
      if (result.modifiedCount !== 1) throw new EmailAnalysisRecoveryError();
      await this.results().insertOne(
        { _id: attempt._id, result: outcome.result, expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) },
        { session }
      );
    });
  }
  async flushUsage(emailId: string, stage: EmailAnalysisStage): Promise<EmailAnalysisAttemptRecord> {
    await this.transaction(async session => {
      const attempt = await this.attempts().findOne({ _id: attemptId(emailId, stage) }, { session });
      if (!attempt || attempt.state === 'erased') throw new EmailAnalysisRecoveryError();
      if (attempt.state === 'completed') return;
      if (attempt.state !== 'outcome_known')
        throw new EmailAnalysisRecoveryError('Email dispatch outcome is unresolved; inference will not be repeated');
      if (attempt.accounting !== 'pending') return;
      await this.guardOwner(attempt, session);
      await this.guardEmail(attempt, session);
      const fact = attempt.usage;
      // This transactional insert is record-only. Any debit must go through the spend-freeze
      // gate and be added to spendFreezeGatedDebits.repo.test.ts.
      if (!fact || fact.creditsCharged !== 0 || !mongoose.isObjectIdOrHexString(attempt.usageEventId))
        throw new EmailAnalysisRecoveryError('Invalid email usage receipt');
      const attributedUsage = AttributedUsageEvent.parse({
        ...fact,
        requestId: attempt.requestId,
        userId: attempt.userId,
        ownerId: attempt.organizationId ?? attempt.userId,
        ownerType: attempt.organizationId ? CreditHolderType.Organization : CreditHolderType.User,
        createdAt: attempt.dispatchedAt,
        updatedAt: attempt.dispatchedAt,
      });
      const document = new UsageEvent({ ...attributedUsage, _id: new mongoose.Types.ObjectId(attempt.usageEventId) });
      const validationError = document.validateSync();
      if (validationError) throw validationError;
      const events = database().collection(UsageEvent.collection.name);
      const existing = await events.findOne({ _id: document._id }, { session });
      if (!existing) await events.insertOne(document.toObject({ virtuals: false }), { session });
      else if (existing.requestId !== attempt.requestId || existing.costUsd !== fact.costUsd)
        throw new EmailAnalysisRecoveryError('Email usage identity conflict');
      const saved = await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, state: 'outcome_known', revision: attempt.revision },
        { $set: { accounting: 'recorded' }, $inc: { revision: 1 } },
        { session }
      );
      if (saved.modifiedCount !== 1) throw new EmailAnalysisRecoveryError();
    });
    const saved = await this.get(emailId, stage);
    if (!saved || saved.state === 'erased') throw new EmailAnalysisRecoveryError();
    return saved;
  }
  private async projectionAttempt(emailId: string, stage: EmailAnalysisStage, session: mongoose.mongo.ClientSession) {
    const attempt = await this.attempts().findOne({ _id: attemptId(emailId, stage) }, { session });
    if (!attempt || attempt.state !== 'outcome_known' || attempt.failed || attempt.accounting === 'pending')
      throw new EmailAnalysisRecoveryError('Email result is not ready for projection');
    await this.guardOwner(attempt, session);
    await this.guardEmail(attempt, session);
    return attempt;
  }
  async projectAnalysis(emailId: string, analysis: unknown): Promise<void> {
    await this.transaction(async session => {
      const attempt = await this.projectionAttempt(emailId, 'analysis', session);
      await database()
        .collection(IngestedEmailModel.collection.name)
        .updateOne(
          // update-validators-off: Native driver operations do not support Mongoose validators.
          { _id: new mongoose.Types.ObjectId(emailId), userId: attempt.userId, deletedAt: null },
          { $set: { aiAnalysis: analysis, updatedAt: new Date() } },
          { session }
        );
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, revision: attempt.revision },
        { $set: { projected: true }, $inc: { revision: 1 } },
        { session }
      );
    });
  }
  async projectTriage(emailId: string, input: EmailTriageItemInput): Promise<{ status: 'created' | 'duplicate' }> {
    return this.transaction(async session => {
      const attempt = await this.projectionAttempt(emailId, 'triage', session);
      if (input.emailId !== emailId || input.userId !== attempt.userId)
        throw new EmailAnalysisRecoveryError('Email triage owner mismatch');
      const document = new EmailTriageItemModel(input);
      const error = document.validateSync();
      if (error) throw error;
      const items = database().collection(EmailTriageItemModel.collection.name);
      const existing = await items.findOne({ emailId }, { session });
      if (!existing) await items.insertOne(document.toObject({ virtuals: false }), { session });
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, revision: attempt.revision },
        { $set: { projected: true }, $inc: { revision: 1 } },
        { session }
      );
      return { status: existing ? 'duplicate' : 'created' };
    });
  }
  async failResult(emailId: string, stage: EmailAnalysisStage): Promise<void> {
    await this.transaction(async session => {
      const attempt = await this.attempts().findOne({ _id: attemptId(emailId, stage) }, { session });
      if (!attempt || attempt.state !== 'outcome_known' || attempt.accounting === 'pending')
        throw new EmailAnalysisRecoveryError();
      await this.guardOwner(attempt, session);
      await this.guardEmail(attempt, session);
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, revision: attempt.revision },
        { $set: { failed: true }, $inc: { revision: 1 } },
        { session }
      );
    });
  }
  async eraseEmails(emailIds: string[], userId: string): Promise<void> {
    if (!emailIds.length) return;
    const sources = await database()
      .collection(IngestedEmailModel.collection.name)
      .find(
        { _id: { $in: emailIds.map(id => new mongoose.Types.ObjectId(id)) }, userId },
        { projection: { _id: 1 }, timeoutMS }
      )
      .toArray();
    const owned = sources.map(source => String(source._id));
    if (!owned.length) return;
    await this.fences().bulkWrite(
      owned.map(emailId => ({
        updateOne: {
          filter: { _id: idFor('email', emailId) },
          update: { $set: { erased: true }, $inc: { revision: 1 } },
          upsert: true,
        },
      })),
      { timeoutMS }
    );
    const attempts = await this.attempts()
      .find({ emailId: { $in: owned }, userId }, { projection: { _id: 1 }, timeoutMS })
      .toArray();
    if (attempts.length)
      await this.results().deleteMany({ _id: { $in: attempts.map(attempt => String(attempt._id)) } }, { timeoutMS });
    await this.attempts().updateMany(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { emailId: { $in: owned }, userId },
      {
        $set: { state: 'erased', accounting: 'unresolved' },
        $unset: {
          emailId: '',
          userId: '',
          organizationId: '',
          requestId: '',
          usageEventId: '',
          usage: '',
          dispatchToken: '',
        },
        $inc: { revision: 1 },
      },
      { timeoutMS }
    );
  }
  async eraseEmail(emailId: string, userId?: string): Promise<void> {
    if (userId) {
      const source = await database()
        .collection(IngestedEmailModel.collection.name)
        .findOne({ _id: new mongoose.Types.ObjectId(emailId), userId }, { timeoutMS });
      if (!source) return;
    }
    await this.fences().updateOne(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { _id: idFor('email', emailId) },
      { $set: { erased: true }, $inc: { revision: 1 } },
      { upsert: true, timeoutMS }
    );
    const attempts = await this.attempts()
      .find({ emailId }, { projection: { _id: 1 }, timeoutMS })
      .toArray();
    if (attempts.length)
      await this.results().deleteMany({ _id: { $in: attempts.map(attempt => String(attempt._id)) } }, { timeoutMS });
    await this.attempts().updateMany(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { emailId },
      {
        $set: { state: 'erased', accounting: 'unresolved' },
        $unset: {
          emailId: '',
          userId: '',
          organizationId: '',
          requestId: '',
          usageEventId: '',
          usage: '',
          dispatchToken: '',
        },
        $inc: { revision: 1 },
      },
      { timeoutMS }
    );
  }
  async retire(emailId: string, stage: EmailAnalysisStage): Promise<void> {
    await this.transaction(async session => {
      const attempt = await this.attempts().findOne({ _id: attemptId(emailId, stage) }, { session });
      if (!attempt || attempt.state === 'completed' || attempt.state === 'erased') return;
      if (
        attempt.state !== 'outcome_known' ||
        attempt.accounting === 'pending' ||
        (!attempt.projected && !attempt.failed)
      )
        throw new EmailAnalysisRecoveryError();
      await this.guardOwner(attempt, session);
      await this.results().deleteOne({ _id: attempt._id }, { session });
      await this.attempts().updateOne(
        // update-validators-off: Native driver operations do not support Mongoose validators.
        { _id: attempt._id, revision: attempt.revision },
        {
          $set: { state: 'completed' },
          $unset: {
            emailId: '',
            userId: '',
            organizationId: '',
            requestId: '',
            usageEventId: '',
            usage: '',
            dispatchToken: '',
          },
          $inc: { revision: 1 },
        },
        { session }
      );
    });
  }
  async eraseSubject(userId: string): Promise<void> {
    await this.fences().updateOne(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { _id: subjectId(userId) },
      { $set: { erased: true }, $inc: { revision: 1 } },
      { upsert: true, timeoutMS }
    );
    const attempts = await this.attempts()
      .find({ userId }, { projection: { _id: 1 }, timeoutMS })
      .toArray();
    if (attempts.length)
      await this.results().deleteMany({ _id: { $in: attempts.map(attempt => String(attempt._id)) } }, { timeoutMS });
    await this.attempts().updateMany(
      // update-validators-off: Native driver operations do not support Mongoose validators.
      { userId },
      {
        $set: { state: 'erased', accounting: 'unresolved' },
        $unset: {
          emailId: '',
          userId: '',
          organizationId: '',
          requestId: '',
          usageEventId: '',
          usage: '',
          dispatchToken: '',
        },
        $inc: { revision: 1 },
      },
      { timeoutMS }
    );
  }
}
export const emailAnalysisAttemptStore = new EmailAnalysisAttemptStore();
export async function purgeEmailAnalysisAttempts(userId: string): Promise<void> {
  await emailAnalysisAttemptStore.eraseSubject(userId);
}
