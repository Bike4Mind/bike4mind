import '../../../registerMongoosePlugins';
import mongoose, { Document, Model, model, Schema, Types } from 'mongoose';
import { createHash } from 'node:crypto';
import {
  accountCampaignGroupSchema,
  accountCampaignSignals,
  accountCampaignSummary,
  withoutCampaignMember,
  CONFIRMED_STILL_ACTIVE_WINDOW_DAYS,
  type ConfirmedStillActive,
  SHADOW_DETECTION_ACTIONS,
  SHADOW_DETECTION_PAYMENT_KINDS,
  SHADOW_DETECTION_PAYMENT_OUTCOMES,
  type AccountCampaignGroup,
  completionSequenceEvidenceSchema,
  completionSynchronyEvidenceSchema,
  detectionDirectAccounts,
  isSameAccountGroup,
  type CompletionSynchronyEvidence,
  REVIEW_ONLY_COMPLETION_DETECTORS,
  MEASURED_NO_ACTION_SHADOW_DETECTORS,
  isReviewOnlyCompletionDetector,
  type CompletionSequenceEvidence,
  SHADOW_DETECTION_VERDICTS,
  SHADOW_DETECTORS,
  SHADOW_DETECTION_BURST_PEER_LIMIT,
  type ShadowDetectionAccount,
  type ShadowDetectionReviewer,
  type ShadowDetectionAction,
  type ShadowDetectionBurstPeers,
  type ShadowDetectionItem,
  type ShadowDetectionNetwork,
  type ShadowDetectionPayment,
  type ShadowDetectionSignal,
  type ShadowDetectionSummaryRow,
  type ShadowDetectionVerdict,
  type ShadowDetectionVerdictEntry,
  type ShadowDetectionVerdictSource,
  type ShadowDetector,
  SHADOW_DETECTION_AUTOMATION_REVIEWER_ID,
  SHADOW_DETECTION_VERDICT_SOURCES,
  isAbuseSuspensionCategory,
  isAbuseSuspensionReason,
} from '@bike4mind/common';
import { User, userRepository } from '../../auth/UserModel';
import { userApiKeyRepository } from '../../auth/UserApiKeyModel';
import { AdminAuditLogModel } from '../admin/AdminAuditLogModel';
import { detectionKeepActiveRepository, type DetectionKeepActiveDocument } from './DetectionKeepActiveModel';

/**
 * What an abuse detector would have done, recorded without acting (contract and rationale in
 * b4m-core/common/src/schemas/shadowDetection.ts). Admins grade each record; verdicts append, so a
 * correction never rewrites the history the precision numbers were taken from.
 */
export interface IShadowDetectionDocument extends Document {
  detector: ShadowDetector;
  policyVersion: number;
  wouldAction: ShadowDetectionAction;
  summary: string;
  userIds: string[];
  network: ShadowDetectionNetwork | null;
  signals: ShadowDetectionSignal[];
  windowMinutes: number | null;
  group: AccountCampaignGroup | null;
  completionSequence?: CompletionSequenceEvidence;
  completionSynchrony?: CompletionSynchronyEvidence;
  payment: ShadowDetectionPayment | null;
  detectedAt: Date;
  verdict: ShadowDetectionVerdict | null;
  verdicts: ShadowDetectionVerdictEntry[];
  revision: number;
  /** Internal claim-creation fence; not a detection revision or an API field. */
  holdClaimVersion?: number;
  createdAt: Date;
  updatedAt: Date;
}

const RETENTION_SECONDS = 365 * 24 * 60 * 60;

const NetworkSchema = new Schema<ShadowDetectionNetwork>(
  {
    ip: { type: String, default: null },
    asn: { type: Number, default: null },
    asnOrg: { type: String, default: null },
    country: { type: String, default: null },
    hosting: { type: Boolean, default: null },
  },
  { _id: false }
);

const SignalSchema = new Schema<ShadowDetectionSignal>(
  {
    key: { type: String, required: true },
    label: { type: String, required: true },
    observed: { type: Number, default: null },
    threshold: { type: Number, default: null },
  },
  { _id: false }
);

const PaymentSchema = new Schema<ShadowDetectionPayment>(
  {
    paymentIntentId: { type: String, required: true },
    chargeId: { type: String, default: null },
    kind: { type: String, enum: SHADOW_DETECTION_PAYMENT_KINDS, required: true },
    outcome: { type: String, enum: SHADOW_DETECTION_PAYMENT_OUTCOMES, required: true },
    amount: { type: Number, default: null },
    currency: { type: String, default: null },
    riskLevel: { type: String, default: null },
    livemode: { type: Boolean, required: true },
  },
  { _id: false }
);

const VerdictEntrySchema = new Schema<ShadowDetectionVerdictEntry>(
  {
    verdict: { type: String, enum: SHADOW_DETECTION_VERDICTS, required: true },
    reason: { type: String, required: true },
    reviewerId: { type: String, required: true },
    reviewedAt: { type: Date, required: true },
    source: { type: String, enum: SHADOW_DETECTION_VERDICT_SOURCES },
    accountId: { type: String },
    batchId: { type: String },
  },
  { _id: false }
);

export const ShadowDetectionSchema: Schema<IShadowDetectionDocument> = new Schema<IShadowDetectionDocument>(
  {
    detector: { type: String, enum: SHADOW_DETECTORS, required: true },
    policyVersion: { type: Number, required: true },
    wouldAction: { type: String, enum: SHADOW_DETECTION_ACTIONS, required: true },
    summary: { type: String, required: true },
    userIds: { type: [String], default: [] },
    network: { type: NetworkSchema, default: null },
    signals: { type: [SignalSchema], default: [] },
    windowMinutes: { type: Number, default: null },
    // Validated against accountCampaignGroupSchema on write (recordCampaignGroup); Mixed because the
    // nested evidence lists are read whole and never queried field by field.
    group: { type: Schema.Types.Mixed, default: null },
    completionSequence: { type: Schema.Types.Mixed, default: undefined },
    completionSynchrony: { type: Schema.Types.Mixed, default: undefined },
    payment: { type: PaymentSchema, default: null },
    detectedAt: { type: Date, required: true },
    verdict: { type: String, enum: [...SHADOW_DETECTION_VERDICTS, null], default: null },
    verdicts: { type: [VerdictEntrySchema], default: [] },
    revision: { type: Number, default: 0 },
    holdClaimVersion: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false, collection: 'ShadowDetection' }
);

// Retention: the record carries a raw IP, so it does not outlive a year. The unfiltered newest-first
// list ({ detectedAt: -1, _id: -1 }) gets no index of its own: volume is low, and the sort is cheap.
ShadowDetectionSchema.index({ detectedAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });
ShadowDetectionSchema.index({ detector: 1, verdict: 1, detectedAt: -1 });
ShadowDetectionSchema.index({ userIds: 1 });

export const ShadowDetectionModel: Model<IShadowDetectionDocument> =
  (mongoose.models.ShadowDetection as unknown as Model<IShadowDetectionDocument>) ??
  model<IShadowDetectionDocument>('ShadowDetection', ShadowDetectionSchema);

export type RecordShadowDetectionInput = Omit<ShadowDetectionItem, 'id' | 'verdict' | 'verdicts' | 'revision'>;

export type RecordCampaignGroupResult = 'created' | 'updated' | 'unchanged' | 'skipped';

/** An open campaign record stops absorbing re-observations once it has not been seen for this long. */
const CAMPAIGN_REOPEN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const directUserIds = (group: AccountCampaignGroup) =>
  group.members.filter(member => member.membership === 'direct').map(member => member.userId);

/** Recent records sharing a direct member that one sweep's group is matched against. */
const CAMPAIGN_MATCH_CANDIDATES = 20;

/** Detectors that link the accounts a record names to other accounts; accountCampaign is matched on direct members. */
const ACCOUNT_LINK_DETECTORS: ShadowDetector[] = [
  'signupNetworkBurst',
  'signupIpLinkedToBlocked',
  'deviceLinkedToBlocked',
];

/** Under the sidebar badge's own build timeout (packages/server-utils/src/admin/actionCounts.ts). */
const STILL_ACTIVE_MAX_TIME_MS = 5_000;
const MULTI_ACCOUNT_CASES_MAX_TIME_MS = 5_000;

// Matches the automation grader time budget (apps/workers/src/security/shadowDetectionAutoGrade.ts).
const FLAGGED_BY_OTHERS_MAX_TIME_MS = 20_000;

/**
 * The record a re-observed group continues: the one sharing the most direct members, provided the
 * two are the same group (isSameAccountGroup). Two clusters that meet at one account, or a
 * group that drifted to new accounts, get records of their own. Candidates come newest first, so a tie
 * goes to the newest.
 */
function matchingCampaignRecord(candidates: LeanShadowDetection[], direct: string[]): LeanShadowDetection | null {
  const directSet = new Set(direct);
  let best: { record: LeanShadowDetection; overlap: number } | null = null;
  for (const record of candidates) {
    if (!record.group) continue;
    const recordDirect = directUserIds(record.group);
    const overlap = recordDirect.filter(userId => directSet.has(userId)).length;
    const continues = isSameAccountGroup(overlap, direct.length, recordDirect.length);
    if (continues && overlap > (best?.overlap ?? 0)) best = { record, overlap };
  }
  return best?.record ?? null;
}

/** Bounds removeUser's re-read when sweeps keep rewriting the same record under it. */
const REMOVE_USER_ATTEMPTS = 3;

/**
 * The group without members whose account has been deleted since the sweep scanned it, or null once
 * too few direct members are left. Deletion purges the account from stored records, so a sweep write
 * that lands after the purge must not put it back.
 */
async function withoutDeletedMembers(group: AccountCampaignGroup): Promise<AccountCampaignGroup | null> {
  const deleted = await User.find(
    { _id: { $in: group.members.map(member => member.userId) }, deletedAt: { $ne: null } },
    { _id: 1 }
  )
    .lean<{ _id: Types.ObjectId }[]>()
    .exec();
  let live: AccountCampaignGroup | null = group;
  for (const { _id } of deleted) live = live && withoutCampaignMember(live, _id.toString());
  return live;
}

const sameMembers = (left: AccountCampaignGroup, right: AccountCampaignGroup) => {
  const key = (group: AccountCampaignGroup) =>
    group.members
      .map(member => `${member.userId}:${member.membership}`)
      .sort()
      .join();
  return key(left) === key(right);
};

export type AddShadowDetectionVerdictResult =
  | { status: 'updated'; item: ShadowDetectionItem }
  | { status: 'conflict'; item: ShadowDetectionItem }
  | { status: 'not_found' };

type LeanShadowDetection = Omit<IShadowDetectionDocument, keyof Document> & { _id: Types.ObjectId };

/**
 * Matches a record carrying a verdict graded on the Detections page. Entries from before `source`
 * existed were all such reviews.
 */
const HAS_REVIEW_VERDICT = {
  verdicts: { $elemMatch: { $or: [{ source: 'review' }, { source: { $exists: false } }] } },
};

/** True on a record whose latest verdict entry has this source (aggregation expression). */
const latestVerdictIsFrom = (source: ShadowDetectionVerdictSource) => ({
  $let: {
    vars: { last: { $arrayElemAt: [{ $ifNull: ['$verdicts', []] }, -1] } },
    in: { $eq: ['$$last.source', source] },
  },
});
const LATEST_VERDICT_IS_AUTOMATION = latestVerdictIsFrom('automation');

export type BulkShadowDetectionVerdictResult = {
  graded: ShadowDetectionItem[];
  conflicts: ShadowDetectionItem[];
  missing: string[];
  /** Ids whose write threw; their state is unknown, so they are neither graded nor reported as conflicts. */
  failed: string[];
};

export type BulkBatchGradeResult = {
  graded: ShadowDetectionItem[];
  /** Ids already reading confirmed_abuse; left as they are. */
  alreadyConfirmed: string[];
  /** Records changed since they were selected, at their current state; not graded. */
  conflicts: ShadowDetectionItem[];
  /** Ids naming none of the batch's accounts in the action's state; not graded. */
  unrelated: string[];
  missing: string[];
  /** Ids whose write threw; their state is unknown. */
  failed: string[];
};

export type AccountStatusVerdictInput = {
  userId: string;
  /** The suspend or reinstate reason, as audited. */
  reason: string;
  /** The admin who suspended or reinstated the account. */
  reviewerId: string;
};

/** Signups read per burst IP when listing peers; enough for every row sharing it to fill its limit. */
const BURST_PEER_SCAN = 200;
/** Detectors whose `wouldAction: 'none'` records still count their verdicts in summarize(). */
const VERDICT_COUNTED_NO_ACTION_DETECTORS: string[] = [
  ...REVIEW_ONLY_COMPLETION_DETECTORS,
  ...MEASURED_NO_ACTION_SHADOW_DETECTORS,
];

type AccountContextDoc = {
  _id: Types.ObjectId;
  isBanned?: boolean;
  deletedAt?: Date | null;
  currentCredits?: number;
  acquisition?: { signupMethod?: string };
  authProviders?: { strategy?: string }[];
};

const accountStatus = (doc: AccountContextDoc): ShadowDetectionAccount['status'] =>
  doc.deletedAt ? 'deleted' : doc.isBanned ? 'suspended' : 'active';

const VERDICT_COUNT_FIELDS = {
  confirmed_abuse: 'confirmedAbuse',
  legitimate_human: 'legitimateHuman',
  legitimate_automation: 'legitimateAutomation',
  insufficient_evidence: 'insufficientEvidence',
} as const satisfies Record<ShadowDetectionVerdict, keyof ShadowDetectionSummaryRow>;

const toItem = (doc: LeanShadowDetection): ShadowDetectionItem => {
  const parsed = completionSequenceEvidenceSchema.safeParse(doc.completionSequence);
  const synchrony = completionSynchronyEvidenceSchema.safeParse(doc.completionSynchrony);
  return {
    id: doc._id.toString(),
    detector: doc.detector,
    policyVersion: doc.policyVersion,
    wouldAction: doc.wouldAction,
    summary: doc.summary,
    userIds: doc.userIds ?? [],
    network: doc.network
      ? {
          ip: doc.network.ip ?? null,
          asn: doc.network.asn ?? null,
          asnOrg: doc.network.asnOrg ?? null,
          country: doc.network.country ?? null,
          hosting: doc.network.hosting ?? null,
        }
      : null,
    signals: (doc.signals ?? []).map(signal => ({
      key: signal.key,
      label: signal.label,
      observed: signal.observed ?? null,
      threshold: signal.threshold ?? null,
    })),
    windowMinutes: doc.windowMinutes ?? null,
    group: doc.group ?? null,
    ...(synchrony.success ? { completionSynchrony: synchrony.data } : {}),
    ...(parsed.success ? { completionSequence: parsed.data } : {}),
    // Records written before payment evidence existed carry no field at all.
    payment: doc.payment
      ? {
          paymentIntentId: doc.payment.paymentIntentId,
          chargeId: doc.payment.chargeId ?? null,
          kind: doc.payment.kind,
          outcome: doc.payment.outcome,
          amount: doc.payment.amount ?? null,
          currency: doc.payment.currency ?? null,
          riskLevel: doc.payment.riskLevel ?? null,
          livemode: doc.payment.livemode,
        }
      : null,
    detectedAt: doc.detectedAt,
    verdict: doc.verdict ?? null,
    verdicts: (doc.verdicts ?? []).map(entry => ({
      verdict: entry.verdict,
      reason: entry.reason,
      reviewerId: entry.reviewerId,
      reviewedAt: entry.reviewedAt,
      ...(entry.source ? { source: entry.source } : {}),
      ...(entry.accountId ? { accountId: entry.accountId } : {}),
      ...(entry.batchId ? { batchId: entry.batchId } : {}),
    })),
    revision: doc.revision ?? 0,
  };
};

/** Fields a new record is stored with when one of its accounts is already suspended for abuse. */
type AbuseSuspensionGrade = Pick<ShadowDetectionItem, 'verdict' | 'verdicts' | 'revision'>;

/**
 * Grades a detection at write time when it names an account that is already suspended for abuse, so it
 * does not wait in the review queue for a status change that already happened. Same gate and verdict
 * shape as gradeForSuspension: the suspension counts with an abuse category on the account or an abuse
 * reason on its latest suspend audit entry (the reason text lives only there). Null when no named
 * account qualifies, so non-abuse suspensions and active accounts stay ungraded.
 */
async function abuseSuspensionGrade(userIds: string[]): Promise<AbuseSuspensionGrade | null> {
  const ids = userIds.filter(id => Types.ObjectId.isValid(id));
  if (ids.length === 0) return null;
  const suspended = await User.find(
    { _id: { $in: ids }, isBanned: true },
    { _id: 1, suspensionReasonCategory: 1 }
  ).lean<{ _id: Types.ObjectId; suspensionReasonCategory?: string | null }[]>();
  for (const account of suspended) {
    const accountId = account._id.toString();
    const suspension = await AdminAuditLogModel.findOne(
      { 'target.kind': 'user', 'target.id': accountId, action: 'user.suspended' },
      { reason: 1, 'actor.userId': 1 }
    )
      .sort({ occurredAt: -1, _id: -1 })
      .lean<{ reason?: string; actor?: { userId?: string } }>();
    const reason = suspension?.reason;
    const abusive =
      isAbuseSuspensionCategory(account.suspensionReasonCategory) || (!!reason && isAbuseSuspensionReason(reason));
    if (!abusive) continue;
    const entry: ShadowDetectionVerdictEntry = {
      verdict: 'confirmed_abuse',
      reason: `Account suspended: ${reason ?? account.suspensionReasonCategory}`,
      reviewerId: suspension?.actor?.userId ?? SHADOW_DETECTION_AUTOMATION_REVIEWER_ID,
      reviewedAt: new Date(),
      source: 'suspension',
      accountId,
    };
    return { verdict: 'confirmed_abuse', verdicts: [entry], revision: 1 };
  }
  return null;
}

class ShadowDetectionRepository {
  async recordCompletionSequence(input: RecordShadowDetectionInput): Promise<'created' | 'updated' | 'unchanged'> {
    if (input.detector !== 'completionSequence') throw new Error('Expected completionSequence');
    return this.recordCompletionObservation(input);
  }

  async recordCompletionSynchrony(input: RecordShadowDetectionInput): Promise<'created' | 'updated' | 'unchanged'> {
    if (input.detector !== 'completionSynchrony') throw new Error('Expected completionSynchrony');
    return this.recordCompletionObservation(input);
  }

  /** One observation per cohort and UTC activity day; reviewed records stay immutable. */
  private async recordCompletionObservation(
    input: RecordShadowDetectionInput
  ): Promise<'created' | 'updated' | 'unchanged'> {
    if (!isReviewOnlyCompletionDetector(input.detector) || input.wouldAction !== 'none')
      throw new Error('Sequence observations must be review-only');
    const field = input.detector === 'completionSequence' ? 'completionSequence' : 'completionSynchrony';
    const sequence =
      field === 'completionSequence'
        ? completionSequenceEvidenceSchema.parse(input.completionSequence)
        : completionSynchronyEvidenceSchema.parse(input.completionSynchrony);
    if (input.userIds.length < 3 || input.userIds.length > 10 || new Set(input.userIds).size !== input.userIds.length)
      throw new Error('Invalid sequence membership');
    const userIds = field === 'completionSynchrony' ? [...input.userIds].sort() : input.userIds;
    const day = sequence.lastObservedAt.toISOString().slice(0, 10);
    // The unique _id makes retries/concurrent sweeps idempotent without a lazily-built secondary index.
    const id = new Types.ObjectId(
      createHash('sha256')
        .update(JSON.stringify([input.detector, input.policyVersion, day, userIds]))
        .digest('hex')
        .slice(0, 24)
    );
    const membersAvailable = async () =>
      (await User.countDocuments({
        _id: { $in: userIds },
        deletedAt: null,
        'deletion.purgeStartedAt': null,
      }).maxTimeMS(5_000)) === userIds.length;
    const reconcileMembers = async () => {
      if (await membersAvailable()) return true;
      await ShadowDetectionModel.deleteOne({ _id: id, detector: input.detector });
      return false;
    };
    if (!(await reconcileMembers())) return 'unchanged';
    const created = await ShadowDetectionModel.updateOne(
      { _id: id },
      {
        $setOnInsert: {
          ...input,
          ...(await abuseSuspensionGrade(userIds)),
          userIds,
          createdAt: input.detectedAt,
          updatedAt: input.detectedAt,
        },
      },
      { upsert: true, timestamps: false }
    );
    if (created.upsertedCount > 0) return (await reconcileMembers()) ? 'created' : 'unchanged';
    const freshness =
      'scannedAt' in sequence
        ? {
            'completionSynchrony.scannedAt': { $lt: sequence.scannedAt },
            'completionSynchrony.bursts': { $lte: sequence.bursts },
          }
        : {
            'completionSequence.lastObservedAt': { $lt: sequence.lastObservedAt },
            'completionSequence.rounds': { $lte: sequence.rounds },
          };
    const updated = await ShadowDetectionModel.updateOne(
      { _id: id, verdict: null, ...freshness },
      {
        $set: { [field]: sequence, summary: input.summary, signals: input.signals },
        $inc: { revision: 1 },
      }
    );
    if (!(await reconcileMembers())) return 'unchanged';
    return updated.modifiedCount > 0 ? 'updated' : 'unchanged';
  }

  async record(input: RecordShadowDetectionInput): Promise<string> {
    const doc = await ShadowDetectionModel.create({ ...input, ...(await abuseSuspensionGrade(input.userIds)) });
    return doc._id.toString();
  }

  /**
   * Records one sweep's view of an account campaign group. A group re-observed while its record is
   * still ungraded updates that record in place (keeping firstObservedAt and detectedAt); the revision
   * moves only when membership changed, so a reviewer grading the old membership gets a conflict. A
   * graded record is never rewritten: the same membership just marks it seen, and new direct members
   * (including a transitive member promoted into the core) open a fresh record for a fresh review.
   */
  async recordCampaignGroup(input: RecordShadowDetectionInput): Promise<RecordCampaignGroupResult> {
    if (input.detector !== 'accountCampaign' || !input.group) {
      throw new Error('recordCampaignGroup records accountCampaign detections with group evidence only');
    }
    const scanned = accountCampaignGroupSchema.parse(input.group);
    const candidates = await ShadowDetectionModel.find({
      detector: 'accountCampaign',
      policyVersion: input.policyVersion,
      userIds: { $in: directUserIds(scanned) },
      'group.lastObservedAt': { $gte: new Date(scanned.lastObservedAt.getTime() - CAMPAIGN_REOPEN_AFTER_MS) },
    })
      .sort({ 'group.lastObservedAt': -1, _id: -1 })
      .limit(CAMPAIGN_MATCH_CANDIDATES)
      .lean<LeanShadowDetection[]>();
    // After the candidate read: a purge that lands from here on bumps the revision the update below is
    // conditional on.
    const group = await withoutDeletedMembers(scanned);
    if (!group) return 'skipped';
    const record =
      group === scanned
        ? { ...input, group }
        : {
            ...input,
            group,
            userIds: group.members.map(member => member.userId),
            summary: accountCampaignSummary(group),
            signals: accountCampaignSignals(group),
          };
    const direct = directUserIds(group);
    const existing = matchingCampaignRecord(candidates, direct);

    if (!existing?.group) {
      await ShadowDetectionModel.create({ ...record, ...(await abuseSuspensionGrade(record.userIds)) });
      return 'created';
    }

    if (existing.verdict) {
      const reviewed = new Set(directUserIds(existing.group));
      if (direct.some(userId => !reviewed.has(userId))) {
        await ShadowDetectionModel.create({ ...record, ...(await abuseSuspensionGrade(record.userIds)) });
        return 'created';
      }
      await ShadowDetectionModel.updateOne(
        { _id: existing._id },
        { $max: { 'group.lastObservedAt': group.lastObservedAt } }
      );
      return 'unchanged';
    }

    const membershipChanged = !sameMembers(existing.group, group);
    const updated = await ShadowDetectionModel.updateOne(
      { _id: existing._id, revision: existing.revision, verdict: null },
      {
        $set: {
          summary: record.summary,
          userIds: record.userIds,
          signals: record.signals,
          windowMinutes: record.windowMinutes,
          wouldAction: record.wouldAction,
          group: { ...group, firstObservedAt: existing.group.firstObservedAt },
        },
        ...(membershipChanged ? { $inc: { revision: 1 } } : {}),
      }
    );
    // A verdict landed between the read and the write: leave it; the next sweep sees a graded record.
    if (updated.matchedCount === 0) return 'skipped';
    return membershipChanged ? 'updated' : 'unchanged';
  }

  /**
   * Account deletion: removes the user from every detection that names them. A detection left with no
   * accounts is deleted; a campaign group is pruned with withoutCampaignMember (summary and signals
   * rebuilt, revision bumped so an open grading dialog conflicts) or deleted when fewer than three
   * direct members remain, or when its stored group no longer parses. Returns how many records were deleted.
   */
  async removeUser(userId: string): Promise<number> {
    // This observation is about an exact ordering; removing a participant invalidates the whole observation.
    const sequences = await ShadowDetectionModel.deleteMany({
      detector: { $in: [...REVIEW_ONLY_COMPLETION_DETECTORS] },
      userIds: userId,
    });
    const touched = await ShadowDetectionModel.find({ userIds: userId }).lean<LeanShadowDetection[]>();
    const deleteIds: Types.ObjectId[] = [];
    let deletedCampaigns = sequences.deletedCount;
    for (const doc of touched) {
      if (!doc.group) {
        if ((doc.userIds ?? []).every(id => id === userId)) deleteIds.push(doc._id);
        else await ShadowDetectionModel.updateOne({ _id: doc._id }, { $pull: { userIds: userId } });
        continue;
      }
      if (await this.removeCampaignMember(doc, userId)) deletedCampaigns += 1;
    }
    if (deleteIds.length === 0) return deletedCampaigns;
    const deleted = await ShadowDetectionModel.deleteMany({ _id: { $in: deleteIds } });
    return deletedCampaigns + deleted.deletedCount;
  }

  /**
   * Prunes one campaign record, or deletes it; true when it was deleted. Each write is conditional on
   * the revision it was computed from, so a sweep rewrite in between is re-read and pruned again.
   */
  private async removeCampaignMember(doc: LeanShadowDetection, userId: string): Promise<boolean> {
    let current: LeanShadowDetection | null = doc;
    for (let attempt = 0; attempt < REMOVE_USER_ATTEMPTS; attempt++) {
      if (!current?.userIds.includes(userId)) return false;
      const parsed = accountCampaignGroupSchema.safeParse(current.group);
      const pruned = parsed.success ? withoutCampaignMember(parsed.data, userId) : null;
      const filter = { _id: current._id, revision: current.revision };
      if (!pruned) {
        const { deletedCount } = await ShadowDetectionModel.deleteOne(filter);
        if (deletedCount === 1) return true;
      } else {
        const { matchedCount } = await ShadowDetectionModel.updateOne(filter, {
          $set: {
            group: pruned,
            userIds: pruned.members.map(member => member.userId),
            summary: accountCampaignSummary(pruned),
            signals: accountCampaignSignals(pruned),
          },
          $inc: { revision: 1 },
        });
        if (matchedCount === 1) return false;
      }
      current = await ShadowDetectionModel.findById(doc._id).lean<LeanShadowDetection>();
    }
    throw new Error(`Shadow detection ${doc._id.toString()} kept changing while removing a deleted user`);
  }

  /**
   * Detections naming this user that no reviewer has judged legitimate (unreviewed included),
   * optionally from one detector only.
   */
  async countOpenForUser(userId: string, detector?: ShadowDetector): Promise<number> {
    return ShadowDetectionModel.countDocuments({
      userIds: userId,
      // Coordination observations must not change automatic risk-review decisions.
      detector: detector ?? { $nin: [...REVIEW_ONLY_COMPLETION_DETECTORS] },
      verdict: { $nin: ['legitimate_human', 'legitimate_automation'] },
    }).exec();
  }

  /** Full detections from these detectors naming this user, newest first, at most `limit`. */
  async listForUser(
    userId: string,
    query: { detectors: readonly ShadowDetector[]; limit: number }
  ): Promise<{ data: ShadowDetectionItem[]; truncated: boolean }> {
    const docs = await ShadowDetectionModel.find({ userIds: userId, detector: { $in: [...query.detectors] } })
      .sort({ detectedAt: -1, _id: -1 })
      .limit(query.limit + 1)
      .lean<LeanShadowDetection[]>();
    return { data: docs.slice(0, query.limit).map(toItem), truncated: docs.length > query.limit };
  }

  /**
   * Detections naming any of these users, newest first, at most `limit`. The `$in` uses the userIds
   * index but the detectedAt sort is in memory. `userIds` holds only the requested members, since a
   * cohort detection can name many accounts.
   */
  async findForUsers(
    userIds: string[],
    limit: number
  ): Promise<Pick<ShadowDetectionItem, 'id' | 'detector' | 'userIds' | 'detectedAt'>[]> {
    if (userIds.length === 0) return [];
    const docs = await ShadowDetectionModel.aggregate<{
      _id: Types.ObjectId;
      detector: ShadowDetector;
      userIds: string[];
      detectedAt: Date;
    }>([
      { $match: { userIds: { $in: userIds } } },
      { $sort: { detectedAt: -1, _id: -1 } },
      { $limit: limit },
      {
        $project: {
          detector: 1,
          detectedAt: 1,
          userIds: { $filter: { input: { $ifNull: ['$userIds', []] }, cond: { $in: ['$$this', userIds] } } },
        },
      },
    ]);
    return docs.map(doc => ({
      id: doc._id.toString(),
      detector: doc.detector,
      userIds: doc.userIds,
      detectedAt: doc.detectedAt,
    }));
  }

  /**
   * Detections recorded since `since` that name two or more accounts, at least one of them in `userIds`,
   * newest first: the cases a smaller detection about those accounts may be part of. One read however
   * many accounts are asked about. A detection graded legitimate is left out, since an admin cleared it.
   */
  async findMultiAccountCases(
    userIds: readonly string[],
    query: { since: Date; limit: number }
  ): Promise<
    (Pick<ShadowDetectionItem, 'id' | 'userIds' | 'detectedAt'> & Partial<Pick<AccountCampaignGroup, 'links'>>)[]
  > {
    if (userIds.length === 0) return [];
    const docs = await ShadowDetectionModel.find({
      userIds: { $in: [...userIds] },
      'userIds.1': { $exists: true },
      detectedAt: { $gte: query.since },
      verdict: { $nin: ['legitimate_human', 'legitimate_automation'] },
    })
      .select('userIds detectedAt group.links')
      .sort({ detectedAt: -1, _id: -1 })
      .limit(query.limit)
      .maxTimeMS(MULTI_ACCOUNT_CASES_MAX_TIME_MS)
      .lean<
        (Pick<LeanShadowDetection, '_id' | 'userIds' | 'detectedAt'> & {
          group?: Pick<AccountCampaignGroup, 'links'> | null;
        })[]
      >();
    return docs.map(doc => ({
      id: doc._id.toString(),
      userIds: doc.userIds,
      detectedAt: doc.detectedAt,
      links: doc.group?.links,
    }));
  }

  /** Newest first; `truncated` is true when more than `limit` records match. */
  async list(query: {
    detector?: ShadowDetector;
    verdict?: ShadowDetectionVerdict | 'unreviewed' | 'automated';
    limit: number;
  }): Promise<{ data: ShadowDetectionItem[]; truncated: boolean }> {
    const filter: Record<string, unknown> = {};
    if (query.detector) filter.detector = query.detector;
    if (query.verdict === 'automated') {
      filter.verdict = { $ne: null };
      filter.$expr = LATEST_VERDICT_IS_AUTOMATION;
    } else if (query.verdict) {
      filter.verdict = query.verdict === 'unreviewed' ? null : query.verdict;
    }
    const docs = await ShadowDetectionModel.find(filter)
      .sort({ detectedAt: -1, _id: -1 })
      .limit(query.limit + 1)
      .lean<LeanShadowDetection[]>();
    return { data: docs.slice(0, query.limit).map(toItem), truncated: docs.length > query.limit };
  }

  async findById(id: string): Promise<ShadowDetectionItem | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await ShadowDetectionModel.findById(id).lean<LeanShadowDetection>();
    return doc ? toItem(doc) : null;
  }

  /**
   * Ungraded detections recorded at or after `since` (and before `until`, when set), newest first.
   * `excludeDetectors` filters in the query, so excluded detectors never take a slot from the `limit`.
   */
  async listUnreviewedSince(
    since: Date,
    limit: number,
    options: { excludeDetectors?: readonly ShadowDetector[]; until?: Date } = {}
  ): Promise<ShadowDetectionItem[]> {
    const filter: Record<string, unknown> = {
      verdict: null,
      detectedAt: options.until ? { $gte: since, $lt: options.until } : { $gte: since },
    };
    if (options.excludeDetectors?.length) filter.detector = { $nin: [...options.excludeDetectors] };
    const docs = await ShadowDetectionModel.find(filter)
      .sort({ detectedAt: -1, _id: -1 })
      .limit(limit)
      .lean<LeanShadowDetection[]>();
    return docs.map(toItem);
  }

  /**
   * Accounts still active in confirmed_abuse detections of the last CONFIRMED_STILL_ACTIVE_WINDOW_DAYS,
   * whoever or whatever recorded the verdict. Uncapped, so the count never under-reports.
   */
  async findConfirmedStillActive(now = new Date()): Promise<ConfirmedStillActive> {
    const since = new Date(now.getTime() - CONFIRMED_STILL_ACTIVE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const docs = await ShadowDetectionModel.find({
      // Every detector, named so the { detector, verdict, detectedAt } index serves the read.
      detector: { $in: [...SHADOW_DETECTORS] },
      verdict: 'confirmed_abuse',
      detectedAt: { $gte: since },
    })
      .select('detector userIds group.members.userId group.members.membership')
      .sort({ detectedAt: -1, _id: -1 })
      .maxTimeMS(STILL_ACTIVE_MAX_TIME_MS)
      .lean<LeanShadowDetection[]>();
    const { active, kept } = await this.splitStillActive(docs.flatMap(detectionDirectAccounts));
    const names = await this.reviewerNames(kept.flatMap(row => row.keptBy ?? []));
    const cases = docs.flatMap(doc => {
      const userIds = detectionDirectAccounts(doc).filter(userId => active.has(userId));
      return userIds.length > 0 ? [{ detectionId: doc._id.toString(), detector: doc.detector, userIds }] : [];
    });
    return {
      userIds: [...active],
      cases,
      kept: kept.map(({ _id, keptBy, keptAt }) => ({
        userId: _id,
        keptByName: (keptBy && names.get(keptBy)) || null,
        keptAt,
      })),
    };
  }

  /** The direct members of one detection that are still active and not marked "Keep active". */
  async findStillActiveMembers(item: Pick<ShadowDetectionItem, 'group' | 'userIds'>): Promise<string[]> {
    const members = detectionDirectAccounts(item);
    const { active } = await this.splitStillActive(members);
    return members.filter(userId => active.has(userId));
  }

  /**
   * Detections since `since` whose confirmation was recorded by a suspension and that still have an
   * active direct member, newest first: the graded records the assessment sweep reads. Only ones a
   * containment decision can follow (autoContainment/policy.ts), since each may cost a model call.
   */
  async listSuspensionConfirmedStillActive(
    since: Date,
    limit: number,
    { excludeDetectors = [] }: { excludeDetectors?: readonly ShadowDetector[] } = {}
  ): Promise<ShadowDetectionItem[]> {
    const docs = await ShadowDetectionModel.find({
      detector: { $in: SHADOW_DETECTORS.filter(detector => !excludeDetectors.includes(detector)) },
      verdict: 'confirmed_abuse',
      wouldAction: { $in: ['contain', 'suspend'] },
      detectedAt: { $gte: since },
      $expr: latestVerdictIsFrom('suspension'),
    })
      .sort({ detectedAt: -1, _id: -1 })
      .maxTimeMS(STILL_ACTIVE_MAX_TIME_MS)
      .lean<LeanShadowDetection[]>();
    const { active } = await this.splitStillActive(docs.flatMap(detectionDirectAccounts));
    return docs
      .filter(doc => detectionDirectAccounts(doc).some(userId => active.has(userId)))
      .slice(0, limit)
      .map(toItem);
  }

  /** The named accounts whose accountStatus is suspended. */
  async findSuspended(userIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(userIds)].filter(id => Types.ObjectId.isValid(id));
    if (ids.length === 0) return new Set();
    const users = await User.find({ _id: { $in: ids }, isBanned: true, deletedAt: null }, { _id: 1 }).lean<
      { _id: Types.ObjectId }[]
    >();
    return new Set(users.map(user => user._id.toString()));
  }

  /** The named accounts that are neither suspended nor deleted (accountStatus), split by "Keep active". */
  private async splitStillActive(
    userIds: string[]
  ): Promise<{ active: Set<string>; kept: DetectionKeepActiveDocument[] }> {
    const ids = [...new Set(userIds)].filter(id => Types.ObjectId.isValid(id));
    if (ids.length === 0) return { active: new Set(), kept: [] };
    const users = await User.find({ _id: { $in: ids }, isBanned: { $ne: true }, deletedAt: null }, { _id: 1 })
      .maxTimeMS(STILL_ACTIVE_MAX_TIME_MS)
      .lean<{ _id: Types.ObjectId }[]>();
    const active = new Set(users.map(user => user._id.toString()));
    const kept = await detectionKeepActiveRepository.findByUserIds([...active]);
    for (const { _id } of kept) active.delete(_id);
    return { active, kept };
  }

  /**
   * Appends a verdict when the record is still at `expectedRevision`, in one atomic update, so two
   * reviewers grading the same record cannot overwrite each other: the loser gets the current record
   * back as a conflict.
   */
  async addVerdict(input: {
    id: string;
    expectedRevision: number;
    verdict: ShadowDetectionVerdict;
    reason: string;
    reviewerId: string;
  }): Promise<AddShadowDetectionVerdictResult> {
    if (!Types.ObjectId.isValid(input.id)) return { status: 'not_found' };
    const entry: ShadowDetectionVerdictEntry = {
      verdict: input.verdict,
      reason: input.reason,
      reviewerId: input.reviewerId,
      reviewedAt: new Date(),
      source: 'review',
    };
    const updated = await ShadowDetectionModel.findOneAndUpdate(
      { _id: input.id, revision: input.expectedRevision },
      { $push: { verdicts: entry }, $set: { verdict: input.verdict }, $inc: { revision: 1 } },
      { returnDocument: 'after' }
    ).lean<LeanShadowDetection>();
    if (updated) return { status: 'updated', item: toItem(updated) };

    const current = await ShadowDetectionModel.findById(input.id).lean<LeanShadowDetection>();
    return current ? { status: 'conflict', item: toItem(current) } : { status: 'not_found' };
  }

  /**
   * One reviewer's verdict on many records, each appended exactly as addVerdict would (own history
   * entry, own revision check), so a record graded by someone else since it was selected comes back
   * in `conflicts` instead of being overwritten. A write that throws lands in `failed` and is
   * handed to `onError`, since this repository has no logger of its own.
   */
  async addVerdicts(input: {
    items: { id: string; expectedRevision: number }[];
    verdict: ShadowDetectionVerdict;
    reason: string;
    reviewerId: string;
    onError: (id: string, error: unknown) => void;
  }): Promise<BulkShadowDetectionVerdictResult> {
    const result: BulkShadowDetectionVerdictResult = { graded: [], conflicts: [], missing: [], failed: [] };
    for (const { id, expectedRevision } of input.items) {
      try {
        const outcome = await this.addVerdict({ ...input, id, expectedRevision });
        if (outcome.status === 'updated') result.graded.push(outcome.item);
        else if (outcome.status === 'conflict') result.conflicts.push(outcome.item);
        else result.missing.push(id);
      } catch (error) {
        result.failed.push(id);
        input.onError(id, error);
      }
    }
    return result;
  }

  /**
   * Ungraded records of one detector detected before `before`, oldest first, at most `limit`. Pass
   * the last record of a page as `after` to read the next one.
   */
  async listUngradedBefore(query: {
    detector: ShadowDetector;
    before: Date;
    limit: number;
    after?: { detectedAt: Date; id: string };
  }): Promise<ShadowDetectionItem[]> {
    const { after } = query;
    const docs = await ShadowDetectionModel.find({
      detector: query.detector,
      verdict: null,
      detectedAt: { $lt: query.before },
      ...(after && {
        $or: [
          { detectedAt: { $gt: after.detectedAt } },
          { detectedAt: after.detectedAt, _id: { $gt: new Types.ObjectId(after.id) } },
        ],
      }),
    })
      .sort({ detectedAt: 1, _id: 1 })
      .limit(query.limit)
      .lean<LeanShadowDetection[]>();
    return docs.map(toItem);
  }

  /** Which of these users any detection by a detector other than `detector` names. */
  async findUsersFlaggedByOtherDetectors(userIds: string[], detector: ShadowDetector): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const docs = await ShadowDetectionModel.aggregate<{ userIds: string[] }>([
      { $match: { userIds: { $in: userIds }, detector: { $ne: detector } } },
      {
        $project: {
          userIds: { $filter: { input: { $ifNull: ['$userIds', []] }, cond: { $in: ['$$this', userIds] } } },
        },
      },
    ]).option({ maxTimeMS: FLAGGED_BY_OTHERS_MAX_TIME_MS });
    return new Set(docs.flatMap(doc => doc.userIds));
  }

  /**
   * The detectors that link this user to other accounts: a campaign with the user as a direct member, a
   * burst or blocked-account link naming the user, or a burst from `signupIp` whose window holds the
   * signup (the window findBurstPeers uses). Records graded legitimate do not count.
   */
  async findLinkDetectors({
    userId,
    signupIp,
    signedUpAt,
  }: {
    userId: string;
    signupIp: string | null;
    signedUpAt: Date;
  }): Promise<ShadowDetector[]> {
    const windowStart = { $subtract: ['$detectedAt', { $multiply: ['$windowMinutes', 60_000] }] };
    return ShadowDetectionModel.distinct('detector', {
      verdict: { $nin: ['legitimate_human', 'legitimate_automation'] },
      $or: [
        {
          detector: 'accountCampaign',
          userIds: userId,
          'group.members': { $elemMatch: { userId, membership: 'direct' } },
        },
        { detector: { $in: ACCOUNT_LINK_DETECTORS }, userIds: userId },
        ...(signupIp
          ? [
              {
                detector: 'signupNetworkBurst' as const,
                'network.ip': signupIp,
                detectedAt: { $gte: signedUpAt },
                windowMinutes: { $ne: null },
                $expr: { $lte: [windowStart, signedUpAt] },
              },
            ]
          : []),
      ],
    }).maxTimeMS(FLAGGED_BY_OTHERS_MAX_TIME_MS);
  }

  /**
   * Records the automation grader's verdict, only while the record is still ungraded and at
   * `expectedRevision`, so it never replaces a verdict a person gave in between. Null when it lost
   * that race or the record is gone.
   */
  async addAutomationVerdict(input: {
    id: string;
    expectedRevision: number;
    verdict: ShadowDetectionVerdict;
    reason: string;
  }): Promise<ShadowDetectionItem | null> {
    if (!Types.ObjectId.isValid(input.id)) return null;
    const entry: ShadowDetectionVerdictEntry = {
      verdict: input.verdict,
      reason: input.reason,
      reviewerId: SHADOW_DETECTION_AUTOMATION_REVIEWER_ID,
      reviewedAt: new Date(),
      source: 'automation',
    };
    const updated = await ShadowDetectionModel.findOneAndUpdate(
      { _id: input.id, revision: input.expectedRevision, verdict: null },
      { $push: { verdicts: entry }, $set: { verdict: input.verdict }, $inc: { revision: 1 } },
      { returnDocument: 'after' }
    ).lean<LeanShadowDetection>();
    return updated ? toItem(updated) : null;
  }

  /**
   * An admin suspended the account for abuse: every detection naming it that no reviewer graded
   * is graded confirmed_abuse, including one an earlier reinstatement set to legitimate_human. Returns the records it graded.
   */
  async gradeForSuspension(input: AccountStatusVerdictInput): Promise<ShadowDetectionItem[]> {
    const open = { verdict: { $ne: 'confirmed_abuse' as const }, $nor: [HAS_REVIEW_VERDICT] };
    const candidates = await ShadowDetectionModel.find({ userIds: input.userId, ...open }).lean<
      LeanShadowDetection[]
    >();
    return this.appendStatusVerdicts(candidates, open, 'confirmed_abuse', 'suspension', input);
  }

  /**
   * An admin reinstated the account: detections naming it are graded legitimate_human, replacing an
   * ungraded state or a verdict recorded by a suspension. Skipped when a reviewer graded the record on
   * the Detections page, when it already reads legitimate_human, or when it names another account that
   * is still suspended (one reinstated member does not clear a burst). Returns the records it graded.
   */
  async gradeForReinstatement(input: AccountStatusVerdictInput): Promise<ShadowDetectionItem[]> {
    const open = { verdict: { $ne: 'legitimate_human' as const }, $nor: [HAS_REVIEW_VERDICT] };
    const candidates = await ShadowDetectionModel.find({ userIds: input.userId, ...open }).lean<
      LeanShadowDetection[]
    >();
    const eligible = await this.withoutSuspendedPeers(candidates, input.userId);
    return this.appendStatusVerdicts(eligible, open, 'legitimate_human', 'reinstatement', input);
  }

  /**
   * An admin undid this account's suspension: removes the confirmed_abuse grade that suspension recorded and
   * restores the verdict the record had before it (null when it had none), so an undone mis-click neither
   * stands as confirmed abuse nor reads as reviewed legitimate. Accounts suspended together share one grade,
   * recorded by the first, so the undo of the last one still suspended removes it whichever account recorded
   * it. A reviewer's verdict, a record naming another still-suspended account, or a grade recorded by an
   * account that no longer exists is left graded. Returns the records it changed.
   */
  async revertSuspensionGrades(input: AccountStatusVerdictInput): Promise<ShadowDetectionItem[]> {
    const candidates = await ShadowDetectionModel.find({
      userIds: input.userId,
      verdict: 'confirmed_abuse',
      $nor: [HAS_REVIEW_VERDICT],
    }).lean<LeanShadowDetection[]>();
    const eligible = (await this.withoutSuspendedPeers(candidates, input.userId)).filter(
      doc => doc.verdicts?.at(-1)?.source === 'suspension'
    );
    const reinstatedOwners = await this.findReinstatedAccounts(
      eligible.flatMap(doc => doc.verdicts?.at(-1)?.accountId ?? [])
    );
    const reverted: ShadowDetectionItem[] = [];
    for (const doc of eligible) {
      const entries = doc.verdicts ?? [];
      const ownerId = entries.at(-1)?.accountId;
      if (!ownerId || (ownerId !== input.userId && !reinstatedOwners.has(ownerId))) continue;
      const updated = await ShadowDetectionModel.findOneAndUpdate(
        { _id: doc._id, revision: doc.revision },
        { $pop: { verdicts: 1 }, $set: { verdict: entries.at(-2)?.verdict ?? null }, $inc: { revision: 1 } },
        { returnDocument: 'after' }
      ).lean<LeanShadowDetection>();
      if (updated) reverted.push(toItem(updated));
    }
    return reverted;
  }

  /**
   * Grades confirmed_abuse as part of a users bulk batch that suspended or contained the accounts. Each
   * entry is a review stamped with `batchId`, so the batch's undo can remove it (revertBatchGrades).
   * Conditional on each item's revision: a record changed since it was selected is a conflict, left
   * ungraded. A record already reading confirmed_abuse is skipped, neither graded nor a conflict.
   */
  async gradeForBulkBatch(input: {
    items: { id: string; expectedRevision: number }[];
    /** A record is graded only when it names at least one of these accounts. */
    userIds: string[];
    reason: string;
    reviewerId: string;
    batchId: string;
    onError: (id: string, error: unknown) => void;
  }): Promise<BulkBatchGradeResult> {
    const result: BulkBatchGradeResult = {
      graded: [],
      alreadyConfirmed: [],
      conflicts: [],
      unrelated: [],
      missing: [],
      failed: [],
    };
    const userIds = new Set(input.userIds);
    for (const { id, expectedRevision } of input.items) {
      if (!Types.ObjectId.isValid(id)) {
        result.missing.push(id);
        continue;
      }
      try {
        const entry: ShadowDetectionVerdictEntry = {
          verdict: 'confirmed_abuse',
          reason: input.reason,
          reviewerId: input.reviewerId,
          reviewedAt: new Date(),
          source: 'review',
          batchId: input.batchId,
        };
        const updated = await ShadowDetectionModel.findOneAndUpdate(
          { _id: id, revision: expectedRevision, verdict: { $ne: 'confirmed_abuse' }, userIds: { $in: input.userIds } },
          { $push: { verdicts: entry }, $set: { verdict: 'confirmed_abuse' }, $inc: { revision: 1 } },
          { returnDocument: 'after', runValidators: true }
        ).lean<LeanShadowDetection>();
        if (updated) {
          result.graded.push(toItem(updated));
          continue;
        }
        const current = await ShadowDetectionModel.findById(id).lean<LeanShadowDetection>();
        if (!current) result.missing.push(id);
        else if (!(current.userIds ?? []).some(userId => userIds.has(userId))) result.unrelated.push(id);
        else if (current.verdict === 'confirmed_abuse') result.alreadyConfirmed.push(id);
        else result.conflicts.push(toItem(current));
      } catch (error) {
        result.failed.push(id);
        input.onError(id, error);
      }
    }
    return result;
  }

  /**
   * Undoes gradeForBulkBatch: on every record whose latest entry is that batch's grade, removes the
   * entry and restores the verdict before it (null when it had none). A record graded again since keeps
   * its later verdict. Each write is conditional on the revision read and retried once on a race;
   * records still racing come back in `raced`, left graded.
   */
  async revertBatchGrades(batchId: string): Promise<{ reverted: ShadowDetectionItem[]; raced: string[] }> {
    // A record this batch still owns reads confirmed_abuse, so the detector+verdict index bounds the scan.
    const candidates = await ShadowDetectionModel.find({
      detector: { $in: SHADOW_DETECTORS },
      verdict: 'confirmed_abuse',
      'verdicts.batchId': batchId,
    }).lean<LeanShadowDetection[]>();
    const reverted: ShadowDetectionItem[] = [];
    const raced: string[] = [];
    for (const candidate of candidates) {
      let doc: LeanShadowDetection | null = candidate;
      let done = false;
      for (let attempt = 0; attempt < 2 && doc && !done; attempt++) {
        const entries = doc.verdicts ?? [];
        if (entries.at(-1)?.batchId !== batchId) {
          done = true;
          break;
        }
        const updated: LeanShadowDetection | null = await ShadowDetectionModel.findOneAndUpdate(
          { _id: doc._id, revision: doc.revision },
          { $pop: { verdicts: 1 }, $set: { verdict: entries.at(-2)?.verdict ?? null }, $inc: { revision: 1 } },
          { returnDocument: 'after', runValidators: true }
        ).lean<LeanShadowDetection>();
        if (updated) {
          reverted.push(toItem(updated));
          done = true;
        } else {
          doc = await ShadowDetectionModel.findById(candidate._id).lean<LeanShadowDetection>();
        }
      }
      if (!done && doc) raced.push(candidate._id.toString());
    }
    return { reverted, raced };
  }

  /** Which of these accounts still exist and are not suspended. */
  private async findReinstatedAccounts(accountIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(accountIds)].filter(id => Types.ObjectId.isValid(id));
    if (ids.length === 0) return new Set();
    const accounts = await User.find({ _id: { $in: ids }, isBanned: { $ne: true } }, { _id: 1 }).lean<
      { _id: Types.ObjectId }[]
    >();
    return new Set(accounts.map(({ _id }) => _id.toString()));
  }

  /** Drops records that name an account other than `userId` that is still suspended. */
  private async withoutSuspendedPeers(
    candidates: LeanShadowDetection[],
    userId: string
  ): Promise<LeanShadowDetection[]> {
    const peerIds = [...new Set(candidates.flatMap(doc => doc.userIds ?? []).filter(id => id !== userId))].filter(id =>
      Types.ObjectId.isValid(id)
    );
    if (peerIds.length === 0) return candidates;
    const suspendedPeers = new Set(
      (await User.find({ _id: { $in: peerIds }, isBanned: true }, { _id: 1 }).lean<{ _id: Types.ObjectId }[]>()).map(
        ({ _id }) => _id.toString()
      )
    );
    return candidates.filter(doc => !(doc.userIds ?? []).some(id => suspendedPeers.has(id)));
  }

  /**
   * Appends one verdict per record, each conditional on the revision it was read at and on `stillOpen`,
   * so a reviewer grading the same record in between keeps their verdict.
   */
  private async appendStatusVerdicts(
    candidates: LeanShadowDetection[],
    stillOpen: Record<string, unknown>,
    verdict: ShadowDetectionVerdict,
    source: ShadowDetectionVerdictSource,
    input: AccountStatusVerdictInput
  ): Promise<ShadowDetectionItem[]> {
    const graded: ShadowDetectionItem[] = [];
    for (const doc of candidates) {
      const entry: ShadowDetectionVerdictEntry = {
        verdict,
        reason: input.reason,
        reviewerId: input.reviewerId,
        reviewedAt: new Date(),
        source,
        accountId: input.userId,
      };
      const updated = await ShadowDetectionModel.findOneAndUpdate(
        { _id: doc._id, revision: doc.revision, ...stillOpen },
        { $push: { verdicts: entry }, $set: { verdict }, $inc: { revision: 1 } },
        { returnDocument: 'after' }
      ).lean<LeanShadowDetection>();
      if (updated) graded.push(toItem(updated));
    }
    return graded;
  }

  /**
   * The context the Detections page shows beside listed detections: for every signupNetworkBurst
   * detection with an IP, the other accounts that signed up from that IP in its window (one user read
   * per distinct IP, served by user_signupMeta_ip); and the current status, signup method, balance,
   * active API key count and same-mailbox account count of every account the detections and those peers name.
   */
  async listContext(items: ShadowDetectionItem[]): Promise<{
    accounts: ShadowDetectionAccount[];
    burstPeers: ShadowDetectionBurstPeers[];
    reviewers: ShadowDetectionReviewer[];
  }> {
    const burstPeers = await this.findBurstPeers(items);
    const ids = [...new Set([...items.flatMap(item => item.userIds), ...burstPeers.flatMap(peers => peers.userIds)])];
    const validIds = ids.filter(id => Types.ObjectId.isValid(id));
    const [docs, apiKeys, sameMailbox] = await Promise.all([
      validIds.length === 0
        ? []
        : User.find({ _id: { $in: validIds } })
            .select('isBanned deletedAt currentCredits acquisition.signupMethod authProviders.strategy')
            .lean<AccountContextDoc[]>(),
      userApiKeyRepository.countActiveByUserIds(validIds),
      userRepository.countSameMailboxPeers(validIds),
    ]);
    const byId = new Map(docs.map(doc => [doc._id.toString(), doc]));
    const accounts = ids.map((userId): ShadowDetectionAccount => {
      const doc = byId.get(userId);
      // Counted for missing and deleted accounts too: a key that outlived its user still matters to a reviewer.
      const activeApiKeys = apiKeys[userId] ?? 0;
      const sameMailboxAccounts = sameMailbox.get(userId) ?? 0;
      if (!doc) {
        return {
          userId,
          status: 'missing',
          signupMethod: null,
          currentCredits: null,
          activeApiKeys,
          sameMailboxAccounts,
        };
      }
      return {
        userId,
        status: accountStatus(doc),
        // acquisition is consent-gated; the first auth provider is the durable fallback (findSignupLinkFacts).
        signupMethod: doc.acquisition?.signupMethod ?? doc.authProviders?.[0]?.strategy ?? 'email',
        currentCredits: doc.currentCredits ?? null,
        activeApiKeys,
        sameMailboxAccounts,
      };
    });
    return { accounts, burstPeers, reviewers: await this.findReviewers(items) };
  }

  private async findReviewers(items: ShadowDetectionItem[]): Promise<ShadowDetectionReviewer[]> {
    const ids = [...new Set(items.flatMap(item => item.verdicts.map(entry => entry.reviewerId)))];
    const nameOf = await this.reviewerNames(ids);
    return ids.map(userId => ({ userId, name: nameOf.get(userId) ?? null }));
  }

  private async reviewerNames(ids: string[]): Promise<Map<string, string | null>> {
    const validIds = ids.filter(id => Types.ObjectId.isValid(id));
    if (validIds.length === 0) return new Map();
    const docs = await User.find({ _id: { $in: validIds } })
      .select('name username email')
      .lean<{ _id: Types.ObjectId; name?: string | null; username?: string | null; email?: string | null }[]>();
    return new Map(docs.map(doc => [doc._id.toString(), doc.name?.trim() || doc.username || doc.email || null]));
  }

  /**
   * For each signupNetworkBurst detection with an IP, the other accounts that signed up from that IP in
   * its window. The detection stores only the signup that tripped it, so its peers are read here.
   */
  async findBurstPeers(items: ShadowDetectionItem[]): Promise<ShadowDetectionBurstPeers[]> {
    const windowOf = (item: ShadowDetectionItem) => ({
      from: new Date(item.detectedAt.getTime() - (item.windowMinutes ?? 0) * 60_000),
      to: item.detectedAt,
    });
    const bursts = items.filter(
      item => item.detector === 'signupNetworkBurst' && item.network?.ip && item.windowMinutes !== null
    );
    const byIp = new Map<string, ShadowDetectionItem[]>();
    for (const item of bursts) {
      const ip = item.network!.ip!;
      byIp.set(ip, [...(byIp.get(ip) ?? []), item]);
    }

    const peers: ShadowDetectionBurstPeers[] = [];
    for (const [ip, rows] of byIp) {
      const windows = rows.map(windowOf);
      const from = new Date(Math.min(...windows.map(window => window.from.getTime())));
      const to = new Date(Math.max(...windows.map(window => window.to.getTime())));
      const signups = await User.find({ 'signupMeta.ip': ip, createdAt: { $gte: from, $lte: to } }, { createdAt: 1 })
        .sort({ createdAt: -1 })
        .limit(BURST_PEER_SCAN)
        .lean<{ _id: Types.ObjectId; createdAt: Date }[]>();
      rows.forEach((row, index) => {
        const window = windows[index];
        const inWindow = signups
          .filter(signup => signup.createdAt >= window.from && signup.createdAt <= window.to)
          .map(signup => signup._id.toString())
          .filter(userId => !row.userIds.includes(userId));
        peers.push({
          detectionId: row.id,
          userIds: inWindow.slice(0, SHADOW_DETECTION_BURST_PEER_LIMIT),
          // A full scan may have cut older signups in this row's window.
          truncated: inWindow.length > SHADOW_DETECTION_BURST_PEER_LIMIT || signups.length === BURST_PEER_SCAN,
        });
      });
    }
    return peers;
  }

  /**
   * Counts per detector and policy version; verdict counts are on each record's latest verdict and
   * only for records that would have acted. A `wouldAction: 'none'` record counts in `recorded` and
   * `noAction` only, so agreeing with it never moves precision. Review-only detectors are the
   * exception: every record they write is `wouldAction: 'none'`, so their verdicts count as graded and
   * measure review yield, and so are the detectors measured with no action
   * (MEASURED_NO_ACTION_SHADOW_DETECTORS), whose grades count toward the bars. A record whose latest verdict is the automation grader's counts in
   * `automated` only, so the verdict counts stay human.
   */
  async summarize(): Promise<ShadowDetectionSummaryRow[]> {
    const rows = await ShadowDetectionModel.aggregate<{
      _id: {
        detector: ShadowDetector;
        policyVersion: number;
        verdict: ShadowDetectionVerdict | null;
        noAction: boolean;
        automated: boolean;
      };
      count: number;
    }>([
      {
        $group: {
          _id: {
            detector: '$detector',
            policyVersion: '$policyVersion',
            verdict: { $ifNull: ['$verdict', null] },
            noAction: {
              $and: [
                { $eq: ['$wouldAction', 'none'] },
                { $not: [{ $in: ['$detector', VERDICT_COUNTED_NO_ACTION_DETECTORS] }] },
              ],
            },
            automated: { $and: [{ $ne: [{ $ifNull: ['$verdict', null] }, null] }, LATEST_VERDICT_IS_AUTOMATION] },
          },
          count: { $sum: 1 },
        },
      },
    ]);

    const byPolicy = new Map<string, ShadowDetectionSummaryRow>();
    for (const { _id, count } of rows) {
      const key = `${_id.detector}:${_id.policyVersion}`;
      const row = byPolicy.get(key) ?? {
        detector: _id.detector,
        policyVersion: _id.policyVersion,
        recorded: 0,
        unreviewed: 0,
        noAction: 0,
        confirmedAbuse: 0,
        legitimateHuman: 0,
        legitimateAutomation: 0,
        insufficientEvidence: 0,
        automated: 0,
      };
      row.recorded += count;
      if (!_id.verdict) row.unreviewed += count;
      if (_id.noAction) row.noAction += count;
      else if (_id.automated) row.automated += count;
      else if (_id.verdict) row[VERDICT_COUNT_FIELDS[_id.verdict]] += count;
      byPolicy.set(key, row);
    }
    return [...byPolicy.values()].sort(
      (left, right) => left.detector.localeCompare(right.detector) || right.policyVersion - left.policyVersion
    );
  }
}

export const shadowDetectionRepository = new ShadowDetectionRepository();
