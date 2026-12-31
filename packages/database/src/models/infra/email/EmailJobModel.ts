import '../../../registerMongoosePlugins';
import { randomBytes } from 'node:crypto';
import mongoose, { Model, model, Schema } from 'mongoose';
import {
  IEmailJobDocument,
  IEmailJobRepository,
  EmailJobStatus,
  EmailJobOverallStatus,
  EmailCategory,
  IEmailJob,
  EMAIL_AUDIENCE_SEGMENTS,
  EMAIL_VARIABLE_KEY_PATTERN,
  EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS,
  type EmailWebVersionSnapshot,
  type NewsletterIssue,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { PaginatedResponse } from '@bike4mind/common';
import { emailWebVersionSnapshotSchema } from '../../../utils/emailWebVersionSnapshotSchema';
import { EmailWebVersionCandidate } from './EmailWebVersionCandidateModel';

export interface IEmailJobModel extends Model<IEmailJobDocument> {}

/** 128 random bits, base64url: the key of a campaign's public web version page. */
export const generateWebVersionToken = () => randomBytes(16).toString('base64url');

const EmailRecipientFilterSchema = new Schema(
  {
    all: { type: Boolean },
    allUsers: { type: Boolean },
    allSubscribers: { type: Boolean },
    // Mirrors EmailRecipientFilterSchema in @bike4mind/common, which validates it before it reaches here.
    segment: { type: String, enum: [...EMAIL_AUDIENCE_SEGMENTS] },
    userIds: [{ type: String }],
    subscriberIds: [{ type: String }],
    specificEmails: [{ type: String }],
    tags: [{ type: String }],
  },
  { _id: false }
);

const NewsletterRefSchema = new Schema(
  {
    issueId: { type: String },
    // NewsletterIssueSchema in @bike4mind/common validates it before it reaches here. Up to 512 KB, so it is
    // kept out of campaign lists and polling.
    issue: { type: Schema.Types.Mixed, select: false },
    coverage: {
      type: [{ _id: false, source: { type: String, required: true }, featured: { type: Boolean, required: true } }],
      // Mongoose would default to [], and a present list is what marks a campaign as newsletter history.
      default: undefined,
    },
  },
  { _id: false }
);

const EmailJobSchema = new Schema<IEmailJobDocument, IEmailJobModel>(
  {
    name: { type: String, required: true },
    templateId: { type: String, required: true },
    subject: { type: String },
    variables: { type: Map, of: String, default: {} },
    computedVariables: {
      type: [
        {
          _id: false,
          key: { type: String, required: true, match: EMAIL_VARIABLE_KEY_PATTERN },
          kind: { type: String, enum: ['offerEndsAt'], required: true },
          offsetHours: {
            type: Number,
            required: true,
            min: 1,
            max: EMAIL_COMPUTED_VARIABLE_MAX_OFFSET_HOURS,
          },
        },
      ],
      default: [],
    },
    category: {
      type: String,
      enum: Object.values(EmailCategory),
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(EmailJobStatus),
      default: EmailJobStatus.DRAFT,
    },
    // Reusable campaign status - tracks send history
    overallStatus: {
      type: String,
      enum: Object.values(EmailJobOverallStatus),
      default: EmailJobOverallStatus.DRAFT,
    },
    recipientFilter: { type: EmailRecipientFilterSchema },
    recipientCount: { type: Number, default: 0 },
    isTestMode: { type: Boolean, default: false },
    testEmailAddresses: [{ type: String }],
    draftKey: { type: String },
    newsletter: { type: NewsletterRefSchema },
    newsletterRevision: { type: String },
    onlyTestRunsFailed: { type: Boolean },
    scheduledAt: { type: Date },
    confirmedRecipientCount: { type: Number, default: null },
    startedAt: { type: Date },
    completedAt: { type: Date },
    // Cumulative counters across all sends
    totalEmailsSent: { type: Number, default: 0 },
    sentCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    cancelledCount: { type: Number, default: 0 },
    openedCount: { type: Number, default: 0 },
    clickedCount: { type: Number, default: 0 },
    // Last send info
    lastSentAt: { type: Date },
    lastSentBy: { type: String },
    // Audit
    createdBy: { type: String, required: true },
    startedBy: { type: String },
    webVersionToken: { type: String, unique: true, sparse: true },
    // Kept out of admin lists and polling. Only the public token lookup selects the snapshot and its proof.
    webVersionSnapshot: { type: emailWebVersionSnapshotSchema, select: false },
    webVersionDeliveredAttemptId: { type: String, select: false },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        // Convert Map to plain object for JSON serialization
        if (ret.variables instanceof Map) {
          ret.variables = Object.fromEntries(ret.variables);
        }
        return ret;
      },
    },
    toObject: {
      virtuals: true,
    },
  }
);

// Not a schema default: Mongoose applies defaults when it loads an older job without one, which would
// hand every read a different, never-stored token. Older jobs get theirs from ensureWebVersionToken.
EmailJobSchema.pre('validate', function () {
  if (this.isNew && !this.webVersionToken) this.webVersionToken = generateWebVersionToken();
});

// Indexes
EmailJobSchema.index({ status: 1 });
EmailJobSchema.index({ createdAt: -1 });
EmailJobSchema.index({ templateId: 1 });
EmailJobSchema.index({ createdBy: 1 });
EmailJobSchema.index({ scheduledAt: 1 }, { sparse: true });
// Serializes create-from-form: a second create carrying the same key collides instead of making a duplicate job.
EmailJobSchema.index(
  { draftKey: 1 },
  { unique: true, partialFilterExpression: { draftKey: { $type: 'string' } }, name: 'draft_key_unique' }
);
// One campaign per newsletter issue: a concurrent first save collides instead of making a second one.
EmailJobSchema.index(
  { 'newsletter.issueId': 1 },
  {
    unique: true,
    partialFilterExpression: { 'newsletter.issueId': { $type: 'string' } },
    name: 'newsletter_issue_unique',
  }
);

export class EmailJobRepository extends BaseRepository<IEmailJobDocument> implements IEmailJobRepository {
  constructor(model: IEmailJobModel) {
    super(model);
  }

  /**
   * Edits approved content or audience only while the same job state still holds, clearing any `unset`
   * fields in the same write. A match advances updatedAt even when no field differs.
   */
  async updateIfCurrent(
    expected: Pick<IEmailJobDocument, 'id' | 'status' | 'updatedAt'>,
    updates: Partial<IEmailJob>,
    unset: readonly (keyof IEmailJob | 'newsletter.coverage')[] = []
  ): Promise<IEmailJobDocument | null> {
    const updatedAt = new Date(Math.max(Date.now(), (expected.updatedAt?.getTime() ?? 0) + 1));
    return this._plainUpdate(
      {
        _id: expected.id,
        status: expected.status,
        overallStatus: { $ne: EmailJobOverallStatus.SENDING },
        // MongoDB matches both null and a missing field in a legacy record.
        updatedAt: expected.updatedAt ?? null,
      },
      { ...updates, updatedAt },
      { runValidators: true, unset, timestamps: false }
    );
  }

  /**
   * Advances updatedAt on every other campaign using the template, so a schedule, start or send claim made
   * against a read from before the template changed no longer matches (or write-conflicts, in a transaction).
   */
  async touchOthersOnTemplate(templateId: string, exceptJobId: string, newsletterRevision: string): Promise<void> {
    // update-validators-off: The pipeline only writes a server-generated revision and a monotonic date.
    await this.model.updateMany(
      { templateId, _id: { $ne: exceptJobId } },
      [
        {
          $set: {
            updatedAt: { $max: ['$$NOW', { $add: [{ $ifNull: ['$updatedAt', new Date(0)] }, 1] }] },
            newsletterRevision,
          },
        },
      ],
      { timestamps: false, updatePipeline: true }
    );
  }

  /** Starts processing only while the queue message's newsletter content still holds. */
  async markOrchestrationProcessing(jobId: string, newsletterRevision: string | undefined): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: jobId, newsletterRevision: newsletterRevision ?? null, status: { $ne: EmailJobStatus.CANCELLED } },
      { $set: { status: EmailJobStatus.PROCESSING } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /** A stale worker cannot rewrite a saved draft or clear evidence of a failed real run. */
  async failOrchestration(
    jobId: string,
    newsletterRevision: string | undefined,
    onlyTestRunsFailed: boolean
  ): Promise<void> {
    await this.model.updateOne(
      { _id: jobId, newsletterRevision: newsletterRevision ?? null, status: { $ne: EmailJobStatus.CANCELLED } },
      {
        $set: { status: EmailJobStatus.FAILED, overallStatus: EmailJobOverallStatus.FAILED },
        $min: { onlyTestRunsFailed },
      },
      { runValidators: true }
    );
  }

  /**
   * Whether a scheduled, queued or sending campaign uses this template, so its content is already approved.
   * `exceptJobId` leaves one campaign out of the check.
   */
  async hasLiveJobForTemplate(templateId: string, exceptJobId?: string): Promise<boolean> {
    const live = await this.model.exists({
      templateId,
      ...(exceptJobId && { _id: { $ne: exceptJobId } }),
      $or: [
        { status: { $in: [EmailJobStatus.SCHEDULED, EmailJobStatus.QUEUED, EmailJobStatus.PROCESSING] } },
        { overallStatus: EmailJobOverallStatus.SENDING },
      ],
    });
    return live !== null;
  }

  /** Whether another campaign on the template had a real run fail, which its queue may still retry. */
  async hasFailedRealRunOnTemplate(templateId: string, exceptJobId?: string): Promise<boolean> {
    const failed = await this.model.exists({
      templateId,
      ...(exceptJobId && { _id: { $ne: exceptJobId } }),
      $or: [{ onlyTestRunsFailed: false }, { status: EmailJobStatus.FAILED, onlyTestRunsFailed: { $ne: true } }],
    });
    return failed !== null;
  }

  async idsOnTemplate(templateId: string, exceptJobId?: string): Promise<string[]> {
    const jobs = await this.model
      .find({ templateId, ...(exceptJobId && { _id: { $ne: exceptJobId } }) }, { _id: 1 })
      .lean();
    return jobs.map(job => String(job._id));
  }

  async findByDraftKey(draftKey: string): Promise<IEmailJobDocument | null> {
    const doc = await this.model.findOne({ draftKey });
    return doc ? doc.toJSON() : null;
  }

  async findByNewsletterIssueId(issueId: string): Promise<IEmailJobDocument | null> {
    const doc = await this.model.findOne({ 'newsletter.issueId': issueId });
    return doc ? doc.toJSON() : null;
  }

  /** The stored issue JSON, which every other read leaves out. */
  async findNewsletterIssue(id: string): Promise<NewsletterIssue | null> {
    const job = await this.model.findById(id, { 'newsletter.issue': 1 }).lean();
    return job?.newsletter?.issue ?? null;
  }

  /** The stored issue's subject alone, so listing issues does not load their whole JSON. */
  async findNewsletterSubject(id: string): Promise<string | null> {
    const job = await this.model.findById(id, { 'newsletter.issue.subject': 1 }).lean();
    return job?.newsletter?.issue?.subject ?? null;
  }

  /** Campaigns holding an issue's coverage that were not cancelled, whether or not they were ever sent. */
  async listNewsletterHistoryCandidates(): Promise<IEmailJobDocument[]> {
    const jobs = await this.model.find({
      'newsletter.coverage': { $exists: true },
      status: { $ne: EmailJobStatus.CANCELLED },
    });
    return jobs.map(job => job.toJSON());
  }

  /**
   * Records which issue a campaign sent, writing nothing else (updatedAt included). Null when the campaign was
   * cancelled, already has coverage or holds a different issue id.
   */
  async attachNewsletterIssue(
    id: string,
    newsletter: Required<NonNullable<IEmailJob['newsletter']>>
  ): Promise<IEmailJobDocument | null> {
    const job = await this.model.findOneAndUpdate(
      {
        _id: id,
        status: { $ne: EmailJobStatus.CANCELLED },
        'newsletter.coverage': { $exists: false },
        // null also matches a missing field.
        'newsletter.issueId': { $in: [null, newsletter.issueId] },
      },
      { $set: { newsletter } },
      { returnDocument: 'after', runValidators: true, timestamps: false }
    );
    return job?.toJSON() ?? null;
  }

  async findByWebVersionToken(token: string): Promise<IEmailJobDocument | null> {
    const result = await this.model
      .findOne({ webVersionToken: token })
      .select('+webVersionSnapshot +webVersionDeliveredAttemptId');
    return result?.toJSON() ?? null;
  }

  async createWebVersionCandidate(id: string, snapshot: EmailWebVersionSnapshot): Promise<string | null> {
    const unpublished = { _id: id, webVersionDeliveredAttemptId: { $exists: false } };
    if (!(await this.model.exists(unpublished))) return null;
    const candidate = await EmailWebVersionCandidate.create({ jobId: id, snapshot });
    return String(candidate._id);
  }

  /** The job's web version token, written first if the job predates it; null when the job is gone. */
  async ensureWebVersionToken(id: string): Promise<string | null> {
    await this.model.updateOne(
      { _id: id, webVersionToken: { $exists: false } },
      { $set: { webVersionToken: generateWebVersionToken() } },
      { runValidators: true }
    );
    const job = await this.model.findById(id, { webVersionToken: 1 }).lean();
    return job?.webVersionToken ?? null;
  }

  async findByStatus(status: EmailJobStatus): Promise<IEmailJobDocument[]> {
    const results = await this.model.find({ status }).sort({ createdAt: -1 });
    return results.map(doc => doc.toJSON());
  }

  async listJobs(options: {
    page: number;
    limit: number;
    status?: EmailJobStatus;
    excludeTest?: boolean;
    startDate?: Date;
    endDate?: Date;
  }): Promise<PaginatedResponse<IEmailJobDocument>> {
    const { page, limit, status, excludeTest, startDate, endDate } = options;
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = {};

    if (status) {
      query.status = status;
    }

    if (excludeTest) {
      query.isTestMode = { $ne: true };
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        (query.createdAt as Record<string, unknown>).$gte = startDate;
      }
      if (endDate) {
        (query.createdAt as Record<string, unknown>).$lte = endDate;
      }
    }

    const [jobs, total] = await Promise.all([
      this.model.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      this.model.countDocuments(query),
    ]);

    return {
      data: jobs.map(doc => doc.toJSON()),
      meta: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        total,
      },
    };
  }

  async incrementCounts(
    id: string,
    field: 'sentCount' | 'failedCount' | 'cancelledCount' | 'openedCount' | 'clickedCount' | 'totalEmailsSent'
  ): Promise<void> {
    await this.model.findByIdAndUpdate(id, { $inc: { [field]: 1 } });
  }

  /**
   * Increment a count field by a specific amount (for batch updates)
   */
  async incrementCountsBy(
    id: string,
    field: 'sentCount' | 'failedCount' | 'cancelledCount' | 'openedCount' | 'clickedCount' | 'totalEmailsSent',
    amount: number
  ): Promise<void> {
    await this.model.findByIdAndUpdate(id, { $inc: { [field]: amount } });
  }

  /**
   * Atomically set overallStatus to SENDING only if not already SENDING and not mid-run from /start or the
   * scheduler (QUEUED/PROCESSING), whose startedAt anchor a new claim would overwrite.
   * Returns the updated doc, or null if the job was already sending (prevents duplicate sends).
   * `expectedUpdatedAt`, when given, also requires the job to be unchanged since it was read, so the send
   * checks a route ran against that read still describe what is claimed (same as claimForSchedule).
   */
  async claimForSending(
    id: string,
    updates?: Partial<IEmailJob>,
    expectedUpdatedAt?: Date
  ): Promise<IEmailJobDocument | null> {
    return this.model.findOneAndUpdate(
      sendableFilter(id, expectedUpdatedAt),
      { $set: { overallStatus: EmailJobOverallStatus.SENDING, ...updates } },
      { returnDocument: 'after' }
    );
  }

  /**
   * The job when `claimForSending` would match it, without claiming it. A test send checks with this
   * instead, so it leaves the job's status as it was.
   */
  async findSendable(id: string, expectedUpdatedAt?: Date): Promise<IEmailJobDocument | null> {
    const doc = await this.model.findOne(sendableFilter(id, expectedUpdatedAt));
    return doc ? doc.toJSON() : null;
  }

  /**
   * Undoes a `claimForSending` whose enqueue failed, restoring the fields it overwrote so /send, /start
   * and the scheduler can claim the job again. Matches only while that claim (keyed by its lastSentAt)
   * still holds; returns whether it matched.
   */
  async releaseSendingClaim(
    id: string,
    claimedAt: Date,
    previous: Pick<IEmailJob, 'overallStatus' | 'lastSentAt' | 'lastSentBy' | 'startedAt' | 'startedBy'>
  ): Promise<boolean> {
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};
    for (const key of ['overallStatus', 'lastSentAt', 'lastSentBy', 'startedAt', 'startedBy'] as const) {
      if (previous[key] === undefined) $unset[key] = '';
      else $set[key] = previous[key];
    }
    const result = await this.model.updateOne(
      { _id: id, overallStatus: EmailJobOverallStatus.SENDING, lastSentAt: claimedAt },
      { $set, ...(Object.keys($unset).length > 0 && { $unset }) },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /**
   * Atomically move a DRAFT job to QUEUED.
   * Returns the updated doc, or null if the job is missing, was already started, a manual send has
   * claimed it (`claimForSending` leaves `status` alone), or (with `expectedUpdatedAt`) was written since
   * it was read.
   */
  async claimForStart(
    id: string,
    updates?: Partial<IEmailJob>,
    expectedUpdatedAt?: Date
  ): Promise<IEmailJobDocument | null> {
    return this.model.findOneAndUpdate(
      {
        _id: id,
        status: EmailJobStatus.DRAFT,
        overallStatus: { $ne: EmailJobOverallStatus.SENDING },
        ...(expectedUpdatedAt && { updatedAt: expectedUpdatedAt }),
      },
      { $set: { status: EmailJobStatus.QUEUED, ...updates } },
      { returnDocument: 'after' }
    );
  }

  /**
   * Atomically move a DRAFT job to SCHEDULED, only if it has not been written since `expectedUpdatedAt`
   * was read. Matching the timestamp (not the filter subdocument) is immune to key order and catches any
   * concurrent edit. Returns null when nothing matched.
   */
  async claimForSchedule(
    id: string,
    expectedUpdatedAt: Date,
    updates: Partial<IEmailJob>
  ): Promise<IEmailJobDocument | null> {
    return this.model.findOneAndUpdate(
      {
        _id: id,
        status: EmailJobStatus.DRAFT,
        overallStatus: { $ne: EmailJobOverallStatus.SENDING },
        updatedAt: expectedUpdatedAt,
      },
      { $set: { status: EmailJobStatus.SCHEDULED, ...updates } },
      { returnDocument: 'after', runValidators: true }
    );
  }

  /**
   * Atomically move a SCHEDULED job to QUEUED, only if it has not been written since `expectedUpdatedAt`
   * was read. Returns the updated doc, or null if it was cancelled, edited or rescheduled meanwhile, or
   * a manual send (`claimForSending`, which leaves `status` alone) has claimed it.
   */
  async claimScheduledForQueue(id: string, expectedUpdatedAt: Date): Promise<IEmailJobDocument | null> {
    const doc = await this.model.findOneAndUpdate(
      {
        _id: id,
        status: EmailJobStatus.SCHEDULED,
        overallStatus: { $ne: EmailJobOverallStatus.SENDING },
        updatedAt: expectedUpdatedAt,
      },
      { $set: { status: EmailJobStatus.QUEUED, startedBy: 'scheduler', startedAt: new Date() } },
      { returnDocument: 'after', runValidators: true }
    );
    return doc ? doc.toJSON() : null;
  }

  /**
   * Moves a job from one status to another only while it is still in `from` (and, when given, unwritten
   * since `expectedUpdatedAt`), clearing any `unset` fields in the same write; returns whether it matched.
   */
  async transitionStatus(
    id: string,
    from: EmailJobStatus,
    to: EmailJobStatus,
    expectedUpdatedAt?: Date,
    unset: readonly (keyof IEmailJob)[] = []
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: from, ...(expectedUpdatedAt && { updatedAt: expectedUpdatedAt }) },
      {
        $set: { status: to },
        ...(unset.length > 0 && { $unset: Object.fromEntries(unset.map(key => [key, ''])) }),
      },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /**
   * Fails a scheduled job whose send checks refused it, only while unwritten since `job` was read. No run
   * started, so the job stays re-savable as a draft unless an earlier real run failed.
   */
  async failRefusedSchedule(job: Pick<IEmailJobDocument, 'id' | 'updatedAt' | 'onlyTestRunsFailed'>): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        _id: job.id,
        status: EmailJobStatus.SCHEDULED,
        overallStatus: { $ne: EmailJobOverallStatus.SENDING },
        updatedAt: job.updatedAt,
      },
      { $set: { status: EmailJobStatus.FAILED, onlyTestRunsFailed: job.onlyTestRunsFailed ?? true } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /**
   * Completes a send run from a recount. Matches only while the job is not cancelled, has not been
   * re-claimed for a newer send since `runStartedAt` (its lastSentAt) was read, and is still at
   * `version` (no other recount wrote since); returns whether it matched.
   */
  async completeRun(
    id: string,
    runStartedAt: Date | undefined,
    version: number | undefined,
    updates: Pick<IEmailJob, 'sentCount' | 'failedCount' | 'cancelledCount' | 'overallStatus' | 'completedAt'>
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: { $ne: EmailJobStatus.CANCELLED }, lastSentAt: runStartedAt ?? null, __v: version ?? null },
      { $set: { ...updates, status: EmailJobStatus.COMPLETED }, $inc: { __v: 1 } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /** Writes a recount's totals only while the job is still at `version`; returns whether it matched. */
  async updateCounts(
    id: string,
    version: number | undefined,
    counts: Pick<IEmailJob, 'sentCount' | 'failedCount' | 'cancelledCount'>
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, __v: version ?? null },
      { $set: counts, $inc: { __v: 1 } },
      { runValidators: true }
    );
    return result.matchedCount > 0;
  }

  /**
   * Find scheduled jobs that are due to be sent
   * Returns jobs with status SCHEDULED where scheduledAt <= now
   */
  async findDueScheduledJobs(): Promise<IEmailJobDocument[]> {
    const results = await this.model.find({
      status: EmailJobStatus.SCHEDULED,
      scheduledAt: { $lte: new Date() },
    });
    return results.map(doc => doc.toJSON());
  }
}

function sendableFilter(id: string, expectedUpdatedAt?: Date) {
  return {
    _id: id,
    overallStatus: { $ne: EmailJobOverallStatus.SENDING },
    status: { $nin: [EmailJobStatus.QUEUED, EmailJobStatus.PROCESSING] },
    ...(expectedUpdatedAt && { updatedAt: expectedUpdatedAt }),
  };
}

export const EmailJob =
  (mongoose.models.EmailJob as unknown as IEmailJobModel) ??
  model<IEmailJobDocument, IEmailJobModel>('EmailJob', EmailJobSchema);

export const emailJobRepository = new EmailJobRepository(EmailJob);

export default EmailJob;
