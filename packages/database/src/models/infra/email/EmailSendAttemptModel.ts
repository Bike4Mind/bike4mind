import '../../../registerMongoosePlugins';
import mongoose, { Model, model, Schema } from 'mongoose';
import {
  IEmailSendAttemptDocument,
  IEmailSendAttemptRepository,
  EmailDeliveryOutcome,
  EmailSendFeedback,
  EmailSendStatus,
  internalStaffEmailRegex,
} from '@bike4mind/common';
import BaseRepository, { withTransaction } from '@bike4mind/db-core';
import { PaginatedResponse } from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { EmailJob } from './EmailJobModel';
import { EmailWebVersionCandidate } from './EmailWebVersionCandidateModel';
import { emailWebVersionSnapshotSchema } from '../../../utils/emailWebVersionSnapshotSchema';

export interface IEmailSendAttemptModel extends Model<IEmailSendAttemptDocument> {}

const EMAIL_STATUSES_THAT_LEFT_THE_TRANSPORT = [
  EmailSendStatus.QUEUED,
  EmailSendStatus.SENT,
  EmailSendStatus.DELIVERED,
  EmailSendStatus.OPENED,
  EmailSendStatus.CLICKED,
  EmailSendStatus.BOUNCED,
  EmailSendStatus.COMPLAINED,
];

const EmailSendAttemptSchema = new Schema<IEmailSendAttemptDocument, IEmailSendAttemptModel>(
  {
    jobId: { type: String, required: true, index: true },
    recipientId: { type: String, required: true },
    recipientType: {
      type: String,
      enum: ['user', 'subscriber', 'direct'],
      required: true,
    },
    recipientEmail: { type: String, required: true },
    status: {
      type: String,
      enum: Object.values(EmailSendStatus),
      default: EmailSendStatus.PENDING,
    },
    trackingToken: { type: String, required: true, unique: true },
    sentAt: { type: Date },
    openedAt: { type: Date },
    clickedAt: { type: Date },
    clickedLinks: [{ type: String }],
    // Test mode fields
    isTestEmail: { type: Boolean, default: false },
    testRequestedAt: { type: Date },
    originalRecipient: { type: String },
    testSubjectIndicator: { type: Boolean },
    isStaffOnly: { type: Boolean, default: false },
    // Send metadata
    sentBy: { type: String },
    renderedSubject: { type: String },
    renderedHtml: { type: String },
    // Error handling
    errorMessage: { type: String },
    retryCount: { type: Number, default: 0 },
    // Batch send lease and sent marker: see claimForSend / markSendAccepted
    claimedAt: { type: Date },
    sendAccepted: {
      at: { type: Date },
      queued: { type: Boolean },
    },
    webVersionCandidateId: { type: String, select: false },
    // Retired anchor fields are not read for publication. Keep old rows hidden and export-redacted.
    webVersionSourceAttemptId: { type: String, select: false },
    webVersionCandidate: { type: emailWebVersionSnapshotSchema, select: false },
    webVersionTransportAcceptedAt: { type: Date, select: false },
    // SES feedback: see recordFeedback
    providerMessageId: { type: String },
    feedback: {
      kind: { type: String, enum: ['bounce', 'complaint'] },
      type: { type: String },
      subType: { type: String },
      feedbackId: { type: String },
      at: { type: Date },
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

// Indexes (trackingToken unique index is defined inline in the schema)
EmailSendAttemptSchema.index({ jobId: 1, status: 1 });
EmailSendAttemptSchema.index({ jobId: 1, isTestEmail: 1 });
EmailSendAttemptSchema.index({ recipientEmail: 1 });
EmailSendAttemptSchema.index({ createdAt: -1 });
EmailSendAttemptSchema.index({ jobId: 1, createdAt: -1 });
// wasSentToUser: the gear promotion recipient check, run on every Gears status load.
EmailSendAttemptSchema.index({ jobId: 1, recipientId: 1 });
// Must stay in sync with the ensure-email-send-attempt-provider-message-id-index migration.
EmailSendAttemptSchema.index(
  { providerMessageId: 1 },
  { name: 'providerMessageId_1', partialFilterExpression: { providerMessageId: { $exists: true } } }
);

// Statuses a sent mail can be in before SES reports on it. Opens and clicks never overwrite feedback.
const DELIVERED_STATUSES = [
  EmailSendStatus.QUEUED,
  EmailSendStatus.SENT,
  EmailSendStatus.DELIVERED,
  EmailSendStatus.OPENED,
  EmailSendStatus.CLICKED,
];
const FEEDBACK_STATUSES = [EmailSendStatus.BOUNCED, EmailSendStatus.COMPLAINED];

/** Sets `status` unless the attempt already carries SES feedback, for the open/click pipeline updates. */
const statusUnlessFeedback = (status: EmailSendStatus) => ({
  $cond: [{ $in: ['$status', FEEDBACK_STATUSES] }, '$status', status],
});

const claimableSendAttempt = (id: string, staleBefore: Date) => ({
  _id: id,
  'sendAccepted.at': { $exists: false },
  $or: [
    { status: EmailSendStatus.PENDING },
    { status: EmailSendStatus.PROCESSING, claimedAt: { $lt: staleBefore } },
    { status: EmailSendStatus.PROCESSING, claimedAt: { $exists: false }, updatedAt: { $lt: staleBefore } },
  ],
});

const SEND_OUTCOME_STATUSES = [
  EmailSendStatus.PENDING,
  EmailSendStatus.PROCESSING,
  EmailSendStatus.QUEUED,
  EmailSendStatus.FAILED,
  EmailSendStatus.CANCELLED,
];

const TRANSPORT_SUCCESS_STATUSES = [
  EmailSendStatus.SENT,
  EmailSendStatus.DELIVERED,
  EmailSendStatus.OPENED,
  EmailSendStatus.CLICKED,
  EmailSendStatus.BOUNCED,
  EmailSendStatus.COMPLAINED,
];

const realDelivery = (jobId: string) => ({
  jobId,
  isTestEmail: { $ne: true },
  status: { $in: EMAIL_STATUSES_THAT_LEFT_THE_TRANSPORT },
});

const publicAttempt = { isTestEmail: { $ne: true }, isStaffOnly: { $ne: true } };
const webVersionAttempt = {
  ...publicAttempt,
  webVersionCandidateId: { $type: 'string' },
} satisfies mongoose.QueryFilter<IEmailSendAttemptDocument>;

export class EmailSendAttemptRepository
  extends BaseRepository<IEmailSendAttemptDocument>
  implements IEmailSendAttemptRepository
{
  constructor(model: IEmailSendAttemptModel) {
    super(model);
  }

  /** Reuses the original attempt on queue redelivery, including its tracking token and send lease. */
  async findOrCreateTestAttempt(
    id: string,
    attempt: Omit<IEmailSendAttemptDocument, 'id' | 'createdAt' | 'updatedAt'> & { testRequestedAt: Date }
  ): Promise<{ id: string }> {
    const now = new Date();
    const doc = await this.model.findOneAndUpdate(
      { _id: id },
      { $setOnInsert: { ...attempt, createdAt: now, updatedAt: now } },
      { upsert: true, returnDocument: 'after', runValidators: true, timestamps: false }
    );
    return { id: doc.id };
  }

  async cancelStaleManualTestBatch(jobId: string, attemptIds: string[]): Promise<void> {
    await this.model.updateMany(
      { _id: { $in: attemptIds }, jobId, testRequestedAt: { $type: 'date' }, status: EmailSendStatus.PENDING },
      { $set: { status: EmailSendStatus.CANCELLED, errorMessage: 'Campaign changed before the test was sent' } },
      { runValidators: true }
    );
  }

  /**
   * Whether any non-test email of the job reached the transport (queued or later, bounces included).
   * Pending, failed and cancelled attempts never left, so a run that delivered nothing does not count.
   */
  async hasDeliveredToRealRecipients(jobId: string): Promise<boolean> {
    return (await this.model.exists(realDelivery(jobId))) !== null;
  }

  /** When the first email hasDeliveredToRealRecipients counts was created; null when it counts none. */
  async firstRealDeliveryAt(jobId: string): Promise<Date | null> {
    const first = await this.model.findOne(realDelivery(jobId), { createdAt: 1 }).sort({ createdAt: 1 }).lean();
    return first?.createdAt ?? null;
  }

  /** Whether any of the jobs has a non-test attempt, whatever its status. */
  async hasRealAttempts(jobIds: readonly string[]): Promise<boolean> {
    if (jobIds.length === 0) return false;
    return (await this.model.exists({ jobId: { $in: jobIds }, isTestEmail: { $ne: true } })) !== null;
  }

  /** In the rewrite transaction, retire test attempts that have not been claimed for delivery. */
  async cancelPendingTests(jobIds: readonly string[]): Promise<boolean> {
    if (jobIds.length === 0) return true;
    const tests = { jobId: { $in: jobIds }, isTestEmail: true };
    // A claimed test may already have reached the mailer. Let the original batch record its outcome.
    if (await this.model.exists({ ...tests, status: EmailSendStatus.PROCESSING })) return false;
    await this.model.updateMany(
      { ...tests, status: EmailSendStatus.PENDING },
      { $set: { status: EmailSendStatus.CANCELLED } },
      { runValidators: true }
    );
    return true;
  }

  /**
   * Whether the job has any real and any test attempt, whatever their status. Stricter than
   * hasDeliveredToRealRecipients: a real run that is pending, failed or cancelled counts too.
   */
  async getRunHistory(jobId: string): Promise<{ hasReal: boolean; hasTest: boolean }> {
    // One at a time: a transaction's session does not support parallel operations.
    const real = await this.model.exists({ jobId, isTestEmail: { $ne: true } });
    const test = await this.model.exists({ jobId, isTestEmail: true });
    return { hasReal: real !== null, hasTest: test !== null };
  }

  /**
   * Whether the job's real (non-test) email reached this signed-in user: left the transport and
   * did not bounce. Gear promotions use it to pay only the campaign's recipients.
   */
  async wasSentToUser(jobId: string, userId: string): Promise<boolean> {
    const sent = await this.model.exists({
      jobId,
      recipientId: userId,
      recipientType: 'user',
      isTestEmail: { $ne: true },
      status: { $in: EMAIL_STATUSES_THAT_LEFT_THE_TRANSPORT.filter(status => status !== EmailSendStatus.BOUNCED) },
    });
    return sent !== null;
  }

  /**
   * Signed-in users the job's real email reached (wasSentToUser's rule): who can earn its gear promotions.
   * Distinct users, since a re-run of a job can write a second attempt for the same person. `staff` is how
   * many of them were sent to an address on one of `staffDomains`.
   */
  async countDeliveredUsers(
    jobId: string,
    staffDomains: readonly string[]
  ): Promise<{ recipients: number; staff: number }> {
    const staffRegex = internalStaffEmailRegex([...staffDomains]);
    const isStaff = staffRegex ? { $regexMatch: { input: '$recipientEmail', regex: staffRegex } } : false;
    const [result] = await this.model.aggregate<{ recipients: number; staff: number }>([
      {
        $match: {
          jobId,
          recipientType: 'user',
          isTestEmail: { $ne: true },
          status: { $in: EMAIL_STATUSES_THAT_LEFT_THE_TRANSPORT.filter(status => status !== EmailSendStatus.BOUNCED) },
        },
      },
      { $group: { _id: '$recipientId', isStaff: { $max: isStaff } } },
      { $group: { _id: null, recipients: { $sum: 1 }, staff: { $sum: { $cond: ['$isStaff', 1, 0] } } } },
    ]);
    return { recipients: result?.recipients ?? 0, staff: result?.staff ?? 0 };
  }

  /** Real recipients of the job who clicked a link matching `linkPattern` at least once. */
  async countClickersOfLink(jobId: string, linkPattern: RegExp): Promise<number> {
    return this.model.countDocuments({ jobId, isTestEmail: { $ne: true }, clickedLinks: linkPattern });
  }

  async findByTrackingToken(token: string): Promise<IEmailSendAttemptDocument | null> {
    const result = await this.model.findOne({ trackingToken: token });
    return result?.toJSON() ?? null;
  }

  async findByJob(
    jobId: string,
    options: {
      page: number;
      limit: number;
      status?: EmailSendStatus;
      search?: string;
      excludeTest?: boolean;
      startDate?: Date;
      endDate?: Date;
    }
  ): Promise<PaginatedResponse<IEmailSendAttemptDocument>> {
    const { page, limit, status, search, excludeTest, startDate, endDate } = options;
    const skip = (page - 1) * limit;

    const query: Record<string, unknown> = { jobId };

    if (status) {
      query.status = status;
    }

    if (excludeTest) {
      query.isTestEmail = { $ne: true };
    }

    if (search) {
      const escapedSearch = escapeRegex(search);
      query.$or = [
        { recipientEmail: { $regex: escapedSearch, $options: 'i' } },
        { renderedSubject: { $regex: escapedSearch, $options: 'i' } },
      ];
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        (query.createdAt as Record<string, unknown>).$gte = startDate;
      }
      if (endDate) {
        // extend to end of day so the full endDate is included
        const endOfDay = new Date(endDate);
        endOfDay.setHours(23, 59, 59, 999);
        // setHours overflows to an Invalid Date when endDate already sits at the top of the
        // representable range, and an Invalid Date casts against the Date-typed `createdAt`
        // and throws. Fall back to the un-extended date: the only day this loses the
        // end-of-day extension on is the last representable one, which no stored document
        // can exceed anyway. Validating the caller's string belongs at the HTTP boundary,
        // not here -- this repository cannot tell a wire value from a computed one.
        (query.createdAt as Record<string, unknown>).$lte = Number.isNaN(endOfDay.getTime()) ? endDate : endOfDay;
      }
    }

    const [attempts, total] = await Promise.all([
      this.model.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      this.model.countDocuments(query),
    ]);

    return {
      data: attempts.map(doc => doc.toJSON()),
      meta: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        total,
      },
    };
  }

  /**
   * PENDING/PROCESSING -> QUEUED once the event bus accepts the mail. Also from CANCELLED: a cancel
   * that lands mid-publish cannot stop mail the bus accepted. Returns false when the email-send worker
   * already wrote its outcome, which can land before this write.
   */
  async markQueued(id: string, updates: { sentAt: Date; retryCount: number }): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        _id: id,
        status: { $in: [EmailSendStatus.PENDING, EmailSendStatus.PROCESSING, EmailSendStatus.CANCELLED] },
      },
      { $set: { status: EmailSendStatus.QUEUED, ...updates } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Writes the transport's result, never downgrading an attempt already SENT or past it
   * (delivered, opened, clicked, bounced, complained). FAILED -> SENT is allowed: a retried send can
   * succeed. CANCELLED is overwritten too: an outcome exists only for a published mail, and a failure
   * left CANCELLED would let a later markQueued turn it into QUEUED. Returns the jobId when the write
   * applied, else null.
   */
  async recordDeliveryOutcome(
    id: string,
    outcome: EmailDeliveryOutcome,
    options?: { retryCount?: number }
  ): Promise<string | null> {
    const retryCount = options?.retryCount;
    if (outcome.ok) {
      const eligible = await this.model.findOne({ _id: id, ...webVersionAttempt }, { jobId: 1 }).lean();
      if (
        eligible &&
        !(await EmailJob.exists({ _id: eligible.jobId, webVersionDeliveredAttemptId: { $exists: true } }))
      ) {
        return this.recordWebVersionDelivery(id, outcome, retryCount);
      }
    }

    const update = outcome.ok
      ? {
          $set: {
            status: EmailSendStatus.SENT,
            sentAt: outcome.at,
            ...(outcome.messageId && { providerMessageId: outcome.messageId }),
            ...(retryCount !== undefined && { retryCount }),
          },
          $unset: { errorMessage: 1 },
        }
      : { $set: { status: EmailSendStatus.FAILED, errorMessage: outcome.error }, $inc: { retryCount: 1 } };
    const result = await this.model.findOneAndUpdate(
      {
        _id: id,
        status: { $in: SEND_OUTCOME_STATUSES },
      },
      update,
      { returnDocument: 'after', projection: { jobId: 1 }, runValidators: true }
    );
    return result?.jobId ?? null;
  }

  /** Commits the attempt's mail-transport success and the matching public snapshot together. */
  private async recordWebVersionDelivery(
    id: string,
    outcome: Extract<EmailDeliveryOutcome, { ok: true }>,
    retryCount?: number
  ): Promise<string | null> {
    return withTransaction(async session => {
      const attempt = await this.model
        .findOne({ _id: id, ...webVersionAttempt, webVersionTransportAcceptedAt: { $exists: false } })
        .select('jobId status sentAt providerMessageId +webVersionCandidateId')
        .session(session)
        .lean();
      if (!attempt?.webVersionCandidateId) return null;

      const canMarkSent = SEND_OUTCOME_STATUSES.includes(attempt.status);
      if (!canMarkSent && !TRANSPORT_SUCCESS_STATUSES.includes(attempt.status)) return null;
      // Opens/clicks and feedback can arrive before the outcome write. Preserve their status.
      const sent = await this.model.updateOne(
        { _id: id, status: attempt.status, webVersionTransportAcceptedAt: { $exists: false } },
        {
          $set: {
            webVersionTransportAcceptedAt: outcome.at,
            ...(canMarkSent && { status: EmailSendStatus.SENT }),
            ...((canMarkSent || !attempt.sentAt) && { sentAt: outcome.at }),
            ...(outcome.messageId && !attempt.providerMessageId && { providerMessageId: outcome.messageId }),
            ...(retryCount !== undefined && { retryCount }),
          },
          ...(canMarkSent && { $unset: { errorMessage: 1 } }),
        },
        { session, runValidators: true }
      );
      if (!sent.matchedCount) return null;

      await this.finalizeWebVersion(attempt.jobId, id, attempt.webVersionCandidateId, session);
      return attempt.jobId;
    });
  }

  private async finalizeWebVersion(
    jobId: string,
    attemptId: string,
    candidateId: string,
    session: mongoose.mongo.ClientSession
  ) {
    const unpublished = { _id: jobId, webVersionDeliveredAttemptId: { $exists: false } };
    if (!(await EmailJob.exists(unpublished).session(session))) return;

    // Old attempts lack a job-owned candidate link. If one already succeeded, keep its
    // unverified snapshot private. Both generations explicitly mark known ineligible rows with null.
    const unboundSuccess = await this.model
      .exists({
        jobId,
        ...publicAttempt,
        webVersionCandidateId: { $exists: false },
        $or: [{ webVersionSourceAttemptId: { $exists: false } }, { webVersionSourceAttemptId: { $type: 'string' } }],
        status: { $in: TRANSPORT_SUCCESS_STATUSES },
      })
      .session(session);
    const candidate = unboundSuccess
      ? null
      : await EmailWebVersionCandidate.findOne({ _id: candidateId, jobId }).select('snapshot').session(session).lean();
    const snapshot = candidate?.snapshot;
    // Null is an immutable unresolved decision, distinct from an unelected snapshot. A later
    // success must not stand in for the first one if its candidate is missing or ambiguous.
    const published = snapshot
      ? { webVersionSnapshot: snapshot, webVersionDeliveredAttemptId: attemptId }
      : { webVersionDeliveredAttemptId: null };
    const result = await EmailJob.updateOne(unpublished, { $set: published }, { session, runValidators: true });
    // Once the decision is immutable, no later outcome can require these provisional inputs.
    if (result.modifiedCount) await EmailWebVersionCandidate.deleteMany({ jobId }, { session });
  }

  /**
   * Records the batch's own give-up. Matches only an attempt still PENDING/PROCESSING: a publish that
   * threw may still have been accepted, and the worker's outcome must win over this write.
   */
  async markSendFailed(id: string, updates: { errorMessage: string; retryCount: number }): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: { $in: [EmailSendStatus.PENDING, EmailSendStatus.PROCESSING] } },
      { $set: { status: EmailSendStatus.FAILED, ...updates } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Claims an attempt for sending: PENDING, or PROCESSING whose lease (claimedAt) predates staleBefore
   * and whose mail was never accepted. A PROCESSING attempt written before leases existed has no
   * claimedAt and is judged by updatedAt. Returns false when another invocation holds a fresh lease
   * or the attempt already moved on.
   */
  async claimForSend(
    id: string,
    options: { now: Date; staleBefore: Date; renderedSubject: string; renderedHtml: string }
  ): Promise<boolean> {
    const { now, staleBefore, renderedSubject, renderedHtml } = options;
    const result = await this.model.updateOne(
      claimableSendAttempt(id, staleBefore),
      { $set: { status: EmailSendStatus.PROCESSING, claimedAt: now, renderedSubject, renderedHtml } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /** Fails invalid mail before publishing, only if this invocation could claim it for sending. */
  async failSendBeforeClaim(id: string, options: { staleBefore: Date; errorMessage: string }): Promise<boolean> {
    const result = await this.model.updateOne(
      claimableSendAttempt(id, options.staleBefore),
      { $set: { status: EmailSendStatus.FAILED, errorMessage: options.errorMessage } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  /**
   * Records that the mailer accepted the mail while the attempt is still PROCESSING, so a later batch
   * finishes the status write instead of sending again.
   */
  async markSendAccepted(id: string, accepted: { at: Date; queued: boolean }): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, status: EmailSendStatus.PROCESSING },
      { $set: { sendAccepted: accepted } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  async markOpened(trackingToken: string): Promise<IEmailSendAttemptDocument | null> {
    const result = await this.model.findOneAndUpdate(
      {
        trackingToken,
        openedAt: { $exists: false }, // Only mark opened if not already opened
      },
      [{ $set: { openedAt: '$$NOW', status: statusUnlessFeedback(EmailSendStatus.OPENED) } }],
      { returnDocument: 'after', updatePipeline: true }
    );
    return result?.toJSON() ?? null;
  }

  async recordClick(trackingToken: string, link: string): Promise<IEmailSendAttemptDocument | null> {
    const result = await this.model.findOneAndUpdate(
      { trackingToken },
      [
        {
          $set: {
            clickedAt: '$$NOW',
            status: statusUnlessFeedback(EmailSendStatus.CLICKED),
            clickedLinks: { $setUnion: [{ $ifNull: ['$clickedLinks', []] }, [link]] },
          },
        },
      ],
      { returnDocument: 'after', updatePipeline: true }
    );
    return result?.toJSON() ?? null;
  }

  /**
   * Records SES feedback on the attempt sent as `providerMessageId`. With `status`, moves a delivered
   * attempt to BOUNCED or COMPLAINED; without it (a transient bounce) only the feedback is kept. An
   * attempt already BOUNCED or COMPLAINED is final, so later feedback never overwrites it. Matching on
   * the feedbackId makes a redelivered event a no-op that still reports the attempt's job
   * (`applied: false`), so a caller whose follow-up work failed after the write can redo it on retry.
   * Returns null when no attempt was sent as `providerMessageId`, or it carries other feedback.
   */
  async recordFeedback(
    providerMessageId: string,
    feedback: EmailSendFeedback,
    status?: EmailSendStatus.BOUNCED | EmailSendStatus.COMPLAINED
  ): Promise<{ jobId: string; applied: boolean } | null> {
    const result = await this.model.findOneAndUpdate(
      {
        providerMessageId,
        status: { $in: DELIVERED_STATUSES },
        'feedback.feedbackId': { $ne: feedback.feedbackId },
      },
      { $set: { feedback, ...(status && { status }) } },
      { returnDocument: 'after', projection: { jobId: 1 }, runValidators: true }
    );
    if (result) return { jobId: result.jobId, applied: true };
    const recorded = await this.model
      .findOne({ providerMessageId, 'feedback.feedbackId': feedback.feedbackId }, { jobId: 1 })
      .lean();
    return recorded ? { jobId: recorded.jobId, applied: false } : null;
  }

  /**
   * Get aggregated summary of send attempts for a job
   * Uses aggregation pipeline for efficiency with large datasets
   */
  async getJobSummary(jobId: string): Promise<{
    total: number;
    pending: number;
    processing: number;
    sent: number;
    failed: number;
    cancelled: number;
    bounced: number;
    complained: number;
    testEmails: {
      total: number;
      pending: number;
      processing: number;
      sent: number;
      failed: number;
      cancelled: number;
      bounced: number;
      complained: number;
    };
  }> {
    const pipeline = [
      { $match: { jobId } },
      {
        $facet: {
          overall: [
            {
              $group: {
                _id: '$status',
                count: { $sum: 1 },
              },
            },
          ],
          testEmails: [
            { $match: { isTestEmail: true } },
            {
              $group: {
                _id: '$status',
                count: { $sum: 1 },
              },
            },
          ],
        },
      },
    ];

    const [result] = await this.model.aggregate(pipeline);

    const statusCounts = {
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      cancelled: 0,
      bounced: 0,
      complained: 0,
    };

    const testStatusCounts = {
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      cancelled: 0,
      bounced: 0,
      complained: 0,
    };

    // Map status counts
    for (const item of result?.overall || []) {
      const status = item._id as string;
      if (status === EmailSendStatus.PENDING) statusCounts.pending = item.count;
      else if (status === EmailSendStatus.PROCESSING) statusCounts.processing = item.count;
      else if (status === EmailSendStatus.SENT || status === EmailSendStatus.DELIVERED) statusCounts.sent += item.count;
      else if (status === EmailSendStatus.QUEUED) statusCounts.sent += item.count;
      else if (status === EmailSendStatus.OPENED || status === EmailSendStatus.CLICKED) statusCounts.sent += item.count;
      else if (status === EmailSendStatus.COMPLAINED) {
        statusCounts.sent += item.count;
        statusCounts.complained = item.count;
      } else if (status === EmailSendStatus.BOUNCED) {
        statusCounts.failed += item.count;
        statusCounts.bounced = item.count;
      } else if (status === EmailSendStatus.FAILED) statusCounts.failed += item.count;
      else if (status === EmailSendStatus.CANCELLED) statusCounts.cancelled = item.count;
    }

    // Map test email status counts
    for (const item of result?.testEmails || []) {
      const status = item._id as string;
      if (status === EmailSendStatus.PENDING) testStatusCounts.pending = item.count;
      else if (status === EmailSendStatus.PROCESSING) testStatusCounts.processing = item.count;
      else if (status === EmailSendStatus.SENT || status === EmailSendStatus.DELIVERED)
        testStatusCounts.sent += item.count;
      else if (status === EmailSendStatus.QUEUED) testStatusCounts.sent += item.count;
      else if (status === EmailSendStatus.OPENED || status === EmailSendStatus.CLICKED)
        testStatusCounts.sent += item.count;
      else if (status === EmailSendStatus.COMPLAINED) {
        testStatusCounts.sent += item.count;
        testStatusCounts.complained = item.count;
      } else if (status === EmailSendStatus.BOUNCED) {
        testStatusCounts.failed += item.count;
        testStatusCounts.bounced = item.count;
      } else if (status === EmailSendStatus.FAILED) testStatusCounts.failed += item.count;
      else if (status === EmailSendStatus.CANCELLED) testStatusCounts.cancelled = item.count;
    }

    const total =
      statusCounts.pending + statusCounts.processing + statusCounts.sent + statusCounts.failed + statusCounts.cancelled;
    const testTotal =
      testStatusCounts.pending +
      testStatusCounts.processing +
      testStatusCounts.sent +
      testStatusCounts.failed +
      testStatusCounts.cancelled;

    return {
      total,
      ...statusCounts,
      testEmails: {
        total: testTotal,
        ...testStatusCounts,
      },
    };
  }

  /**
   * Cancel pending/processing attempts for a job
   * @param jobId - The job ID
   * @param recipientIds - Optional list of recipient IDs to cancel (if not provided, cancels all)
   * @returns Number of attempts cancelled
   */
  async cancelPendingAttempts(jobId: string, recipientIds?: string[]): Promise<number> {
    const query: Record<string, unknown> = {
      jobId,
      status: { $in: [EmailSendStatus.PENDING, EmailSendStatus.PROCESSING] },
    };

    if (recipientIds && recipientIds.length > 0) {
      query.recipientId = { $in: recipientIds };
    }

    const result = await this.model.updateMany(query, {
      $set: { status: EmailSendStatus.CANCELLED },
    });

    return result.modifiedCount;
  }

  /**
   * Get send status for specific recipients in a job
   * @param jobId - The job ID
   * @param recipientIds - List of recipient IDs to check
   * @returns Map of recipientId to send count and last sent date
   */
  async getRecipientSendStatus(
    jobId: string,
    recipientIds: string[]
  ): Promise<Map<string, { sendCount: number; lastSentAt?: Date }>> {
    if (recipientIds.length === 0) {
      return new Map();
    }

    const sendAttempts = await this.model.aggregate([
      {
        $match: {
          jobId,
          recipientId: { $in: recipientIds },
        },
      },
      {
        $group: {
          _id: '$recipientId',
          sendCount: { $sum: 1 },
          lastSentAt: { $max: '$sentAt' },
        },
      },
    ]);

    const result = new Map<string, { sendCount: number; lastSentAt?: Date }>();
    for (const attempt of sendAttempts) {
      result.set(attempt._id, {
        sendCount: attempt.sendCount,
        lastSentAt: attempt.lastSentAt,
      });
    }

    return result;
  }
}

export const EmailSendAttempt =
  (mongoose.models.EmailSendAttempt as unknown as IEmailSendAttemptModel) ??
  model<IEmailSendAttemptDocument, IEmailSendAttemptModel>('EmailSendAttempt', EmailSendAttemptSchema);

export const emailSendAttemptRepository = new EmailSendAttemptRepository(EmailSendAttempt);

export default EmailSendAttempt;
