import '../../registerMongoosePlugins';
import mongoose, { Schema, type QueryFilter } from 'mongoose';
import type {
  SignupDomainHoldAssessment,
  SignupDomainHoldAutoPolicy,
  SignupDomainHoldReasonFilter,
  SignupDomainHoldStatusFilter,
  SignupDomainReview,
  SignupObservation,
  SignupProtectionRepository,
} from '@bike4mind/common';
import {
  emailDomainCandidates,
  SIGNUP_DOMAIN_HOLD_ASSESSMENT_FAILURES,
  SIGNUP_DOMAIN_HOLD_AUTO_POLICIES,
  SIGNUP_DOMAIN_HOLD_JUDGMENTS,
  SIGNUP_DOMAIN_HOLD_REASON_FILTERS,
  SIGNUP_DOMAIN_HOLD_STATUS_FILTERS,
  YOUNG_DOMAIN_HOLD_REASON_PREFIX,
} from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { PartnerSignupRule } from './PartnerSignupRuleModel';
import { disposableDomainRepository } from './DisposableDomainModel';

const observationSchema = new Schema<SignupObservation>({
  userId: { type: String, required: true, unique: true },
  email: { type: String, required: true },
  domain: { type: String, required: true },
  verifiedAt: { type: Date, required: true },
});
observationSchema.index({ domain: 1, verifiedAt: -1 });
observationSchema.index({ verifiedAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

const reviewSchema = new Schema<SignupDomainReview>({
  domain: { type: String, required: true, unique: true },
  status: { type: String, enum: ['held_pending_review', 'blocked', 'released'], required: true },
  reason: { type: String, required: true },
  triggeredAt: { type: Date, required: true },
  cohortUserIds: { type: [String], default: [] },
  sampleEmails: { type: [String], default: [] },
  signupCount: { type: Number, required: true },
  reviewedBy: String,
  reviewedAt: Date,
  autoDecision: {
    type: new Schema(
      {
        policy: { type: String, enum: SIGNUP_DOMAIN_HOLD_AUTO_POLICIES, required: true },
        decidedAt: { type: Date, required: true },
      },
      { _id: false }
    ),
    default: undefined,
  },
  // Flat storage for the discriminated union signupDomainHoldAssessmentSchema (common); `outcome`
  // says which of the optional fields are set.
  assessment: {
    type: new Schema(
      {
        outcome: { type: String, enum: ['judged', 'failed'], required: true },
        policyVersion: { type: Number, required: true },
        judgment: { type: String, enum: SIGNUP_DOMAIN_HOLD_JUDGMENTS },
        confidence: Number,
        failure: { type: String, enum: SIGNUP_DOMAIN_HOLD_ASSESSMENT_FAILURES },
        attempts: Number,
        model: { type: String, required: true },
        assessedAt: { type: Date, required: true },
      },
      { _id: false }
    ),
    default: undefined,
  },
  domainRegisteredAt: Date,
  domainAgeCheckedAt: Date,
  domainAgedAt: Date,
});
reviewSchema.index({ triggeredAt: -1 });
reviewSchema.index({ status: 1, reason: 1, triggeredAt: 1 });

export const SignupObservationModel: mongoose.Model<SignupObservation> =
  (mongoose.models.SignupObservation as mongoose.Model<SignupObservation>) ??
  mongoose.model('SignupObservation', observationSchema);
export const SignupDomainReviewModel: mongoose.Model<SignupDomainReview> =
  (mongoose.models.SignupDomainReview as mongoose.Model<SignupDomainReview>) ??
  mongoose.model('SignupDomainReview', reviewSchema);

const isDuplicate = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

export const signupProtectionRepository: SignupProtectionRepository = {
  async observe(signup) {
    try {
      await SignupObservationModel.updateOne({ userId: signup.userId }, { $setOnInsert: signup }, { upsert: true });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }
  },
  async recent(domain, since) {
    return SignupObservationModel.find({ domain, verifiedAt: { $gte: since } })
      .sort({ verifiedAt: -1, userId: -1 })
      .limit(1000)
      .lean();
  },
  async reholdWatched(review) {
    const { cohortUserIds, ...rest } = review;
    const result = await SignupDomainReviewModel.updateOne(
      { domain: review.domain, status: 'released', 'autoDecision.policy': 'advisory-decision' },
      // The old verdict goes too: it judged the released cohort, not this burst, and would read as a fresh one.
      {
        $set: rest,
        $addToSet: { cohortUserIds: { $each: cohortUserIds ?? [] } },
        $unset: { autoDecision: 1, reviewedAt: 1, reviewedBy: 1, assessment: 1 },
      }
    );
    return result.modifiedCount === 1;
  },
  async findReview(domain) {
    return SignupDomainReviewModel.findOne({ domain }).lean();
  },
  async createHold(review) {
    try {
      const result = await SignupDomainReviewModel.updateOne(
        { domain: review.domain },
        { $setOnInsert: review },
        { upsert: true }
      );
      return result.upsertedCount === 1;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  },
  async isOrganizationDomain(email) {
    return !!(await PartnerSignupRule.exists({
      domain: { $in: emailDomainCandidates(email) },
      enabled: true,
      organizationId: { $type: 'string', $ne: '' },
    }));
  },
  disposableSources: disposableDomainRepository.disposableSources,
  findDomainIntel: disposableDomainRepository.findDomainIntel,
  saveDomainIntel: disposableDomainRepository.saveDomainIntel,
};

export type SignupDomainHoldListFilter = {
  status: SignupDomainHoldStatusFilter;
  reason?: SignupDomainHoldReasonFilter;
  /** Settled (blocked/released) holds decided before this are left out; absent includes them all. */
  settledSince?: Date;
};

const prefixRegex = (prefix: string) => ({ $regex: `^${escapeRegex(prefix)}` });

/**
 * A pending hold always shows: it still needs a decision. A settled one is only hidden, never
 * deleted, since a released row keeps its domain exempt and a blocked row keeps withholding credits.
 */
const holdListQuery = ({
  status,
  reason,
  settledSince,
}: SignupDomainHoldListFilter): QueryFilter<SignupDomainReview> => {
  const reasonQuery = reason ? { reason: prefixRegex(SIGNUP_DOMAIN_HOLD_REASON_FILTERS[reason]) } : {};
  const decidedRecently = settledSince
    ? {
        $or: [
          { reviewedAt: { $gte: settledSince } },
          { reviewedAt: { $exists: false }, triggeredAt: { $gte: settledSince } },
        ],
      }
    : {};
  switch (status) {
    case 'pending':
      return { status: 'held_pending_review', ...reasonQuery };
    case 'blocked':
    case 'released':
      return { status, ...reasonQuery, ...decidedRecently };
    case 'all':
      return settledSince
        ? {
            ...reasonQuery,
            $or: [{ status: 'held_pending_review' }, { status: { $in: ['blocked', 'released'] }, ...decidedRecently }],
          }
        : reasonQuery;
  }
};

/** The admin Signup Domain Holds list (apps/client/pages/api/admin/signup-domain-holds.ts). */
export const signupDomainHoldListRepository = {
  /** Newest first. */
  async list(filter: SignupDomainHoldListFilter, page: number, limit: number): Promise<SignupDomainReview[]> {
    return SignupDomainReviewModel.find(holdListQuery(filter))
      .sort({ triggeredAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
  },
  /** Holds still waiting for a decision (the `pending` view); `limit` stops counting there. */
  async countPending(options: { limit?: number } = {}): Promise<number> {
    return SignupDomainReviewModel.countDocuments(holdListQuery({ status: 'pending' }), {
      limit: options.limit,
    }).exec();
  },
  async oldestPendingAt(): Promise<Date | null> {
    const row = await SignupDomainReviewModel.findOne(holdListQuery({ status: 'pending' }))
      .sort({ triggeredAt: 1 })
      .select({ triggeredAt: 1 })
      .maxTimeMS(2000)
      .lean();
    return row?.triggeredAt ?? null;
  },
  /** Rows per status view under the same reason filter and visibility window. */
  async countByStatus(
    filter: Omit<SignupDomainHoldListFilter, 'status'>
  ): Promise<Record<SignupDomainHoldStatusFilter, number>> {
    const counts = await Promise.all(
      SIGNUP_DOMAIN_HOLD_STATUS_FILTERS.map(status =>
        SignupDomainReviewModel.countDocuments(holdListQuery({ ...filter, status }))
      )
    );
    return Object.fromEntries(
      SIGNUP_DOMAIN_HOLD_STATUS_FILTERS.map((status, index) => [status, counts[index]])
    ) as Record<SignupDomainHoldStatusFilter, number>;
  },
};

/** Holds an admin confirmed blocked on review; an automated confirmation (autoDecision set) never counts. */
const ADMIN_BLOCKED = {
  status: 'blocked',
  reviewedBy: { $type: 'string', $ne: '' },
  autoDecision: { $exists: false },
} as const;

/** Hold decisions: an admin's, and the automated triage's (apps/workers/src/cron/signupDomainHoldTriage.ts). */
export const signupDomainReviewRepository = {
  /**
   * The first of `candidates` (most specific first, as emailDomainCandidates lists them) that an
   * admin blocked. Null when none.
   */
  async findAdminBlockedDomain(candidates: readonly string[]): Promise<string | null> {
    if (candidates.length === 0) return null;
    const rows = await SignupDomainReviewModel.find({
      domain: { $in: [...candidates] },
      ...ADMIN_BLOCKED,
    })
      .select('domain')
      .lean();
    const blocked = new Set(rows.map(row => row.domain));
    return candidates.find(candidate => blocked.has(candidate)) ?? null;
  },
  /** Which of `domains` an admin blocked. Exact match on the hold's registrable domain. */
  async findAdminBlockedDomains(domains: readonly string[]): Promise<Set<string>> {
    if (domains.length === 0) return new Set();
    const rows = await SignupDomainReviewModel.find({ domain: { $in: [...domains] }, ...ADMIN_BLOCKED })
      .select('domain')
      .maxTimeMS(20_000)
      .lean();
    return new Set(rows.map(row => row.domain));
  },
  /** Which of `domains` an automated policy blocked and no admin has decided since. */
  async findAutoBlockedDomains(domains: readonly string[]): Promise<Set<string>> {
    if (domains.length === 0) return new Set();
    const rows = await SignupDomainReviewModel.find({
      domain: { $in: [...domains] },
      status: 'blocked',
      autoDecision: { $exists: true },
    })
      .select('domain')
      .maxTimeMS(20_000)
      .lean();
    return new Set(rows.map(row => row.domain));
  },
  /**
   * Settles a hold as an admin and clears any automated marker, so it counts as an admin decision. Matches
   * pending and automated holds; an admin's own release is final, and an admin's own block can only be released.
   * Returns the hold as it was before, or null when nothing matched.
   */
  async decideAsAdmin(
    domain: string,
    status: 'blocked' | 'released',
    adminId: string,
    decidedAt: Date
  ): Promise<SignupDomainReview | null> {
    const adminBlockIsOpen = status === 'released';
    return SignupDomainReviewModel.findOneAndUpdate(
      {
        domain,
        $or: [
          { status: 'held_pending_review' },
          { status: 'blocked', ...(adminBlockIsOpen ? {} : { autoDecision: { $exists: true } }) },
          { status: 'released', autoDecision: { $exists: true } },
        ],
      },
      { $set: { status, reviewedBy: adminId, reviewedAt: decidedAt }, $unset: { autoDecision: 1 } },
      { returnDocument: 'before', runValidators: true }
    ).lean();
  },
  /** Oldest first, so a backlog drains in order across runs. */
  async listPending(reason: string, limit: number): Promise<SignupDomainReview[]> {
    return SignupDomainReviewModel.find({ status: 'held_pending_review', reason })
      .sort({ triggeredAt: 1, _id: 1 })
      .limit(limit)
      .lean();
  },
  /**
   * Moves a still-pending hold to `blocked` on behalf of an automated policy. False when an admin
   * (or another run) decided it first, so a concurrent admin decision always wins.
   */
  async autoConfirm(
    domain: string,
    reason: string,
    policy: SignupDomainHoldAutoPolicy,
    decidedAt: Date
  ): Promise<boolean> {
    const result = await SignupDomainReviewModel.updateOne(
      { domain, reason, status: 'held_pending_review' },
      {
        $set: { status: 'blocked', reviewedAt: decidedAt, autoDecision: { policy, decidedAt } },
        $unset: { reviewedBy: 1 },
      }
    );
    return result.modifiedCount === 1;
  },
  /**
   * Moves a still-pending hold to `released` on behalf of an automated policy; paying out the held
   * credits is the caller's next step. `paidUserIds` join the cohort, which is what the watch on an
   * automatically released domain pays (signupProtection.ts). False when an admin (or another run) decided it first.
   */
  async autoRelease(
    domain: string,
    reason: string,
    policy: SignupDomainHoldAutoPolicy,
    decidedAt: Date,
    paidUserIds: string[]
  ): Promise<boolean> {
    const result = await SignupDomainReviewModel.updateOne(
      { domain, reason, status: 'held_pending_review' },
      {
        $set: { status: 'released', reviewedAt: decidedAt, autoDecision: { policy, decidedAt } },
        $addToSet: { cohortUserIds: { $each: paidUserIds } },
        $unset: { reviewedBy: 1 },
      }
    );
    return result.modifiedCount === 1;
  },
  /**
   * Pending holds whose reason starts with `reasonPrefix` and that need an advisory assessment: never
   * assessed, assessed under another policy version, or failed fewer than `maxAttempts` times with
   * the last attempt at or before `retryBefore`. Oldest first.
   */
  async listPendingForAssessment(
    reasonPrefix: string,
    { policyVersion, maxAttempts, retryBefore }: { policyVersion: number; maxAttempts: number; retryBefore: Date },
    limit: number
  ): Promise<SignupDomainReview[]> {
    return SignupDomainReviewModel.find({
      status: 'held_pending_review',
      reason: { $regex: `^${escapeRegex(reasonPrefix)}` },
      $or: [
        { assessment: { $exists: false } },
        { 'assessment.policyVersion': { $ne: policyVersion } },
        {
          'assessment.outcome': 'failed',
          'assessment.attempts': { $lt: maxAttempts },
          'assessment.assessedAt': { $lte: retryBefore },
        },
      ],
    })
      .sort({ triggeredAt: 1, _id: 1 })
      .limit(limit)
      .lean();
  },
  /** Stores an advisory verdict on a still-pending hold. False when the hold was decided first. */
  async recordAssessment(domain: string, assessment: SignupDomainHoldAssessment): Promise<boolean> {
    const result = await SignupDomainReviewModel.updateOne(
      { domain, status: 'held_pending_review' },
      { $set: { assessment } }
    );
    return result.modifiedCount === 1;
  },
  /**
   * Pending young-domain holds the age recheck has no registration date for yet, never looked up or
   * last looked up at or before `retryBefore`. Oldest first.
   */
  async listForAgeRecheck(retryBefore: Date, limit: number): Promise<SignupDomainReview[]> {
    return SignupDomainReviewModel.find({
      status: 'held_pending_review',
      reason: prefixRegex(YOUNG_DOMAIN_HOLD_REASON_PREFIX),
      domainAgedAt: { $exists: false },
      domainRegisteredAt: { $exists: false },
      $or: [{ domainAgeCheckedAt: { $exists: false } }, { domainAgeCheckedAt: { $lte: retryBefore } }],
    })
      .sort({ triggeredAt: 1, _id: 1 })
      .limit(limit)
      .lean();
  },
  /** Stores the recheck's lookup on a still-pending hold; `registeredAt` is absent when RDAP did not answer. */
  async recordDomainAgeCheck(domain: string, checkedAt: Date, registeredAt?: Date): Promise<boolean> {
    const result = await SignupDomainReviewModel.updateOne(
      { domain, status: 'held_pending_review' },
      { $set: { domainAgeCheckedAt: checkedAt, ...(registeredAt ? { domainRegisteredAt: registeredAt } : {}) } }
    );
    return result.modifiedCount === 1;
  },
  /**
   * Marks pending young-domain holds whose domain was registered at or before `registeredBefore` as
   * aged. Clears the hint on holds no longer past the cutoff. The status is left alone.
   * Returns how many were marked.
   */
  async markAgedDomains(registeredBefore: Date, agedAt: Date): Promise<number> {
    await SignupDomainReviewModel.updateMany(
      {
        status: 'held_pending_review',
        reason: prefixRegex(YOUNG_DOMAIN_HOLD_REASON_PREFIX),
        domainAgedAt: { $exists: true },
        domainRegisteredAt: { $gt: registeredBefore },
      },
      { $unset: { domainAgedAt: '' } }
    );
    const result = await SignupDomainReviewModel.updateMany(
      {
        status: 'held_pending_review',
        reason: prefixRegex(YOUNG_DOMAIN_HOLD_REASON_PREFIX),
        domainAgedAt: { $exists: false },
        domainRegisteredAt: { $lte: registeredBefore },
      },
      { $set: { domainAgedAt: agedAt } }
    );
    return result.modifiedCount;
  },
};
