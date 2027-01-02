import '../../registerMongoosePlugins';
import {
  THROTTLE_SOURCES,
  SUSPENSION_REASON_CATEGORIES,
  ACCOUNT_DELETION_SOURCES,
  THROTTLE_TIERS,
  USER_RISK_SIGNAL_TYPES,
  VERIFIED_SLACK_IDENTITY_FILTER,
  canonicalizeEmail,
  DEFAULT_STORAGE_LIMIT_MB,
  USER_ACCOUNT_SEGMENTS,
  TEXT_SIZES,
  type UserAccountSegment,
  type BriefSchedule,
  type InterruptionFeedback,
  ConflictError,
} from '@bike4mind/common';
import { toProviderEndUserId } from '@bike4mind/llm-adapters/endUserId';
import {
  ADMIN_PERMISSIONS,
  AuthStrategy,
  PENDING_FREE_CREDITS_TAG,
  CollectionType,
  IAuthProviders,
  ISecurityQuestion,
  IUserDocument,
  PendingRiskReviewUser,
  RiskAutoApprovalUser,
  IUserRepository,
  type LakeDigestRecipient,
  IUserNote,
  IModerationHit,
  IUserModeration,
  MODERATION_REVIEW_STATUSES,
  MODERATION_SEVERE_CATEGORIES,
  MODERATION_WELFARE_CATEGORIES,
  MODERATION_WELFARE_REVIEW_WINDOW_MS,
  ModerationReviewUser,
  ISignupRiskAutoApproval,
  ISignupRiskScore,
  type InterventionHold,
  RISK_EVIDENCE_TRIGGERS,
  type RiskEvidenceCoverage,
  type RiskEvidenceSummary,
  riskEvidenceSummarySchema,
  type RiskEvidenceTrigger,
  SIGNUP_RISK_AUTO_APPROVAL_POLICIES,
  SIGNUP_RISK_REVIEW_CAUSES,
  SIGNUP_RISK_REVIEW_STATES,
  SIGNUP_RISK_SIGNALS,
  type SignupRiskAutoApprovalPolicy,
  type SignupRiskReviewState,
  UserModerationStatus,
  MFA_MAX_FAILED_ATTEMPTS,
  MFA_LOCKOUT_DURATION_MS,
  MFA_ATTEMPT_RESET_WINDOW_MS,
  PAYMENT_UNLOCK_REASONS,
  SIGNUP_GRANT_UNLOCK_REASONS,
  SIGNUP_INVITE_SOURCES,
  SIGNUP_UNLOCK_FORFEIT_CAUSES,
  Collection,
  PaginatedResponse,
} from '@bike4mind/common';
import bcrypt from 'bcryptjs';
import mongoose, { Document, Model, model, Schema, Query, type PipelineStage, type ClientSession } from 'mongoose';
import { emailTokenStoredValues } from '@bike4mind/utils/emailToken';
import { NotFoundError } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { decryptAtRest, encryptAtRest, isEncrypted } from '@bike4mind/utils/security';
import { convertIds } from '../../utils/mongo';
import { incrementCreditsCapped } from '../../utils/cappedCreditIncrement';
import { CountersSchema } from '../infra/ops/CounterModel';
import BaseRepository, { withTransaction } from '@bike4mind/db-core';
import { AutoContainmentDecisionModel } from '../infra/security/AutoContainmentDecisionModel';
import { buildCollectionSearchPipeline } from '../../queries/collectionSearchQuery';
import { NETWORK_META_FIELDS } from './networkMetaFields';
import { mailboxKeyOf } from './mailboxKey';
import { normalizeBusyBlocks, type BusyBlockInterval, type BusyBlocksState } from './busyBlocks';

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000;
}

export interface IUserObject extends IUserDocument, Omit<Document, 'id'> {}

export interface IUserModel extends Model<IUserDocument> {}

const LoginRecordSchema = new Schema(
  {
    loginTime: { type: Date, required: true },
    logoutTime: { type: Date },
    userAgent: { type: String, required: true },
    browser: { type: String, required: true },
    operatingSystem: { type: String, required: true },
    deviceType: { type: String, required: true },
    screenResolution: { type: String, required: true },
    viewportSize: { type: String, required: true },
    colorDepth: { type: Number, required: true },
    pixelDepth: { type: Number, required: true },
    devicePixelRatio: { type: Number, required: true },
    ip: { type: String },
    location: { type: String },
    networkType: { type: String },
  },
  { _id: false }
);

const SecurityQuestionSchema = new Schema<ISecurityQuestion>(
  {
    question: { type: String, required: true },
    answer: { type: String, required: true },
  },
  { _id: false }
);

const UserNoteSchema = new Schema<IUserNote>(
  {
    timestamp: { type: String, required: false },
    note: { type: String, required: false },
    userName: { type: String, required: false },
  },
  { _id: false }
);

const MFASchema = new Schema(
  {
    // TOTP secret (encrypted at rest, see encryptTotpSecretInUpdate) + hashed backup codes -
    // never serialize to a client. select:false keeps them out of every default
    // query/response; the MFA subsystem loads them explicitly via findByIdWithMfaSecrets
    // (+select), which decrypts the secret. `totpEnabled` and `passkeyEnabled` (not select:false)
    // are the flags callers use to detect that MFA is configured (see userHasMFAConfigured).
    // A passkey-only user has no totpSecret.
    totpSecret: { type: String, select: false },
    totpEnabled: { type: Boolean, default: false },
    passkeyEnabled: { type: Boolean, default: false },
    backupCodes: { type: [String], default: [], select: false },
    // Encrypted like totpSecret; only present between setup and enable.
    pendingBackupCodes: { type: String, select: false },
    setupAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: null },
    // Server-side attempt tracking (can't be bypassed by refresh/cancel)
    failedAttempts: { type: Number, default: 0 },
    lastFailedAttempt: { type: Date, default: null },
    lockedUntil: { type: Date, default: null },
  },
  { _id: false }
);

// Typed sub-schema for linked SSO identities. Validation only bites on
// create/save paths - the OAuth link/refresh writes go through User.updateOne
// (see oauthAccountLink.ts applyAccountLink), which bypasses document
// validators - so legacy rows (id:null, missing tokens) keep loading fine.
// `id: false` suppresses the subdocument `id` virtual, which would otherwise
// conflict with the real provider-subject `id` path.
const AuthProviderSchema = new Schema<IAuthProviders>(
  {
    strategy: { type: String, required: true, enum: Object.values(AuthStrategy) },
    id: { type: String, default: null },
    accessToken: { type: String },
    refreshToken: { type: String },
    // SAML-specific metadata
    samlNameId: { type: String },
    samlSessionIndex: { type: String },
    samlIdentityProviderId: { type: String },
    // Okta-specific metadata
    oktaIdentityProviderId: { type: String },
    // Whether accessToken/refreshToken are encrypted with SECRET_ENCRYPTION_KEY
    encrypted: { type: Boolean },
  },
  { _id: false, id: false }
);

const SystemFileEntrySchema = new Schema(
  {
    fileId: { type: String, required: true },
    enabled: { type: Boolean, default: true },
  },
  { _id: false }
);

const UserPreferencesSchema = new Schema(
  {
    language: { type: String },
    favoriteTags: { type: [String] },
    favoriteModelIds: { type: [String], default: [] },
    hiddenSurfaces: { type: [String], default: [] },
    fileBrowserViewMode: { type: String, enum: ['home', 'list', 'grid', 'tags'] },
    optiSessionId: { type: String, default: null },
    lastUsedTextModel: { type: String, default: null },
    lastUsedImageModel: { type: String, default: null },
    lastUsedImageEditModel: { type: String, default: null },
    showDebug: { type: Boolean },
    showHelp: { type: Boolean },
    maxVisibleLines: { type: Number },
    autoCollapseContent: { type: Boolean },
    enableAutoScroll: { type: Boolean },
    scrollbarWidth: { type: Number },
    experimentalFeatures: { type: Map, of: Boolean },
    contextTelemetryLevel: { type: String, enum: ['none', 'basic', 'enhanced'] },
    contextTelemetryConsentedAt: { type: Date },
    rechartsDisplayMode: { type: String, enum: ['inline', 'artifact'] },
    toolsCatalogCollapsed: { type: Boolean },
    docxTemplateFileId: { type: String, default: null },
    // Layer-2 Agent-mode preference. Drives the M4 classifier wire-up;
    // without persistence, the Smart Routing tri-state in
    // ExperimentalFeatureToggle silently reverts to 'off' on reload.
    agentModeDefault: { type: String, enum: ['off', 'auto', 'on'] },
    showFunTools: { type: Boolean },
    showSplashCards: { type: Boolean },
    desktopPromoDismissed: { type: Boolean },
    promptCacheTtl: { type: String, enum: ['5m', '1h'] },
    textSize: { type: Number, enum: [...TEXT_SIZES] },
    // Must stay in sync with PUSH_NOTIFICATION_CATEGORIES (@bike4mind/common). No defaults: absent means on.
    pushNotifications: {
      type: new Schema(
        {
          agent_completed: { type: Boolean },
          agent_failed: { type: Boolean },
          approval_needed: { type: Boolean },
          chat_completed: { type: Boolean },
          generation_ready: { type: Boolean },
          agent_message: { type: Boolean },
          session_handoff: { type: Boolean },
          brief_ready: { type: Boolean },
        },
        { _id: false }
      ),
    },
    // Validated by BriefScheduleSchema (@bike4mind/common) in PUT /api/v1/briefs/schedule. The general user
    // update rewrites the whole preferences object, so it can carry a stale copy back; see IUserPreferences.
    briefSchedule: {
      type: new Schema(
        {
          enabled: { type: Boolean },
          timeOfDay: { type: String },
          days: { type: [Number], default: undefined },
          timeZone: { type: String },
        },
        { _id: false }
      ),
    },
    busyBlockBrief: {
      type: new Schema({ enabled: { type: Boolean } }, { _id: false }),
    },
    // Must stay in sync with InterruptionFeedbackSchema (@bike4mind/common). Kept out of busyBlockBrief,
    // which setBusyBlocks overwrites whole.
    interruptionFeedback: {
      type: new Schema({ agent_completed: { type: Boolean }, agent_failed: { type: Boolean } }, { _id: false }),
    },
  },
  { _id: false }
);

const NotionConnectSchema = new Schema(
  {
    accessToken: { type: String, required: true, select: false },
    workspaceId: { type: String, required: true },
    workspaceName: { type: String, required: true },
    workspaceIcon: { type: String, required: false },
    botId: { type: String, required: true },
    owner: {
      type: {
        type: String,
        enum: ['user', 'workspace'],
        required: false,
      },
      user: {
        id: { type: String, required: false },
        name: { type: String, required: false },
        avatarUrl: { type: String, required: false },
        email: { type: String, required: false },
      },
    },
    connectedAt: { type: Date, default: Date.now },
    status: {
      type: String,
      enum: ['connected', 'needs_reconnect'],
      default: 'connected',
    },
    disconnectReason: { type: String, required: false },
    writeEnabled: { type: Boolean, default: false },
    rootPageId: { type: String, required: false },
    /** 'all' = full workspace access (legacy default), 'selected' = curated page list */
    accessMode: {
      type: String,
      enum: ['all', 'selected'],
      default: 'all',
    },
    /** Pages explicitly granted access. Children inherit unless excluded. */
    allowedPages: {
      type: [
        {
          id: { type: String, required: true },
          title: { type: String, required: true },
          type: { type: String, enum: ['page', 'database'], required: true },
          access: { type: String, enum: ['read', 'readwrite'], default: 'read' },
        },
      ],
      default: [],
    },
    /** Child page IDs explicitly excluded from inherited parent access */
    excludedPageIds: {
      type: [String],
      default: [],
    },
  },
  { _id: false }
);

const KeywordRoutingRuleSchema = new Schema(
  {
    keywords: { type: [String], required: true },
    notebookId: { type: String, required: true },
  },
  { _id: false }
);

/** Newest-first cap on the retained per-user moderation-hit log. */
export const MODERATION_HITS_RETAINED = 50;

const InterventionHoldSchema = new Schema(
  {
    decisionId: { type: String, required: true },
    detectionId: { type: String, required: true },
    tier: { type: String, enum: ['limit', 'verify', 'holdGrant', 'review'], required: true },
    policyVersion: { type: Number, required: true },
    reason: { type: String, required: true },
    appliedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    releasedAt: { type: Date, default: null },
    releasedBy: { type: String, default: null },
    creditsPerHour: { type: Number },
  },
  { _id: false }
);

const ModerationHitSchema = new Schema(
  {
    at: { type: Date, required: true },
    categories: { type: [String], default: [] },
    source: { type: String, enum: ['openai', 'bedrock', 'provider'], required: true },
    questId: { type: String, required: false },
    strike: { type: Boolean, required: false },
  },
  { _id: false }
);

const UserModerationSchema = new Schema(
  {
    hitCount: { type: Number, default: 0 },
    lastHitAt: { type: Date, default: null },
    hits: { type: [ModerationHitSchema], default: [] },
    status: {
      type: String,
      enum: ['active', 'throttled', 'suspend_pending', 'suspended'],
      default: 'active',
    },
    statusChangedAt: { type: Date, default: null },
    throttledUntil: { type: Date, default: null },
    appealedAt: { type: Date, default: null },
    appealText: { type: String, default: null },
  },
  { _id: false }
);

const UserThrottleSchema = new Schema(
  {
    tier: { type: String, enum: [...THROTTLE_TIERS], required: true },
    reason: { type: String, required: true },
    source: { type: String, enum: [...THROTTLE_SOURCES], required: true },
    changedAt: { type: Date, required: true },
    changedBy: { type: String, required: false },
  },
  { _id: false }
);

const UserDeletionSchema = new Schema(
  {
    requestedAt: { type: Date, required: true },
    scheduledFor: { type: Date, required: true },
    source: { type: String, enum: [...ACCOUNT_DELETION_SOURCES], required: true },
    requestedBy: { type: String, required: false },
    erasureScope: { type: Schema.Types.Mixed, required: false },
    purgeStartedAt: { type: Date, required: false },
    purgeLeaseId: { type: String, required: false },
    purgeLeaseExpiresAt: { type: Date, required: false },
  },
  { _id: false }
);

const UserRiskSignalSchema = new Schema(
  {
    type: {
      type: String,
      enum: [...USER_RISK_SIGNAL_TYPES],
      required: true,
    },
    at: { type: Date, required: true },
  },
  { _id: false }
);

/** An account's signup facts as automated containment reads them (UserRepository.findSignupLinkFacts). */
export type UserSignupLinkFacts = {
  id: string;
  createdAt: Date | null;
  signupIp: string | null;
  signupDatacenter: boolean | null;
  /** `otc`, `google`, `github`, ...; `email` when nothing more is recorded. */
  signupMethod: string;
  landingNotebookOwnerId: string | null;
};

/**
 * The signup and two-factor facts an advisory abuse assessment reads per account
 * (UserRepository.findAccountRiskProfiles). The caller reduces them to flags before anything leaves.
 */
export type UserAccountRiskProfile = {
  id: string;
  createdAt: Date | null;
  email: string | null;
  /** As findSignupLinkFacts reads it. */
  signupMethod: string;
  signupIp: string | null;
  signupJa4: string | null;
  signupAsnKnown: boolean;
  /** The signup ASN when known (a positive number); null otherwise. */
  signupAsn: number | null;
  signupDatacenter: boolean | null;
  signupWafAnonIp: boolean | null;
  /** Either factor (authenticator app or passkey) is on. */
  mfaEnabled: boolean;
  /** When the first factor's setup began; enabling follows within the same setup flow. */
  mfaSetupAt: Date | null;
};

/** An account that may share a signup trait with another (UserRepository.findSignupLinkCandidates). */
export type UserSignupLinkCandidate = UserLinkState & { signupIp: string | null; signupJa4: string | null };

/** An account as the payment-risk linked-account checks read it; the blocked fields match accountBlockReasons. */
export type UserLinkState = {
  id: string;
  name: string | null;
  email: string | null;
  createdAt: Date | null;
  isBanned: boolean;
  disputePending: boolean;
  moderation: { status: UserModerationStatus } | null;
  currentCredits: number;
};

// Approving never pays a held review tranche, so an account leaves the queue only once it is paid.
// Keep in sync with userService.isSignupGrantHeldForReview.
const heldReviewTrancheFilter: mongoose.QueryFilter<IUserDocument> = {
  'signupGrantAssessment.band': 'review',
  'signupGrantAssessment.status': 'evaluated',
  'signupGrant.stage': 'signup',
  $expr: { $lt: ['$signupGrant.creditsReleased', '$signupGrant.signupCredits'] },
};

/** `$type` repeats the partial index's filter, without which the planner cannot use it. */
export const overdueDeletionRequestFilter = (requestedBefore: Date) => ({
  'deletion.scheduledFor': { $type: 'date' as const },
  'deletion.requestedAt': { $lte: requestedBefore },
});

/** Same-mailbox peers listed per account (findSameMailboxPeers), so a mailbox on many accounts cannot blow up the read. */
export const SAME_MAILBOX_PEER_LIMIT = 500;

/** Back to personal credits with no choice on record, so the next organization joined can pay again. */
const RESET_PAYER = { $set: { organizationId: null }, $unset: { hasChosenPayer: 1 } } as const;

export class UserRepository extends BaseRepository<IUserDocument> implements IUserRepository {
  constructor(model: IUserModel) {
    super(model);
  }

  /** Remove the given group ids from EVERY user that has them (group-type revoke/delete). */
  async removeGroupsFromAllUsers(groupIds: string[]): Promise<void> {
    if (groupIds.length === 0) return;
    await this.model.updateMany({ groups: { $in: groupIds } }, { $pull: { groups: { $in: groupIds } } });
  }

  /** Sets the partner mark, or unsets the field for `null` (absent reads as customer). */
  async setAccountSegment(userId: string, accountSegment: UserAccountSegment | null): Promise<void> {
    await this.model.updateOne(
      { _id: userId },
      accountSegment ? { $set: { accountSegment } } : { $unset: { accountSegment: 1 } }
    );
  }

  async savePayerChoice(userId: string, organizationId: string | null): Promise<void> {
    await this.model.updateOne(
      { _id: userId },
      { $set: { organizationId, hasChosenPayer: true } },
      { runValidators: true }
    );
  }

  async fillPayerOnJoin(userId: string, organizationId: string): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, organizationId: null, hasChosenPayer: { $ne: true } },
      { $set: { organizationId } },
      { runValidators: true }
    );
    if (result.modifiedCount > 0) return true;

    const user = await this.model.findById(userId).select('organizationId').lean();
    if (!user?.organizationId) return false;
    // Imported here because OrganizationModel imports this module.
    const { organizationRepository } = await import('../infra/admin/OrganizationModel');
    const memberOrgIds = await organizationRepository.findMembershipOrgIds(userId);
    if (memberOrgIds.includes(String(user.organizationId))) return false;
    const replaced = await this.model.updateOne(
      { _id: userId, organizationId: user.organizationId },
      { $set: { organizationId }, $unset: { hasChosenPayer: 1 } },
      { runValidators: true }
    );
    return replaced.modifiedCount > 0;
  }

  async clearPayerForOrganization(userId: string, organizationId: string): Promise<void> {
    await this.model.updateOne({ _id: userId, organizationId }, RESET_PAYER, { runValidators: true });
  }

  async resetPayer(userId: string): Promise<void> {
    await this.model.updateOne({ _id: userId }, RESET_PAYER, { runValidators: true });
  }

  async clearOrganizationPointer(organizationId: string): Promise<void> {
    await this.model.updateMany({ organizationId }, RESET_PAYER, { runValidators: true });
  }

  async retireOrgServiceAccount(userId: string, organizationId: string): Promise<void> {
    await this.model.updateOne(
      { _id: userId, isSystem: true, serviceAccountOrganizationId: organizationId },
      { $set: { serviceAccountRetiredAt: new Date() } }
    );
  }

  /** Add one group id to one user (idempotent via $addToSet). */
  async addGroupToUser(userId: string, groupId: string): Promise<void> {
    await this.model.updateOne({ _id: userId }, { $addToSet: { groups: groupId } });
  }

  /** Merge tags into one user's tags (idempotent via $addToSet). No-op on an empty list. */
  async addTagsToUser(userId: string, tags: string[]): Promise<void> {
    if (tags.length === 0) return;
    // Legacy accounts can store null; $addToSet requires an array. The guard preserves concurrent tag additions.
    await this.model.updateOne({ _id: userId, tags: null }, { $set: { tags: [] } });
    await this.model.updateOne({ _id: userId }, { $addToSet: { tags: { $each: tags } } });
  }

  async clearPendingFreeCreditGrant(userId: string): Promise<IUserDocument | null> {
    await this.model.updateOne({ _id: userId, tags: null }, { $set: { tags: [] } });
    const user = await this.model.findOneAndUpdate(
      { _id: userId },
      { $pull: { tags: PENDING_FREE_CREDITS_TAG }, $set: { pendingCreditGrant: null } },
      { returnDocument: 'after' }
    );
    return user?.toJSON() ?? null;
  }

  async pullSystemFilesForUsers(userIds: string[], fileIds: string[]): Promise<void> {
    const ids = userIds.filter(id => mongoose.isObjectIdOrHexString(id));
    if (ids.length === 0 || fileIds.length === 0) return;
    await this.model.updateMany(
      { _id: { $in: ids }, 'systemFiles.fileId': { $in: fileIds } },
      { $pull: { systemFiles: { fileId: { $in: fileIds } } } }
    );
  }

  /** Remove one group id from one user. */
  async removeGroupFromUser(userId: string, groupId: string): Promise<void> {
    await this.model.updateOne({ _id: userId }, { $pull: { groups: groupId } });
  }

  /** Remove several group ids from one user (idempotent $pull). No-op on an empty list. */
  async removeGroupsFromUser(userId: string, groupIds: string[]): Promise<void> {
    if (groupIds.length === 0) return;
    await this.model.updateOne({ _id: userId }, { $pull: { groups: { $in: groupIds } } });
  }

  /** Member ids per group id in one aggregation (keyed by group id; absent = no members). */
  async findUserIdsByGroupIds(groupIds: string[]): Promise<Record<string, string[]>> {
    if (groupIds.length === 0) return {};
    // $addToSet, not $push: a user whose user.groups array holds a duplicate entry for the same
    // group (e.g. a pre-#1224 double-accept via the legacy group-invite path) would otherwise be
    // counted twice for that group. $addToSet makes memberCount correct by construction rather
    // than relying on every writer to dedupe user.groups itself.
    const rows = await this.model.aggregate<{ _id: string; userIds: string[] }>([
      { $match: { groups: { $in: groupIds } } },
      { $unwind: '$groups' },
      { $match: { groups: { $in: groupIds } } },
      { $group: { _id: '$groups', userIds: { $addToSet: { $toString: '$_id' } } } },
    ]);
    const membersByGroup: Record<string, string[]> = {};
    for (const row of rows) membersByGroup[row._id] = row.userIds;
    return membersByGroup;
  }

  async findAllByEmailsOrUsernames(emails: string[], usernames: string[]) {
    // Case-insensitive to match findByUsernameOrEmail below -- email/username are stored
    // verbatim (no lowercase transform), so a caller-typed case variant must still resolve.
    // Caveat for callers: uniqueness on this schema is case-SENSITIVE (username_1, email_1),
    // so two distinct real accounts differing only by case can both match one input string.
    // A caller that grants access based on a result here (sharingService/create.ts is the one
    // that does) must treat more than one match per input as ambiguous, not pick one silently.
    const result = await this.model
      .find({
        $or: [{ email: { $in: emails } }, { username: { $in: usernames } }],
      })
      .collation({ locale: 'en', strength: 2 });
    return result.map(d => d.toJSON());
  }

  async findByUsernameOrEmail(username: string, email?: string | null) {
    const escapedUsername = escapeRegExp(username);
    // Emailless accounts exist (OAuth signup with no provider-verified email), so a caller
    // with only a username must not turn this clause into `{ email: null }` - that would
    // match every account that has no email.
    const identity: Array<Record<string, unknown>> = [{ username: { $regex: `^${escapedUsername}$`, $options: 'i' } }];
    if (email) {
      identity.push({ email });
    }
    const query = { $or: identity };

    const result = await this.model.findOne(query).collation({ locale: 'en', strength: 2 }).select('+password');

    return result?.toJSON() ?? null;
  }

  async findByEmail(email: string) {
    return this.model.findOne({ email }).collation({ locale: 'en', strength: 2 });
  }

  async existsOtherUserWithEmail(email: string, excludeUserId?: string): Promise<boolean> {
    return this.existsOtherUserWithValue('email', email, excludeUserId);
  }

  async existsOtherUserWithUsername(username: string, excludeUserId?: string): Promise<boolean> {
    return this.existsOtherUserWithValue('username', username, excludeUserId);
  }

  // A regex rather than .collation(), for the reason given on existsOtherUserWithValue.
  // A null emailVerifiedAt is a legacy verified row from before the field was written.
  async existsVerifiedUserOnEmailDomain(domain: string, verifiedBefore: Date): Promise<boolean> {
    const normalized = domain.trim().toLowerCase();
    if (!normalized) return false;
    const filter = {
      email: { $regex: `[@.]${escapeRegExp(normalized)}\\s*$`, $options: 'i' },
      emailVerified: true,
      $or: [{ emailVerifiedAt: { $lte: verifiedBefore } }, { emailVerifiedAt: null }],
      isBanned: { $ne: true },
      isSystem: { $ne: true },
      deletedAt: { $exists: false },
    };
    return (await this.model.exists(filter)) !== null;
  }

  /**
   * Up to `limit` suspended accounts on the domain or its subdomains, with the category their suspension
   * recorded. Soft-deleted accounts count. isBanned's partial index keeps the scan to suspended accounts.
   */
  async findSuspendedOnEmailDomain(
    domain: string,
    limit: number
  ): Promise<{ userId: string; category: string | null }[]> {
    const normalized = domain.trim().toLowerCase();
    if (!normalized) return [];
    const docs = await this.model
      .find({ isBanned: true, email: { $regex: `[@.]${escapeRegExp(normalized)}\\s*$`, $options: 'i' } })
      .select('suspensionReasonCategory')
      .limit(limit)
      .maxTimeMS(2000)
      .lean<{ _id: mongoose.Types.ObjectId; suspensionReasonCategory?: string | null }[]>();
    return docs.map(doc => ({ userId: String(doc._id), category: doc.suspensionReasonCategory ?? null }));
  }

  // An anchored case-insensitive regex instead of .collation(), which DocumentDB lacked; collapsing
  // it into a collation lookup is a separate change. The \s* anchors also match legacy rows stored with surrounding whitespace. Soft-deleted rows count, because the unique index still covers them.
  private async existsOtherUserWithValue(
    field: 'email' | 'username',
    value: string,
    excludeUserId: string | undefined
  ): Promise<boolean> {
    const normalized = value.normalize('NFC').trim();
    if (!normalized) return false;
    const filter: Record<string, unknown> = {
      [field]: { $regex: `^\\s*${escapeRegExp(normalized)}\\s*$`, $options: 'i' },
    };
    if (excludeUserId) filter._id = { $ne: excludeUserId };
    return (await this.model.exists(filter)) !== null;
  }

  async findOrCreateByEmail(email: string, defaults: Partial<IUserDocument>): Promise<IUserDocument> {
    try {
      const doc = await this.model.findOneAndUpdate(
        { email },
        { $setOnInsert: { ...defaults, email } },
        { upsert: true, returnDocument: 'after' }
      );
      return doc!;
    } catch (err: unknown) {
      // E11000: concurrent upsert race - the other request won, fetch the existing row
      if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
        const existing = await this.model.findOne({ email });
        if (existing) return existing;
      }
      throw err;
    }
  }

  /** Rotate only the pending change that was read, preserving its original expiry. */
  async rotatePendingEmailToken(
    user: Pick<
      IUserDocument,
      'id' | 'pendingEmail' | 'pendingEmailToken' | 'pendingEmailSentAt' | 'pendingEmailExpires'
    >,
    tokenHash: string,
    expiresAt: Date,
    now: Date
  ): Promise<boolean> {
    if (expiresAt <= now) return false;
    const query = this.model.updateOne(
      {
        _id: user.id,
        pendingEmail: user.pendingEmail,
        pendingEmailToken: user.pendingEmailToken,
        pendingEmailSentAt: user.pendingEmailSentAt ?? null,
        pendingEmailExpires: user.pendingEmailExpires ?? null,
        pendingEmailUsed: { $ne: true },
      },
      { $set: { pendingEmailToken: tokenHash, pendingEmailSentAt: now, pendingEmailExpires: expiresAt } }
    );
    if (this._txn) query.session(this._txn);
    const result = await query;
    return result.modifiedCount === 1;
  }

  /** Takes the raw token from the email link; the stored value is its hash. */
  async findByEmailVerificationToken(token: string) {
    const values = emailTokenStoredValues(token);
    if (values.length === 0) return null;
    return this.model.findOne({ emailVerificationToken: { $in: values } });
  }

  /** Takes the raw token from the email link; the stored value is its hash. */
  async findByPendingEmailToken(token: string) {
    const values = emailTokenStoredValues(token);
    if (values.length === 0) return null;
    return this.model.findOne({ pendingEmailToken: { $in: values } });
  }

  async findByIdWithPassword(id: string): Promise<IUserDocument | null> {
    const result = await this.model.findOne({ _id: id }).select('+password');
    return result ? result.toJSON() : null;
  }

  async findByIdWithNotionToken(id: string): Promise<IUserDocument | null> {
    const result = await this.model.findOne({ _id: id }).select('+notionConnect.accessToken');
    return result ? result.toJSON() : null;
  }

  /**
   * Loads a user WITH the select:false MFA secrets - for server-side MFA verification only.
   * `mfa.totpSecret` and `mfa.pendingBackupCodes` come back decrypted; writing the snapshot back
   * re-encrypts them (see encryptTotpSecretInUpdate), so snapshot writers never persist the plaintext.
   */
  async findByIdWithMfaSecrets(id: string): Promise<IUserDocument | null> {
    const result = await this.model
      .findOne({ _id: id })
      .select('+mfa.totpSecret +mfa.backupCodes +mfa.pendingBackupCodes');
    if (!result) return null;
    const user: IUserDocument = result.toJSON();
    if (user.mfa?.totpSecret) {
      user.mfa.totpSecret = decryptAtRest(user.mfa.totpSecret);
    }
    if (user.mfa?.pendingBackupCodes) {
      user.mfa.pendingBackupCodes = decryptAtRest(user.mfa.pendingBackupCodes);
    }
    return user;
  }

  /**
   * Atomically increment the MFA failed-attempt counter and conditionally set the lockout.
   * Uses a two-stage MongoDB aggregation pipeline update so the increment and lockout write
   * are a single atomic operation - a read-modify-write would allow concurrent requests to
   * each read the same count and undercount failures, defeating the 3-strike lockout.
   */
  async atomicRecordMfaFailedAttempt(userId: string): Promise<IUserDocument | null> {
    const now = new Date();
    const result = await this.model.findOneAndUpdate({ _id: userId }, mfaAttemptPipeline(now), {
      returnDocument: 'after',
      updatePipeline: true,
    });
    return result ? result.toJSON() : null;
  }

  /**
   * Book an MFA attempt BEFORE the code is compared, refusing while the user is locked out.
   * Counting only after a failed compare lets a burst of concurrent guesses all pass the lockout
   * check first; reserving up front caps the codes compared per window at MFA_MAX_FAILED_ATTEMPTS.
   * A successful verify clears the counter in its own write.
   */
  async atomicReserveMfaAttempt(userId: string): Promise<{ reserved: boolean; user: IUserDocument | null }> {
    const now = new Date();
    const result = await this.model.findOneAndUpdate(
      { _id: userId, $or: [{ 'mfa.lockedUntil': null }, { 'mfa.lockedUntil': { $lte: now } }] },
      mfaAttemptPipeline(now),
      { returnDocument: 'after', updatePipeline: true }
    );
    if (result) return { reserved: true, user: result.toJSON() };
    // Locked (or gone): report the current lockout state without counting another attempt.
    const current = await this.model.findOne({ _id: userId });
    return { reserved: false, user: current ? current.toJSON() : null };
  }

  /**
   * Record `step` as the last accepted TOTP time step, only if it is newer than the stored one.
   * Returns false when the step was already used, so a code cannot be replayed within its window.
   */
  async atomicClaimTotpStep(userId: string, step: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, $or: [{ totpLastStep: null }, { totpLastStep: { $lt: step } }] },
      { $set: { totpLastStep: step } }
    );
    return result.modifiedCount === 1;
  }

  async restoreReleasedGrantState(
    userId: string,
    input: { creditsReleased: number | null; set: Partial<IUserDocument>; unset: (keyof IUserDocument)[] }
  ): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        _id: userId,
        ...(input.creditsReleased === null
          ? { signupGrant: { $exists: false } }
          : { 'signupGrant.creditsReleased': input.creditsReleased }),
      },
      {
        $set: input.set,
        ...(input.unset.length ? { $unset: Object.fromEntries(input.unset.map(key => [key, ''])) } : {}),
      }
    );
    return result.matchedCount === 1;
  }

  async markInviteBonusPaid(userId: string, credits: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, signupGrant: { $type: 'object' }, 'signupGrant.inviteBonusPaid': { $exists: false } },
      { $set: { 'signupGrant.inviteBonusPaid': credits } }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Claim the one free-credit grant allowed per inbox (canonicalizeEmail of the account's email).
   * True when this account holds the claim, including from an earlier attempt, so a retried grant
   * stays idempotent; false when another account already holds it. The unique
   * freeCreditClaimEmail_1 index makes the claim atomic across concurrent signups; the pre-check
   * covers a deployment whose index has not been built yet. An account without a usable email has
   * nothing to dedupe on and is allowed.
   */
  async claimFreeCreditGrant(userId: string): Promise<boolean> {
    const user = await this.model.findById(userId, { email: 1, freeCreditClaimEmail: 1 }).lean();
    if (!user) return false;
    if (user.freeCreditClaimEmail) return true;
    const claimEmail = user.email ? canonicalizeEmail(user.email) : null;
    if (!claimEmail) return true;

    if (await this.model.exists({ freeCreditClaimEmail: claimEmail, _id: { $ne: userId } })) return false;
    try {
      const result = await this.model.updateOne(
        { _id: userId, freeCreditClaimEmail: null },
        { $set: { freeCreditClaimEmail: claimEmail } }
      );
      // A zero-match update means a concurrent call for this same account claimed first.
      return result.modifiedCount === 1 || result.matchedCount === 0;
    } catch (error) {
      if (isDuplicateKeyError(error)) return false;
      throw error;
    }
  }

  /**
   * Remove `codeHash` from the stored backup codes, only if it is still present. Returns true
   * exactly once per code, so a backup code cannot be consumed by two requests at once. A
   * whole-document write from a pre-read snapshot would instead restore a code another request
   * had already spent, so consumption must be this targeted `$pull`.
   */
  async atomicConsumeBackupCode(userId: string, codeHash: string): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, 'mfa.backupCodes': codeHash },
      { $pull: { 'mfa.backupCodes': codeHash } }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Enable MFA only if the stored secret is still the one just verified (`totpSecret`) and MFA is
   * still disabled. Two concurrent enrollments can otherwise interleave so that a code checked
   * against the first secret enables the second: the authenticator holds one secret and the user
   * is locked out. Matching on the verified secret makes the write refuse instead.
   *
   * The stored secret is random-IV ciphertext, so `totpSecret` (plaintext) can never match it in a
   * filter. Decrypt-compare first, then condition the write on the exact stored value: a concurrent
   * re-setup writes fresh ciphertext, so the compare-and-set still refuses.
   */
  async atomicEnableMfa(
    userId: string,
    totpSecret: string,
    hashedBackupCodes?: string[]
  ): Promise<IUserDocument | null> {
    const current = await this.model
      .findOne({ _id: userId })
      .select('+mfa.totpSecret')
      .lean<{ mfa?: { totpSecret?: string } }>();
    const storedSecret = current?.mfa?.totpSecret;
    if (!storedSecret || decryptAtRest(storedSecret) !== totpSecret) return null;

    const result = await this.model.findOneAndUpdate(
      { _id: userId, 'mfa.totpSecret': storedSecret, 'mfa.totpEnabled': false },
      {
        $set: {
          'mfa.totpEnabled': true,
          'mfa.failedAttempts': 0,
          'mfa.lastUsedAt': new Date(),
          // Passed when the setup kept an existing factor's codes live (see setupMFA).
          ...(hashedBackupCodes ? { 'mfa.backupCodes': hashedBackupCodes } : {}),
          updatedAt: new Date(),
        },
        $unset: { 'mfa.lastFailedAttempt': 1, 'mfa.lockedUntil': 1, 'mfa.pendingBackupCodes': 1 },
      },
      { returnDocument: 'after' }
    );
    return result ? result.toJSON() : null;
  }

  async atomicEnablePasskeyMfa(userId: string, hashedBackupCodes: string[]): Promise<IUserDocument | null> {
    const now = new Date();
    // A pipeline update, because `mfa` is usually null here: a dotted $set cannot create a field
    // inside null, and a whole-`mfa` $set has no totpSecret, so stripSecretlessMfaFromUpdate would
    // drop it. $literal keeps the stored values from being read as expressions.
    const result = await this.model.findOneAndUpdate(
      { _id: userId, 'mfa.totpEnabled': { $ne: true }, 'mfa.passkeyEnabled': { $ne: true } },
      [
        {
          $set: {
            mfa: {
              $mergeObjects: [
                { $ifNull: ['$mfa', {}] },
                {
                  $literal: {
                    passkeyEnabled: true,
                    totpEnabled: false,
                    backupCodes: hashedBackupCodes,
                    setupAt: now,
                    lastUsedAt: now,
                    failedAttempts: 0,
                  },
                },
              ],
            },
            updatedAt: now,
          },
        },
        { $unset: ['mfa.totpSecret', 'mfa.pendingBackupCodes', 'mfa.lastFailedAttempt', 'mfa.lockedUntil'] },
      ],
      { returnDocument: 'after', updatePipeline: true }
    );
    return result ? result.toJSON() : null;
  }

  async findByStripeCustomerId(stripeCustomerId: string) {
    const result = await this.model.findOne({ stripeCustomerId });
    return result?.toJSON() ?? null;
  }

  /** The fields that decide whether an account is internal (isInternalActor), for the given ids. */
  async findInternalActorFields(ids: string[]) {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const rows = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('email isAdmin isSystem isSynthetic isInternal emailVerified serviceAccountOrganizationId')
      .lean();
    return rows.map(row => ({ ...row, id: String(row._id) }));
  }

  async findByIds(ids: string[]) {
    // Drop ids that are not ObjectId-shaped BEFORE convertIds - an unguarded `new ObjectId(id)` throws
    // on anything not 24-hex, which would 500 any caller that passes a non-user id (e.g. a Slack or
    // agent principal id from the lake access trail). A malformed id can never match a real _id anyway.
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    return this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('name email emailVerified username lastActiveAt isOnline photoUrl');
  }

  /**
   * What the admin integration-demand requester list shows per user: name, email and the
   * organization the user belongs to today, plus whether the account is soft-deleted (a
   * `deletedAt` is set). Inclusion projection only; a deleted account is returned, not filtered,
   * so the caller can blank it rather than lose the row.
   */
  async findRequesterProfilesByIds(
    ids: string[]
  ): Promise<Array<{ id: string; name?: string; email?: string; organizationId: string | null; deleted: boolean }>> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('name email organizationId deletedAt')
      .lean<
        Array<{
          _id: mongoose.Types.ObjectId;
          name?: string;
          email?: string;
          organizationId?: mongoose.Types.ObjectId | null;
          deletedAt?: Date | null;
        }>
      >();
    return docs.map(doc => ({
      id: String(doc._id),
      name: doc.name,
      email: doc.email,
      organizationId: doc.organizationId ? String(doc.organizationId) : null,
      deleted: !!doc.deletedAt,
    }));
  }

  async findAdminTargetsByIds(ids: string[]) {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('email username isAdmin adminPermissions adminRoleIds')
      .lean();
    return docs.map(d => ({
      id: String(d._id),
      email: d.email ?? undefined,
      username: d.username ?? undefined,
      isAdmin: d.isAdmin ?? undefined,
      adminPermissions: d.adminPermissions ? [...d.adminPermissions] : undefined,
      adminRoleIds: d.adminRoleIds?.map(String),
    }));
  }

  /**
   * Emailed users among `ids`, excluding any that carry `deletedAt` (mirrors the same guard
   * `findBySlackUserId` applies) - narrower than `findByIds` so a notification addressee
   * resolver never mails an emailless account.
   */
  async findActiveEmailsByIds(ids: string[]): Promise<Array<{ id: string; email: string }>> {
    if (ids.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(ids) }, deletedAt: { $exists: false }, email: { $nin: [null, ''] } })
      .select('email')
      .lean({ virtuals: true });
    return docs.map(d => ({ id: String(d._id), email: String(d.email) }));
  }

  async findActiveAdminEmails(limit: number): Promise<Array<{ id: string; email: string }>> {
    const docs = await this.model
      .find({
        isAdmin: true,
        isSystem: { $ne: true },
        isBanned: { $ne: true },
        deletedAt: { $exists: false },
        deletion: null,
        email: { $nin: [null, ''] },
      })
      .sort({ _id: 1 })
      .limit(limit)
      .select('email')
      .lean({ virtuals: true });
    return docs.map(d => ({ id: String(d._id), email: String(d.email) }));
  }

  async findDigestRecipientsByIds(ids: string[]): Promise<LakeDigestRecipient[]> {
    if (ids.length === 0) return [];
    const docs = await this.model
      .find({
        _id: { $in: convertIds(ids) },
        deletedAt: { $exists: false },
        deletion: null,
        emailVerified: true,
        isBanned: { $ne: true },
        email: { $nin: [null, ''] },
      })
      .select('email isAdmin tags lastCreditsPurchasedAt serviceAccountOrganizationId')
      .lean({ virtuals: true });
    return docs.map(d => ({
      id: String(d._id),
      email: String(d.email),
      isAdmin: d.isAdmin === true,
      tags: Array.isArray(d.tags) ? d.tags.map(String) : [],
      lastCreditsPurchasedAt: d.lastCreditsPurchasedAt ?? null,
      serviceAccountOrganizationId: d.serviceAccountOrganizationId ? String(d.serviceAccountOrganizationId) : null,
    }));
  }

  /** Accounts whose self-serve deletion grace period ended at or before `now`, oldest first; served by user_deletion_scheduledFor. */
  async findDeletionDueUserIds(now: Date, limit: number): Promise<string[]> {
    const docs = await this.model
      // $type repeats the partial index's filter, without which the planner cannot use it.
      .find({ 'deletion.scheduledFor': { $type: 'date', $lte: now } })
      .select('_id')
      .sort({ 'deletion.scheduledFor': 1 })
      .limit(limit)
      .lean();
    return docs.map(d => String(d._id));
  }

  /** Deletion requests made at or before `requestedBefore` whose row still exists, i.e. not yet erased or cancelled. */
  async countOverdueDeletionRequests(requestedBefore: Date): Promise<number> {
    return this.model.countDocuments(overdueDeletionRequestFilter(requestedBefore));
  }

  /** Stamps IUser.signupLanding once; a later call never overwrites it. */
  async recordSignupLanding(userId: string, notebookOwnerId: string, capturedAt: Date): Promise<void> {
    await this.model.updateOne(
      { _id: convertIds([userId])[0], signupLanding: null },
      { $set: { signupLanding: { notebookOwnerId, capturedAt } } }
    );
  }

  /** The signup facts automated containment reads per account; ids that are not users are absent. */
  async findSignupLinkFacts(ids: string[]): Promise<UserSignupLinkFacts[]> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select(
        'createdAt signupMeta.ip signupMeta.isDatacenter acquisition.signupMethod authProviders.strategy signupLanding'
      )
      .lean();
    return docs.map(doc => ({
      id: String(doc._id),
      createdAt: doc.createdAt ?? null,
      signupIp: doc.signupMeta?.ip ?? null,
      signupDatacenter: doc.signupMeta?.isDatacenter ?? null,
      // acquisition is consent-gated; the first auth provider is the durable fallback, as the users list reads it.
      signupMethod: doc.acquisition?.signupMethod ?? doc.authProviders?.[0]?.strategy ?? 'email',
      landingNotebookOwnerId: doc.signupLanding?.notebookOwnerId ?? null,
    }));
  }

  /**
   * Accounts that signed up from this exact IP, newest first, leaving out excludeId when given;
   * served by user_signupMeta_ip.
   */
  async findIdsBySignupIp(ip: string, excludeId: string | undefined, limit: number): Promise<string[]> {
    const docs = await this.model
      .find({ 'signupMeta.ip': ip, ...(excludeId ? { _id: { $ne: convertIds([excludeId])[0] } } : {}) })
      .select('_id')
      .sort({ _id: -1 })
      .limit(limit)
      .maxTimeMS(2000)
      .lean();
    return docs.map(d => String(d._id));
  }

  /** Signup and two-factor facts per id; ids that are not users are absent. */
  async findAccountRiskProfiles(ids: string[]): Promise<UserAccountRiskProfile[]> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select(
        'createdAt email signupMeta.ip signupMeta.ja4 signupMeta.asn signupMeta.isDatacenter signupMeta.wafAnonIp ' +
          'acquisition.signupMethod authProviders.strategy mfa.totpEnabled mfa.passkeyEnabled mfa.setupAt'
      )
      .lean();
    return docs.map(doc => ({
      id: String(doc._id),
      createdAt: doc.createdAt ?? null,
      email: doc.email ?? null,
      signupMethod: doc.acquisition?.signupMethod ?? doc.authProviders?.[0]?.strategy ?? 'email',
      signupIp: doc.signupMeta?.ip ?? null,
      signupJa4: doc.signupMeta?.ja4 ?? null,
      signupAsnKnown: typeof doc.signupMeta?.asn === 'number' && doc.signupMeta.asn > 0,
      signupAsn: typeof doc.signupMeta?.asn === 'number' && doc.signupMeta.asn > 0 ? doc.signupMeta.asn : null,
      signupDatacenter: doc.signupMeta?.isDatacenter ?? null,
      signupWafAnonIp: doc.signupMeta?.wafAnonIp ?? null,
      mfaEnabled: doc.mfa?.totpEnabled === true || doc.mfa?.passkeyEnabled === true,
      mfaSetupAt: doc.mfa?.setupAt ?? null,
    }));
  }

  /**
   * Accounts created in [from, to] that share the signup IP, the signup JA4, a mailbox (any
   * `+tag` of `mailbox.local` at any of `mailbox.domains`, dots ignored for Gmail) or a mail domain with the caller's account. Each
   * criterion is optional; with none, nothing is read. Bounded by `limit` and the createdAt range.
   */
  async findSignupLinkCandidates(input: {
    excludeIds: string[];
    from: Date;
    to: Date;
    ip: string | null;
    ja4: string | null;
    mailbox: { local: string; domains: string[]; ignoreDots: boolean } | null;
    mailDomain: string | null;
    limit: number;
  }): Promise<UserSignupLinkCandidate[]> {
    const criteria: Record<string, unknown>[] = [];
    if (input.ip) criteria.push({ 'signupMeta.ip': input.ip });
    if (input.ja4) criteria.push({ 'signupMeta.ja4': input.ja4 });
    if (input.mailbox) {
      const local = [...input.mailbox.local].map(escapeRegExp).join(input.mailbox.ignoreDots ? '\\.?' : '');
      const domains = input.mailbox.domains.map(escapeRegExp).join('|');
      criteria.push({ email: { $regex: `^${local}(\\+[^@]*)?@(${domains})$`, $options: 'i' } });
    }
    if (input.mailDomain) criteria.push({ email: { $regex: `@${escapeRegExp(input.mailDomain)}$`, $options: 'i' } });
    if (criteria.length === 0) return [];
    const excluded = convertIds(input.excludeIds.filter(id => mongoose.Types.ObjectId.isValid(id)));
    const docs = await this.model
      .find({ createdAt: { $gte: input.from, $lte: input.to }, _id: { $nin: excluded }, $or: criteria })
      .select(
        'name email createdAt isBanned disputePending moderation.status signupMeta.ip signupMeta.ja4 currentCredits'
      )
      .limit(input.limit)
      .maxTimeMS(2000)
      .lean();
    return docs.map(d => ({
      id: String(d._id),
      name: d.name ?? null,
      email: d.email ?? null,
      createdAt: d.createdAt ?? null,
      isBanned: d.isBanned ?? false,
      disputePending: d.disputePending ?? false,
      moderation: d.moderation?.status ? { status: d.moderation.status } : null,
      signupIp: d.signupMeta?.ip ?? null,
      signupJa4: d.signupMeta?.ja4 ?? null,
      currentCredits: d.currentCredits ?? 0,
    }));
  }

  /**
   * The mailboxKey of each of `ids`: the stored key, else the key of its email (an account the backfill
   * has not reached yet). `stored` says whether the account itself is in the mailboxKey index.
   */
  private async mailboxKeysOf(ids: string[]): Promise<Map<string, { key: string; stored: boolean }>> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return new Map();
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('email mailboxKey')
      .lean<{ _id: mongoose.Types.ObjectId; email?: string | null; mailboxKey?: string | null }[]>();
    return new Map(
      docs.flatMap(doc => {
        const key = doc.mailboxKey ?? mailboxKeyOf(doc.email);
        return key ? [[String(doc._id), { key, stored: !!doc.mailboxKey }] as const] : [];
      })
    );
  }

  /**
   * For each of `ids`, how many other accounts' email reaches the same inbox (mailboxKey), counted per
   * mailbox so one large group cannot crowd out the others. Soft-deleted accounts are counted, as on the
   * user card (findSameMailboxPeers). Ids with no such account are absent.
   */
  async countSameMailboxPeers(ids: string[]): Promise<Map<string, number>> {
    const keysById = await this.mailboxKeysOf(ids);
    if (keysById.size === 0) return new Map();
    const groups = await this.model
      .aggregate<{ _id: string; count: number }>([
        { $match: { mailboxKey: { $in: [...new Set([...keysById.values()].map(({ key }) => key))] } } },
        { $group: { _id: '$mailboxKey', count: { $sum: 1 } } },
      ])
      .option({ maxTimeMS: 2000 });
    const countByKey = new Map(groups.map(group => [group._id, group.count]));
    const result = new Map<string, number>();
    for (const [id, { key, stored }] of keysById) {
      // An account whose key is not stored yet is not in its own group.
      const others = (countByKey.get(key) ?? 0) - (stored ? 1 : 0);
      if (others > 0) result.set(id, others);
    }
    return result;
  }

  /**
   * The other accounts whose email reaches the same inbox as `id` (mailboxKey), oldest first, at most
   * `limit`. Ids only: the address never leaves this method. Soft-deleted accounts are included.
   */
  async findSameMailboxPeers(
    id: string,
    limit = SAME_MAILBOX_PEER_LIMIT
  ): Promise<{ ids: string[]; truncated: boolean }> {
    const key = (await this.mailboxKeysOf([id])).get(id)?.key;
    if (!key) return { ids: [], truncated: false };
    const peers = await this.model
      .find({ mailboxKey: key, _id: { $ne: new mongoose.Types.ObjectId(id) } })
      .select('_id')
      .sort({ _id: 1 })
      .limit(limit + 1)
      .maxTimeMS(2000)
      .lean<{ _id: mongoose.Types.ObjectId }[]>();
    return { ids: peers.slice(0, limit).map(peer => String(peer._id)), truncated: peers.length > limit };
  }

  /** `lastCreditsPurchasedAt` per id (the purchase half of paid standing); ids that are not users are absent. */
  async findCreditPurchaseStamps(ids: string[]): Promise<Map<string, Date | null>> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return new Map();
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('lastCreditsPurchasedAt')
      .lean();
    return new Map(docs.map(doc => [String(doc._id), doc.lastCreditsPurchasedAt ?? null]));
  }

  /** Who `ids` are and whether each is blocked, for the payment-risk linked-account checks. */
  async findLinkStatesByIds(ids: string[]): Promise<UserLinkState[]> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } })
      .select('name email createdAt isBanned disputePending moderation.status currentCredits')
      .lean();
    return docs.map(d => ({
      id: String(d._id),
      name: d.name ?? null,
      email: d.email ?? null,
      createdAt: d.createdAt ?? null,
      isBanned: d.isBanned ?? false,
      disputePending: d.disputePending ?? false,
      moderation: d.moderation?.status ? { status: d.moderation.status } : null,
      currentCredits: d.currentCredits ?? 0,
    }));
  }

  /**
   * Whether each user's staged signup grant has paid any credits; users without a staged grant (created
   * before grants were staged) or with one still pending email verification (nothing released yet) are absent.
   */
  async signupGrantReceivedByIds(ids: string[]): Promise<Record<string, boolean>> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return {};
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) }, signupGrant: { $exists: true, $ne: null } })
      .select('signupGrant.stage signupGrant.creditsReleased')
      .lean();
    return Object.fromEntries(
      docs
        .filter(doc => doc.signupGrant?.stage !== 'pending_email')
        .map(doc => [String(doc._id), (doc.signupGrant?.creditsReleased ?? 0) > 0])
    );
  }

  async searchCollections(
    userId: string,
    options: { page: number; limit: number; search: string; type?: CollectionType },
    deps: { findSessionIdsByUserId: (userId: string) => Promise<string[]> }
  ): Promise<PaginatedResponse<Collection>> {
    const { page, limit, search, type } = options;

    const { pipeline, facetStages } = await buildCollectionSearchPipeline(
      { userId, page, limit, search, type },
      { findSessionIdsByUserId: deps.findSessionIdsByUserId }
    );

    const result = await this.model.aggregate([...pipeline, { $facet: facetStages }] as unknown as PipelineStage[]);

    const totalCount = result[0]?.totalCount?.[0]?.count ?? 0;
    const totalPages = Math.ceil(totalCount / limit);
    const collections = result[0]?.collections ?? [];

    return {
      data: collections,
      meta: {
        totalPages,
        currentPage: page,
        total: totalCount,
      },
    };
  }

  async incrementCredits(userId: string, credits: number, options?: { updateLastCreditsPurchasedAt?: boolean }) {
    Logger.debug('Incrementing credits', { userId, credits });
    const result = await this.model.findOneAndUpdate(
      { _id: userId },
      {
        $inc: { currentCredits: credits },
        $set: {
          ...(options?.updateLastCreditsPurchasedAt ? { lastCreditsPurchasedAt: new Date() } : {}),
        },
      },
      { returnDocument: 'after' }
    );
    return result;
  }

  /** See ICreditHolderCappedIncrement. */
  async incrementCreditsCapped(
    userId: string,
    credits: number,
    cap: number,
    options: Parameters<IUserRepository['incrementCreditsCapped']>[3]
  ) {
    return incrementCreditsCapped(this.model, userId, credits, cap, options);
  }

  /**
   * See IUserOwnedAgentCredits. Loaded on first use, so importing this model does not compile the
   * Agent model.
   */
  async ownedAgentCredits(userId: string): Promise<number> {
    const { agentRepository } = await import('../ai/AgentModel');
    return agentRepository.sumCreditsByUserId(userId);
  }

  /**
   * Clears lastCreditsPurchasedAt only while it still equals `stamp`, so a purchase landing after the
   * caller read it (which rewrites the stamp) survives. Resolves whether the stamp was cleared.
   */
  async clearPurchaseStampIfUnchanged(userId: string, stamp: Date): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, lastCreditsPurchasedAt: stamp },
      { $set: { lastCreditsPurchasedAt: null } }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Debit up to `credits` without taking the balance below zero, in one atomic update: a balance
   * that cannot cover the whole debit is taken to zero (a negative one is left as is). Resolves the
   * credits actually debited, 0 for a missing user, so the caller can see and act on a shortfall.
   */
  async decrementCreditsFloored(userId: string, credits: number): Promise<number> {
    const available = { $max: [{ $ifNull: ['$currentCredits', 0] }, 0] };
    const before = await this.model.findOneAndUpdate(
      { _id: userId },
      [
        {
          $set: {
            currentCredits: { $subtract: [{ $ifNull: ['$currentCredits', 0] }, { $min: [credits, available] }] },
          },
        },
      ],
      { returnDocument: 'before', projection: { currentCredits: 1 }, updatePipeline: true }
    );
    if (!before) return 0;
    return Math.min(credits, Math.max(before.currentCredits ?? 0, 0));
  }

  /** Debits `credits` in one atomic update only when the balance covers all of it; false leaves it untouched. */
  async decrementCreditsIfCovered(userId: string, credits: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, currentCredits: { $gte: credits } },
      { $inc: { currentCredits: -credits } }
    );
    return result.modifiedCount === 1;
  }

  async incrementCurrentStorage(userId: string, count: number): Promise<void> {
    await this.model.findByIdAndUpdate(
      userId,
      [
        {
          $set: {
            currentStorageSize: { $max: [0, { $add: [{ $ifNull: ['$currentStorageSize', 0] }, count] }] },
          },
        },
      ],
      { returnDocument: 'after', updatePipeline: true }
    );
  }

  async setCurrentStorageIfUnchanged(userId: string, expected: number, next: number): Promise<boolean> {
    // `null` also matches a missing field, which every reader treats as 0.
    const counterFilter = expected === 0 ? { $in: [0, null] } : expected;
    const res = await this.model.updateOne(
      { _id: userId, currentStorageSize: counterFilter },
      { $set: { currentStorageSize: next } }
    );
    return res.matchedCount === 1;
  }

  async setPlanStorageLimit(userId: string, planStorageLimitMb: number): Promise<boolean> {
    return this.writePlanStorageLimit(userId, planStorageLimitMb);
  }

  /**
   * Drops the plan allowance once the subscription that granted it has ended, so the enforced
   * `storageLimit` falls back to the manual override, or to DEFAULT_STORAGE_LIMIT_MB without one.
   * Files already stored are untouched: a user left over the new limit can still read and delete,
   * and the upload checks refuse anything that would add to the usage.
   */
  async clearPlanStorageLimit(userId: string): Promise<boolean> {
    return this.writePlanStorageLimit(userId, null);
  }

  private async writePlanStorageLimit(userId: string, planStorageLimitMb: number | null): Promise<boolean> {
    if (!mongoose.isValidObjectId(userId)) return false;
    type StorageSnapshot = {
      storageLimitOverride?: number | null;
      planStorageLimit?: number | null;
      storageLimit?: number | null;
      __v?: number;
    };
    const fields = ['storageLimitOverride', 'planStorageLimit', 'storageLimit', '__v'] as const;
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await this.model
        .findById(userId, { storageLimitOverride: 1, planStorageLimit: 1, storageLimit: 1, __v: 1 })
        .lean<StorageSnapshot>();
      if (!snapshot) return false;
      // Preserve a legacy custom limit before retiring the missing-override fallback. Field
      // presence matters: an explicit null means use the plan, and zero is a manual override.
      const override = Object.hasOwn(snapshot, 'storageLimitOverride')
        ? (snapshot.storageLimitOverride ?? null)
        : snapshot.storageLimit == null || snapshot.storageLimit === DEFAULT_STORAGE_LIMIT_MB
          ? null
          : snapshot.storageLimit;
      const result = await this.model.updateOne(
        {
          _id: userId,
          $and: fields.map(field => ({
            [field]: Object.hasOwn(snapshot, field) ? { $eq: snapshot[field], $exists: true } : { $exists: false },
          })),
        },
        {
          $set: {
            storageLimitOverride: override,
            planStorageLimit: planStorageLimitMb,
            storageLimit: override ?? planStorageLimitMb ?? DEFAULT_STORAGE_LIMIT_MB,
          },
          // Even an equal-quantity grant must write: this fences a concurrent release's
          // subscription snapshot. Timestamp changes alone can be elided in the same millisecond.
          $inc: { __v: 1 },
        },
        { runValidators: true }
      );
      if (result.matchedCount === 1) return true;
      // Native transaction errors deliberately propagate so the entire transaction can retry.
    }
    throw new ConflictError('Storage allowance changed concurrently; retry the operation');
  }

  async findCurrentStorageSize(userId: string): Promise<number | null> {
    if (!mongoose.isValidObjectId(userId)) return null;
    const row = await this.model
      .findById(userId, { currentStorageSize: 1 })
      .lean<{ currentStorageSize?: number | null }>();
    return row ? (row.currentStorageSize ?? 0) : null;
  }

  async listUserIdsAfter(afterId: string | null, limit: number): Promise<string[]> {
    const rows = await this.model
      .find(afterId ? { _id: { $gt: afterId } } : {}, { _id: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean<Array<{ _id: unknown }>>();
    return rows.map(row => String(row._id));
  }

  // Unindexed on purpose: only the self-host help-lake bootstrap calls it, and only until that lake exists.
  // `_id` order is creation order and, unlike createdAt, is never null.
  async findOldestActiveAdminId(): Promise<string | null> {
    const row = await this.model
      .findOne({ isAdmin: true, isBanned: { $ne: true }, deletedAt: { $exists: false } }, { _id: 1 })
      .sort({ _id: 1 })
      .lean<{ _id: unknown }>();
    return row ? String(row._id) : null;
  }

  /**
   * Charge `count` referrals (atomic, floored at zero) and record the invites they created, so a
   * concurrent change to either field is not reverted. Two writes: a pipeline update can't use
   * `$addToSet`, and pipeline values skip Mongoose's ObjectId casting. The invites are recorded
   * first so a failure between the writes under-charges rather than spending quota with no invite.
   * @deprecated Use reserveReferrals before side effects and settleReferrals afterward.
   */
  async recordReferrals(userId: string, count: number, newInviteIds: string[]): Promise<void> {
    if (newInviteIds.length > 0) {
      await this.model.updateOne({ _id: userId }, { $addToSet: { regInvites: { $each: newInviteIds } } });
    }
    await this.model.updateOne(
      { _id: userId },
      [
        {
          $set: {
            numReferralsAvailable: { $max: [0, { $subtract: [{ $ifNull: ['$numReferralsAvailable', 0] }, count] }] },
          },
        },
      ],
      { updatePipeline: true }
    );
  }

  async reserveReferrals(userId: string, count: number): Promise<boolean> {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid referral reservation count');
    const result = await this.model.updateOne(
      { _id: userId, numReferralsAvailable: { $gte: count } },
      { $inc: { numReferralsAvailable: -count } }
    );
    return result.matchedCount === 1;
  }

  /**
   * Refund only failures before a usable invite exists; delivery failures retain their charge.
   * The refund is a relative $inc not bounded by the current allowance, and it is not idempotent:
   * callers must not retry it.
   */
  async settleReferrals(userId: string, refundCount: number, newInviteIds: string[]): Promise<void> {
    if (!Number.isSafeInteger(refundCount) || refundCount < 0) throw new Error('Invalid referral refund count');
    const result = await this.model.updateOne(
      { _id: userId },
      {
        $inc: { numReferralsAvailable: refundCount },
        $addToSet: { regInvites: { $each: newInviteIds } },
      }
    );
    if (result.matchedCount !== 1) throw new NotFoundError(`User ${userId} not found`);
  }

  async incrementTokenVersion(userId: string): Promise<number> {
    const updated = await this.model.findByIdAndUpdate(
      userId,
      { $inc: { tokenVersion: 1 } },
      { returnDocument: 'after' }
    );
    // A null result means the user was deleted between the caller's findById and this $inc.
    // Falling back to 0 would report a successful revoke that never happened - fail loudly instead.
    if (!updated) throw new NotFoundError(`User ${userId} not found`);
    return updated.tokenVersion;
  }

  /**
   * Atomically append a moderation hit to a user's record and bump the counters.
   * The `moderation.hits` log is kept newest-first and capped at `MODERATION_HITS_RETAINED`.
   * Does NOT change `moderation.status` - escalation is decided by the policy layer via
   * `setModerationStatus`. Returns the updated document (with the fresh `moderation` state).
   */
  async recordModerationHit(userId: string, hit: IModerationHit): Promise<IUserDocument | null> {
    return this.model.findOneAndUpdate(
      { _id: userId },
      {
        $inc: { 'moderation.hitCount': 1 },
        $set: { 'moderation.lastHitAt': hit.at },
        $push: {
          'moderation.hits': {
            $each: [hit],
            $position: 0,
            $slice: MODERATION_HITS_RETAINED,
          },
        },
      },
      { returnDocument: 'after' }
    );
  }

  /**
   * Transition a user's moderation escalation state. `throttledUntil` is set only for `throttled`.
   * Never touches `isModerated`: that is the admin's independent AI-only block, and a status change
   * (a throttle, a lifted suspension) must not silently undo it.
   */
  async setModerationStatus(
    userId: string,
    status: UserModerationStatus,
    options?: { throttledUntil?: Date | null; automatic?: boolean }
  ): Promise<IUserDocument | null> {
    return this.model.findOneAndUpdate(
      { _id: userId },
      {
        $set: {
          'moderation.status': status,
          ...(options?.automatic ? {} : { 'moderation.statusChangedAt': new Date() }),
          'moderation.throttledUntil': status === 'throttled' ? (options?.throttledUntil ?? null) : null,
        },
      },
      { returnDocument: 'after' }
    );
  }

  /**
   * Adds a graduated hold unless one from the same decision is already there, so a retried decision
   * never applies twice. True when this call added it.
   */
  async addInterventionHold(userId: string, hold: InterventionHold, session?: ClientSession): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(userId)) return false;
    const result = await this.model.updateOne(
      {
        _id: new mongoose.Types.ObjectId(userId),
        isAdmin: { $ne: true },
        isBanned: { $ne: true },
        'interventionHolds.decisionId': { $ne: hold.decisionId },
      },
      { $push: { interventionHolds: hold } },
      { runValidators: true, session }
    );
    return result.modifiedCount === 1;
  }

  /** Serializes a hold write with release and claim replacement on the original decision. */
  async addClaimedInterventionHold(userId: string, hold: InterventionHold, startedAt: Date): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(userId) || !mongoose.Types.ObjectId.isValid(hold.decisionId)) return false;
    return withTransaction(async session => {
      const claim = await AutoContainmentDecisionModel.updateOne(
        {
          _id: new mongoose.Types.ObjectId(hold.decisionId),
          tier: hold.tier,
          outcome: 'pending',
          decidedAt: startedAt,
          releasedAt: null,
          containedUserIds: { $ne: userId },
          userIds: userId,
        },
        { $inc: { holdWriteVersion: 1 } },
        { session, runValidators: true }
      );
      if (claim.modifiedCount !== 1) return false;
      return this.addInterventionHold(userId, hold, session);
    });
  }

  /** Keeps a durable per-account Contain receipt and lifts only the original decision's holds. */
  async releaseContainedInterventionHolds(
    decisionId: string,
    committedUserIds: string[],
    release: { by: string; now: Date }
  ): Promise<void> {
    if (!mongoose.Types.ObjectId.isValid(decisionId) || committedUserIds.length === 0) return;
    await withTransaction(async session => {
      const decision = await AutoContainmentDecisionModel.findOne({
        _id: new mongoose.Types.ObjectId(decisionId),
        tier: { $ne: 'contain' },
        outcome: { $in: ['pending', 'intervened', 'failed', 'capped'] },
        releasedAt: null,
      }).session(session);
      if (!decision) return;
      const selected = [...new Set(committedUserIds)].filter(userId => decision.userIds.includes(userId));
      if (selected.length === 0) return;
      // Both writers change this row in their transaction, so neither can commit from a stale snapshot.
      await AutoContainmentDecisionModel.updateOne(
        { _id: decision._id },
        { $inc: { holdWriteVersion: 1 }, $addToSet: { containedUserIds: { $each: selected } } },
        { session, runValidators: true }
      );
      for (const userId of selected) await this.releaseInterventionHold(userId, decisionId, release, session);
      const contained = new Set([...(decision.containedUserIds ?? []), ...selected]);
      if (!decision.userIds.every(userId => contained.has(userId))) return;
      const remaining = await this.model
        .exists({ interventionHolds: { $elemMatch: { decisionId, releasedAt: null } } })
        .session(session);
      if (remaining) return;
      await AutoContainmentDecisionModel.updateOne(
        { _id: decision._id },
        {
          $set: {
            outcome: 'released',
            releasedAt: release.now,
            releasedBy: release.by,
            releaseReason: 'Graduated holds replaced by committed account containment',
            releaseCondition: 'contained',
          },
        },
        { session, runValidators: true }
      );
    });
  }

  /**
   * Releases only the hold that decision applied. Never touches moderation, riskScore.reviewState,
   * signupGrantHeldReason or any other decision's hold. True when an unreleased hold was released.
   */
  async releaseInterventionHold(
    userId: string,
    decisionId: string,
    { by, now }: { by: string; now: Date },
    session?: ClientSession
  ): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(userId)) return false;
    const result = await this.model.updateOne(
      {
        _id: new mongoose.Types.ObjectId(userId),
        interventionHolds: { $elemMatch: { decisionId, releasedAt: null } },
      },
      { $set: { 'interventionHolds.$[hold].releasedAt': now, 'interventionHolds.$[hold].releasedBy': by } },
      { arrayFilters: [{ 'hold.decisionId': decisionId, 'hold.releasedAt': null }], runValidators: true, session }
    );
    return result.modifiedCount === 1;
  }

  /** True while any account still carries an unreleased hold from this decision (expired or not). */
  async hasUnreleasedInterventionHold(decisionId: string): Promise<boolean> {
    const found = await this.model.exists({ interventionHolds: { $elemMatch: { decisionId, releasedAt: null } } });
    return found !== null;
  }

  /**
   * Stamps released every unreleased hold past its expiry, for audit only: the gates already ignore an
   * expired hold. Returns the deciding decision ids so their records can be marked expired too.
   */
  async expireInterventionHolds(now: Date, limit = 500): Promise<string[]> {
    const due = { releasedAt: null, expiresAt: { $lte: now } };
    const docs = await this.model
      .find({ interventionHolds: { $elemMatch: due } }, { interventionHolds: 1 })
      .limit(limit)
      .lean<Array<{ _id: mongoose.Types.ObjectId; interventionHolds?: InterventionHold[] }>>();
    if (docs.length === 0) return [];
    await this.model.updateMany(
      { _id: { $in: docs.map(doc => doc._id) } },
      { $set: { 'interventionHolds.$[hold].releasedAt': now, 'interventionHolds.$[hold].releasedBy': 'expiry' } },
      { arrayFilters: [{ 'hold.releasedAt': null, 'hold.expiresAt': { $lte: now } }], runValidators: true }
    );
    const ids = new Set<string>();
    for (const doc of docs) {
      for (const hold of doc.interventionHolds ?? []) {
        if (hold.releasedAt == null && hold.expiresAt.getTime() <= now.getTime()) ids.add(hold.decisionId);
      }
    }
    return [...ids];
  }

  async setRiskScore(userId: string, riskScore: ISignupRiskScore): Promise<void> {
    const preservedStates = ['pending', 'approved', 'banned'];
    const previousState = { $ifNull: ['$riskScore.reviewState', 'none'] };
    const scoreNeedsReview = riskScore.reviewState === 'pending' && !riskScore.reviewCause;
    await this.model.updateOne(
      { _id: userId },
      [
        {
          $set: {
            riskScore: {
              score: riskScore.score,
              // $literal: a reason that happened to start with '$' would otherwise read as a field path.
              signals: { $literal: riskScore.signals },
              computedAt: riskScore.computedAt,
              reviewState: {
                $cond: [{ $in: [previousState, preservedStates] }, '$riskScore.reviewState', riskScore.reviewState],
              },
              // A cause is taken only as the review opens. A pending review keeps the one it has until the
              // score itself needs review, and never regains it.
              reviewCause: scoreNeedsReview
                ? '$$REMOVE'
                : {
                    $switch: {
                      branches: [
                        { case: { $eq: [previousState, 'none'] }, then: riskScore.reviewCause ?? '$$REMOVE' },
                        {
                          case: { $eq: [previousState, 'pending'] },
                          then: { $ifNull: ['$riskScore.reviewCause', '$$REMOVE'] },
                        },
                      ],
                      default: '$$REMOVE',
                    },
                  },
            },
          },
        },
      ],
      { updatePipeline: true }
    );
  }

  // The createdAt range rides the createdAt index, so the unindexed email regex only scans that window.
  async countSignupsOnEmailHost(host: string, from: Date, to: Date): Promise<{ total: number; banned: number }> {
    const normalized = host.trim().toLowerCase();
    if (!normalized) return { total: 0, banned: 0 };
    const filter = {
      createdAt: { $gte: from, $lte: to },
      email: { $regex: `@${escapeRegExp(normalized)}\\s*$`, $options: 'i' },
      isSystem: { $ne: true },
    };
    const [total, banned] = await Promise.all([
      this.model.countDocuments(filter),
      this.model.countDocuments({ ...filter, isBanned: true }),
    ]);
    return { total, banned };
  }

  async findRiskScoringCandidateIds(since: Date, options: { afterId?: string; limit: number }): Promise<string[]> {
    const rows = await this.model
      .find(
        {
          createdAt: { $gte: since },
          'riskScore.reviewState': { $nin: ['approved', 'banned'] },
          ...(options.afterId ? { _id: { $gt: new mongoose.Types.ObjectId(options.afterId) } } : {}),
        },
        { _id: 1 }
      )
      .sort({ _id: 1 })
      .limit(options.limit)
      .lean<{ _id: mongoose.Types.ObjectId }[]>()
      .exec();
    return rows.map(row => row._id.toString());
  }

  async findPendingRiskReviews(limit: number): Promise<PendingRiskReviewUser[]> {
    return this.model
      .find(
        { 'riskScore.reviewState': 'pending', isBanned: { $ne: true } },
        { email: 1, username: 1, createdAt: 1, riskScore: 1, signupGrant: 1, signupGrantAssessment: 1 }
      )
      .sort({ 'riskScore.score': -1, _id: 1 })
      .limit(limit)
      .exec();
  }

  async countPendingRiskReviews(options: { limit?: number } = {}): Promise<number> {
    return this.model
      .countDocuments({ 'riskScore.reviewState': 'pending', isBanned: { $ne: true } }, { limit: options.limit })
      .exec();
  }

  async setRiskReviewState(userId: string, from: SignupRiskReviewState, to: SignupRiskReviewState): Promise<boolean> {
    const result = await this.model
      .updateOne(
        { _id: userId, 'riskScore.reviewState': from },
        {
          $set: { 'riskScore.reviewState': to, ...(to === 'pending' ? { riskReviewReopenedAt: new Date() } : {}) },
          $unset: { riskReviewAutoApproval: 1 },
        }
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async clearRiskReviewCause(userId: string): Promise<void> {
    await this.model
      .updateOne({ _id: userId }, { $unset: { 'riskScore.reviewCause': 1 } }, { runValidators: true })
      .exec();
  }

  async autoApproveRiskReview(userId: string, approval: ISignupRiskAutoApproval): Promise<boolean> {
    const result = await this.model
      .updateOne(
        // Re-checks the disqualifiers at write time, so a dispute or suspension landing mid-evaluation wins.
        // Keep in sync with userService.accountBlockReasons and findPendingRiskReviewIds.
        {
          _id: userId,
          'riskScore.reviewState': 'pending',
          riskReviewReopenedAt: null,
          isBanned: { $ne: true },
          disputePending: { $ne: true },
          'moderation.status': { $ne: 'suspended' },
          'signupGrant.unlockForfeited': null,
          paymentRiskEventAt: null,
          $nor: [heldReviewTrancheFilter],
        },
        { $set: { 'riskScore.reviewState': 'approved', riskReviewAutoApproval: approval } }
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async recordPaymentRiskEvent(userId: string, at: Date): Promise<void> {
    await this.model.updateOne({ _id: userId, paymentRiskEventAt: null }, { $set: { paymentRiskEventAt: at } }).exec();
  }

  async findPendingRiskReviewIds(options: {
    checkedBefore: Date;
    limit: number;
    heldGrants: boolean;
  }): Promise<string[]> {
    const rows = await this.model
      .find(
        {
          ...(options.heldGrants
            ? { $or: [{ 'riskScore.reviewState': 'pending' }, heldReviewTrancheFilter] }
            : { 'riskScore.reviewState': 'pending', $nor: [heldReviewTrancheFilter] }),
          // Accounts autoApproveRiskReview can never approve stay out, so they do not spend a capped sweep's budget.
          riskReviewReopenedAt: null,
          isBanned: { $ne: true },
          disputePending: { $ne: true },
          'moderation.status': { $ne: 'suspended' },
          'signupGrant.unlockForfeited': null,
          paymentRiskEventAt: null,
          // $not also matches a review never evaluated (no field), which sorts first.
          riskReviewAutoCheckedAt: { $not: { $gte: options.checkedBefore } },
        },
        { _id: 1 }
      )
      .sort({ riskReviewAutoCheckedAt: 1, _id: 1 })
      .limit(options.limit)
      .lean<{ _id: mongoose.Types.ObjectId }[]>()
      .exec();
    return rows.map(row => row._id.toString());
  }

  async markRiskReviewAutoChecked(userIds: string[], at: Date): Promise<void> {
    if (!userIds.length) return;
    await this.model.updateMany({ _id: { $in: userIds } }, { $set: { riskReviewAutoCheckedAt: at } }).exec();
  }

  async reopenRiskAutoApproval(userId: string, policy: SignupRiskAutoApprovalPolicy): Promise<boolean> {
    const result = await this.model
      .updateOne(
        { _id: userId, 'riskScore.reviewState': 'approved', 'riskReviewAutoApproval.policy': policy },
        {
          $set: { 'riskScore.reviewState': 'pending', riskReviewReopenedAt: new Date() },
          $unset: { riskReviewAutoApproval: 1 },
        }
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async findRiskAutoApprovals(options: { since: Date; limit: number }): Promise<RiskAutoApprovalUser[]> {
    return this.model
      .find(
        {
          'riskScore.reviewState': 'approved',
          isBanned: { $ne: true },
          'riskReviewAutoApproval.decidedAt': { $gte: options.since },
        },
        { email: 1, username: 1, riskScore: 1, riskReviewAutoApproval: 1 }
      )
      .sort({ 'riskReviewAutoApproval.decidedAt': -1 })
      .limit(options.limit)
      .exec();
  }

  async claimRiskEvidenceRefresh(
    userId: string,
    { now, staleBefore, trigger }: { now: Date; staleBefore: Date; trigger: RiskEvidenceTrigger }
  ): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: userId,
          $or: [
            { 'riskEvidence.refresh.pendingSince': null },
            { 'riskEvidence.refresh.pendingSince': { $lt: staleBefore } },
          ],
        },
        { $set: { 'riskEvidence.refresh.pendingSince': now, 'riskEvidence.refresh.lastTrigger': trigger } }
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async releaseRiskEvidenceRefresh(userId: string, claimedAt: Date): Promise<void> {
    // Matching on claimedAt so a stale refresh cannot drop a newer request's claim.
    await this.model
      .updateOne(
        { _id: userId, 'riskEvidence.refresh.pendingSince': claimedAt },
        { $set: { 'riskEvidence.refresh.pendingSince': null } }
      )
      .exec();
  }

  async setRiskEvidenceSummary(userId: string, summary: RiskEvidenceSummary): Promise<boolean> {
    const result = await this.model
      .updateOne(
        {
          _id: userId,
          $or: [
            { 'riskEvidence.summary.computedAt': null },
            { 'riskEvidence.summary.computedAt': { $lt: summary.computedAt } },
          ],
        },
        {
          $set: {
            'riskEvidence.summary': summary,
            'riskEvidence.refresh.lastFailureAt': null,
            'riskEvidence.refresh.lastFailure': null,
          },
        }
      )
      .exec();
    return result.modifiedCount === 1;
  }

  async recordRiskEvidenceFailure(userId: string, failure: { at: Date; error: string }): Promise<void> {
    await this.model
      .updateOne(
        { _id: userId },
        {
          $set: {
            'riskEvidence.refresh.lastFailureAt': failure.at,
            'riskEvidence.refresh.lastFailure': failure.error.slice(0, 200),
          },
        }
      )
      .exec();
  }

  /**
   * The stored evidence summary and creation time of each id, and nothing else from the account:
   * advisory abuse assessments read only this. Unparseable or absent summaries come back null.
   */
  async findRiskEvidenceSummaries(
    ids: string[]
  ): Promise<{ id: string; createdAt: Date | null; summary: RiskEvidenceSummary | null }[]> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    const docs = await this.model
      .find({ _id: { $in: convertIds(validIds) } }, { createdAt: 1, 'riskEvidence.summary': 1 })
      .lean<{ _id: mongoose.Types.ObjectId; createdAt?: Date; riskEvidence?: { summary?: unknown } }[]>();
    return docs.map(doc => {
      const parsed = riskEvidenceSummarySchema.safeParse(doc.riskEvidence?.summary);
      return { id: doc._id.toString(), createdAt: doc.createdAt ?? null, summary: parsed.success ? parsed.data : null };
    });
  }

  async riskEvidenceCoverage(since: Date): Promise<RiskEvidenceCoverage> {
    const isType = (path: string, type: string) => ({ $eq: [{ $type: path }, type] });
    const countIf = (condition: unknown) => ({ $sum: { $cond: [condition, 1, 0] } });
    const [row] = await this.model.aggregate<RiskEvidenceCoverage>([
      { $match: { createdAt: { $gte: since } } },
      {
        $group: {
          _id: null,
          accounts: { $sum: 1 },
          withSignupMeta: countIf(isType('$signupMeta', 'object')),
          withJa4: countIf(isType('$signupMeta.ja4', 'string')),
          withWafSignals: countIf({
            $and: [isType('$signupMeta.wafAnonIp', 'bool'), isType('$signupMeta.wafBotSignal', 'bool')],
          }),
        },
      },
      { $project: { _id: 0 } },
    ]);
    return row ?? { accounts: 0, withSignupMeta: 0, withJa4: 0, withWafSignals: 0 };
  }

  /**
   * Record a user's moderation appeal: stamps `moderation.appealedAt` and stores the
   * appeal text so admins can review it alongside the user's escalation state. Returns the
   * updated document.
   */
  async recordModerationAppeal(userId: string, appealText: string): Promise<IUserDocument | null> {
    return this.model.findOneAndUpdate(
      { _id: userId },
      { $set: { 'moderation.appealedAt': new Date(), 'moderation.appealText': appealText } },
      { returnDocument: 'after' }
    );
  }

  /**
   * The review list's membership: an escalated status, a severe hit newer than the last admin decision, or a
   * welfare hit newer than that and inside MODERATION_WELFARE_REVIEW_WINDOW_MS. Must stay in sync with the
   * flags set in findModerationReviewQueue().
   */
  private moderationReviewFilter(now: Date = new Date()) {
    const lastStatusChange = { $ifNull: ['$moderation.statusChangedAt', new Date(0)] };
    // The newest retained hit in `categories` is after the last status change, so no admin has acted on it yet.
    const unreviewedHitIn = (categories: readonly string[]) => ({
      'moderation.hits.categories': { $in: [...categories] },
      $expr: {
        $gt: [
          {
            $max: {
              $map: {
                input: {
                  $filter: {
                    input: { $ifNull: ['$moderation.hits', []] },
                    as: 'hit',
                    cond: {
                      $gt: [
                        { $size: { $setIntersection: [{ $ifNull: ['$$hit.categories', []] }, [...categories]] } },
                        0,
                      ],
                    },
                  },
                },
                as: 'hit',
                in: '$$hit.at',
              },
            },
          },
          lastStatusChange,
        ],
      },
    });
    return {
      $or: [
        { 'moderation.status': { $in: [...MODERATION_REVIEW_STATUSES] } },
        unreviewedHitIn(MODERATION_SEVERE_CATEGORIES),
        {
          ...unreviewedHitIn(MODERATION_WELFARE_CATEGORIES),
          'moderation.hits': {
            $elemMatch: {
              categories: { $in: [...MODERATION_WELFARE_CATEGORIES] },
              at: { $gt: new Date(now.getTime() - MODERATION_WELFARE_REVIEW_WINDOW_MS) },
            },
          },
        },
      ],
    };
  }

  async countModerationReviewQueue(options: { limit?: number } = {}): Promise<number> {
    return this.model.countDocuments(this.moderationReviewFilter(), { limit: options.limit }).maxTimeMS(5000).exec();
  }

  async findModerationReviewQueue(limit: number): Promise<ModerationReviewUser[]> {
    const now = new Date();
    const docs = await this.model
      .find(this.moderationReviewFilter(now))
      .select('name email createdAt moderation')
      .sort({ 'moderation.lastHitAt': -1, _id: -1 })
      .limit(limit)
      .maxTimeMS(5000)
      .lean();
    return docs.map(doc => {
      const moderation = doc.moderation as IUserModeration;
      const statusChangedAt = moderation.statusChangedAt ? new Date(moderation.statusChangedAt).getTime() : 0;
      const welfareSince = Math.max(statusChangedAt, now.getTime() - MODERATION_WELFARE_REVIEW_WINDOW_MS);
      const unreviewedHitIn = (categories: readonly string[], since: number) =>
        (moderation.hits ?? []).some(
          hit => new Date(hit.at).getTime() > since && hit.categories?.some(category => categories.includes(category))
        );
      return {
        id: String(doc._id),
        name: doc.name ?? null,
        email: doc.email ?? null,
        createdAt: doc.createdAt ?? null,
        moderation,
        hasUnreviewedSevereHit: unreviewedHitIn(MODERATION_SEVERE_CATEGORIES, statusChangedAt),
        hasUnreviewedWelfareHit: unreviewedHitIn(MODERATION_WELFARE_CATEGORIES, welfareSince),
      };
    });
  }

  /**
   * Replaces the brief schedule and its due time together. A null `nextBriefAt` (schedule off) removes the field and drops the user from the
   * reconciler's index.
   */
  async setBriefSchedule(userId: string, schedule: BriefSchedule, nextBriefAt: Date | null): Promise<void> {
    await this.ensurePreferencesObject(userId);
    await this.model.updateOne(
      { _id: userId },
      nextBriefAt
        ? { $set: { 'preferences.briefSchedule': schedule, nextBriefAt } }
        : { $set: { 'preferences.briefSchedule': schedule }, $unset: { nextBriefAt: 1 } },
      { runValidators: true }
    );
  }

  /** A dotted `$set` under `preferences` fails while the field is null (its schema default). */
  private async ensurePreferencesObject(userId: string): Promise<void> {
    await this.model.updateOne(
      { _id: userId, preferences: null },
      { $set: { preferences: {} } },
      { runValidators: true }
    );
  }

  async getBriefSchedule(userId: string): Promise<{ schedule: BriefSchedule | null; nextBriefAt: Date | null }> {
    const user = await this.model
      .findById(userId, { 'preferences.briefSchedule': 1, nextBriefAt: 1 })
      .lean<Pick<IUserDocument, 'preferences' | 'nextBriefAt'>>();
    return { schedule: user?.preferences?.briefSchedule ?? null, nextBriefAt: user?.nextBriefAt ?? null };
  }

  /**
   * Replaces the synced busy blocks (normalized by normalizeBusyBlocks) and the due time of the next block
   * brief. The write is a compare-and-set on `lastBlockBriefEnd`, so a block the reconciler claims between
   * the read and the write is never re-armed. Disabling clears the blocks and the due time.
   */
  async setBusyBlocks(
    userId: string,
    input: { enabled: boolean; blocks: BusyBlockInterval[] },
    now: Date
  ): Promise<BusyBlocksState> {
    await this.ensurePreferencesObject(userId);
    if (!input.enabled) {
      await this.model.updateOne(
        { _id: userId },
        {
          $set: { 'preferences.busyBlockBrief': { enabled: false } },
          $unset: { busyBlocks: 1, busyBlocksSyncedAt: 1, nextBlockBriefAt: 1 },
        },
        { runValidators: true }
      );
      return { enabled: false, blocks: [], nextBlockBriefAt: null };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const user = await this.model
        .findById(userId, { lastBlockBriefEnd: 1 })
        .lean<Pick<IUserDocument, 'lastBlockBriefEnd'>>();
      if (!user) return { enabled: false, blocks: [], nextBlockBriefAt: null };
      const lastBlockBriefEnd = user.lastBlockBriefEnd ?? null;
      const blocks = normalizeBusyBlocks(input.blocks, { now, lastBlockBriefEnd });
      const nextBlockBriefAt = blocks[0]?.end ?? null;
      const set = {
        'preferences.busyBlockBrief': { enabled: true },
        busyBlocks: blocks,
        busyBlocksSyncedAt: now,
        ...(nextBlockBriefAt ? { nextBlockBriefAt } : {}),
      };
      const result = await this.model.updateOne(
        { _id: userId, lastBlockBriefEnd },
        nextBlockBriefAt ? { $set: set } : { $set: set, $unset: { nextBlockBriefAt: 1 } },
        { runValidators: true }
      );
      if (result.matchedCount === 1) return { enabled: true, blocks, nextBlockBriefAt };
    }
    throw new Error('Busy blocks changed concurrently; retry the sync');
  }

  async getBusyBlocks(userId: string): Promise<BusyBlocksState> {
    const user = await this.model
      .findById(userId, { 'preferences.busyBlockBrief': 1, busyBlocks: 1, nextBlockBriefAt: 1 })
      .lean<Pick<IUserDocument, 'preferences' | 'busyBlocks' | 'nextBlockBriefAt'>>();
    const enabled = user?.preferences?.busyBlockBrief?.enabled === true;
    if (!enabled) return { enabled: false, blocks: [], nextBlockBriefAt: null };
    return {
      enabled,
      blocks: (user?.busyBlocks ?? []).map(({ start, end }) => ({ start, end })),
      nextBlockBriefAt: user?.nextBlockBriefAt ?? null,
    };
  }

  async getInterruptionFeedback(userId: string): Promise<InterruptionFeedback> {
    const user = await this.model
      .findById(userId, { 'preferences.interruptionFeedback': 1 })
      .lean<Pick<IUserDocument, 'preferences'>>();
    const stored = user?.preferences?.interruptionFeedback;
    return {
      ...(typeof stored?.agent_completed === 'boolean' && { agent_completed: stored.agent_completed }),
      ...(typeof stored?.agent_failed === 'boolean' && { agent_failed: stored.agent_failed }),
    };
  }

  /** Merges the keys present in `patch`; an omitted key keeps its stored value. Returns the stored state. */
  async setInterruptionFeedback(userId: string, patch: InterruptionFeedback): Promise<InterruptionFeedback> {
    const set: Record<string, boolean> = {};
    for (const [category, value] of Object.entries(patch)) {
      if (typeof value === 'boolean') set[`preferences.interruptionFeedback.${category}`] = value;
    }
    if (Object.keys(set).length > 0) {
      await this.ensurePreferencesObject(userId);
      await this.model.updateOne(
        { _id: userId, 'preferences.interruptionFeedback': null },
        { $set: { 'preferences.interruptionFeedback': {} } },
        { runValidators: true }
      );
      await this.model.updateOne({ _id: userId }, { $set: set }, { runValidators: true });
    }
    return this.getInterruptionFeedback(userId);
  }

  /**
   * Users whose scheduled brief is due, earliest first. The `$type` term is what lets the planner use the
   * `user_nextBriefAt` partial index; without it the scan is a COLLSCAN plus an in-memory sort.
   */
  async findDueBriefSchedules(
    now: Date,
    limit: number
  ): Promise<{ id: string; schedule: BriefSchedule | null; nextBriefAt: Date }[]> {
    const users = await this.model
      .find({ nextBriefAt: { $type: 'date', $lte: now } }, { 'preferences.briefSchedule': 1, nextBriefAt: 1 })
      .sort({ nextBriefAt: 1 })
      .limit(limit)
      .lean<(Pick<IUserDocument, 'preferences'> & { _id: unknown; nextBriefAt: Date })[]>();
    return users.map(user => ({
      id: String(user._id),
      schedule: user.preferences?.briefSchedule ?? null,
      nextBriefAt: user.nextBriefAt,
    }));
  }

  /**
   * Moves a due user to its next slot (or off the schedule with null), only while `nextBriefAt` still holds
   * the value the caller read. That compare-and-set is the claim: false means another run took this slot.
   */
  async advanceNextBriefAt(userId: string, expected: Date, next: Date | null): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, nextBriefAt: expected },
      next ? { $set: { nextBriefAt: next } } : { $unset: { nextBriefAt: 1 } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /** Users with a busy block that has ended, earliest first. Uses the `user_nextBlockBriefAt` partial index. */
  async findDueBlockBriefs(
    now: Date,
    limit: number
  ): Promise<{ id: string; blocks: BusyBlockInterval[]; nextBlockBriefAt: Date; lastBlockBriefEnd: Date | null }[]> {
    const users = await this.model
      .find(
        { nextBlockBriefAt: { $type: 'date', $lte: now } },
        { busyBlocks: 1, nextBlockBriefAt: 1, lastBlockBriefEnd: 1 }
      )
      .sort({ nextBlockBriefAt: 1 })
      .limit(limit)
      .lean<(Pick<IUserDocument, 'busyBlocks' | 'lastBlockBriefEnd'> & { _id: unknown; nextBlockBriefAt: Date })[]>();
    return users.map(user => ({
      id: String(user._id),
      blocks: (user.busyBlocks ?? []).map(({ start, end }) => ({ start, end })),
      nextBlockBriefAt: user.nextBlockBriefAt,
      lastBlockBriefEnd: user.lastBlockBriefEnd ?? null,
    }));
  }

  /**
   * Compare-and-set on the block-brief pair (`nextBlockBriefAt`, `lastBlockBriefEnd`); null means unset.
   * Claiming a due block moves the pair forward. False means the pair changed since the caller read it
   * (another run claimed the block, or a sync re-armed it).
   */
  async advanceNextBlockBriefAt(
    userId: string,
    expected: { nextBlockBriefAt: Date | null; lastBlockBriefEnd: Date | null },
    next: { nextBlockBriefAt: Date | null; lastBlockBriefEnd: Date | null }
  ): Promise<boolean> {
    const $set: Record<string, Date> = {};
    const $unset: Record<string, 1> = {};
    for (const key of ['nextBlockBriefAt', 'lastBlockBriefEnd'] as const) {
      const value = next[key];
      if (value) $set[key] = value;
      else $unset[key] = 1;
    }
    const result = await this.model.updateOne(
      { _id: userId, nextBlockBriefAt: expected.nextBlockBriefAt, lastBlockBriefEnd: expected.lastBlockBriefEnd },
      { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Hands a claimed block back so a later run retries it: restores `lastBlockBriefEnd`, re-adds the block
   * when a sync since the claim dropped it, and moves `nextBlockBriefAt` back to its end. False when a later
   * claim moved past it or the opt-in was turned off.
   */
  async releaseBlockBriefClaim(
    userId: string,
    block: BusyBlockInterval,
    previousLastBlockBriefEnd: Date | null
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const user = await this.model
        .findById(userId, { 'preferences.busyBlockBrief': 1, busyBlocks: 1, nextBlockBriefAt: 1, lastBlockBriefEnd: 1 })
        .lean<Pick<IUserDocument, 'preferences' | 'busyBlocks' | 'nextBlockBriefAt' | 'lastBlockBriefEnd'>>();
      if (user?.preferences?.busyBlockBrief?.enabled !== true) return false;
      if (user.lastBlockBriefEnd?.getTime() !== block.end.getTime()) return false;
      const stored = (user.busyBlocks ?? []).map(({ start, end }) => ({ start, end }));
      const blocks = stored.some(b => b.end.getTime() === block.end.getTime())
        ? stored
        : [...stored, block].sort((a, b) => a.start.getTime() - b.start.getTime());
      const current = user.nextBlockBriefAt ?? null;
      const next = current && current.getTime() < block.end.getTime() ? current : block.end;
      const result = await this.model.updateOne(
        { _id: userId, lastBlockBriefEnd: block.end, nextBlockBriefAt: current },
        previousLastBlockBriefEnd
          ? { $set: { busyBlocks: blocks, nextBlockBriefAt: next, lastBlockBriefEnd: previousLastBlockBriefEnd } }
          : { $set: { busyBlocks: blocks, nextBlockBriefAt: next }, $unset: { lastBlockBriefEnd: 1 } },
        { runValidators: true }
      );
      if (result.matchedCount === 1) return true;
    }
    return false;
  }

  /**
   * Moves an enabled schedule's due time earlier to `at`, never later, so an approved reminder starts a brief
   * when it falls due. A user with no enabled schedule is left alone; false when nothing moved.
   */
  async pullNextBriefAtForward(userId: string, at: Date): Promise<boolean> {
    const result = await this.model.updateOne(
      {
        _id: userId,
        'preferences.briefSchedule.enabled': true,
        $or: [{ nextBriefAt: { $exists: false } }, { nextBriefAt: null }, { nextBriefAt: { $gt: at } }],
      },
      { $set: { nextBriefAt: at } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Claims the shared brief-start debounce when no brief started within `minGapMs` of `now`, returning the
   * replaced value for releaseBriefStart; null when refused. A stored value in the future counts as recent.
   */
  async claimBriefStart(userId: string, now: Date, minGapMs: number): Promise<{ previous: Date | null } | null> {
    const before = await this.model
      .findOneAndUpdate(
        {
          _id: userId,
          $or: [
            { lastBriefStartedAt: { $exists: false } },
            { lastBriefStartedAt: null },
            { lastBriefStartedAt: { $lte: new Date(now.getTime() - minGapMs) } },
          ],
        },
        { $set: { lastBriefStartedAt: now } },
        { returnDocument: 'before', projection: { lastBriefStartedAt: 1 }, runValidators: true }
      )
      .lean<{ lastBriefStartedAt?: Date | null }>()
      .exec();
    return before ? { previous: before.lastBriefStartedAt ?? null } : null;
  }

  /**
   * Gives back a claim by restoring the value it replaced, only while `lastBriefStartedAt` still holds this
   * caller's `claimedAt`. Restoring rather than unsetting matters because the scheduled and event paths
   * claim with different gaps: an unset would let an event start ignore an earlier event brief.
   */
  async releaseBriefStart(userId: string, claimedAt: Date, previous: Date | null): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: userId, lastBriefStartedAt: claimedAt },
      previous ? { $set: { lastBriefStartedAt: previous } } : { $unset: { lastBriefStartedAt: 1 } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /**
   * Find a user by their Slack user ID
   * Used for OAuth user linking to prevent duplicate Slack ID associations
   */
  async findBySlackUserId(slackUserId: string): Promise<IUserDocument | null> {
    const result = await this.model.findOne({
      'slackSettings.slackUserId': slackUserId,
      ...VERIFIED_SLACK_IDENTITY_FILTER,
      deletedAt: { $exists: false },
    });
    return result?.toJSON() ?? null;
  }
}

const AcquisitionTouchSchema = new Schema(
  {
    source: { type: String, required: true },
    medium: { type: String },
    campaign: { type: String },
    content: { type: String },
  },
  { _id: false }
);

const VerifiedTouchSchema = new Schema(
  {
    srcProductId: { type: String, required: true },
    hopId: { type: String, required: true },
    redeemedAt: { type: Date, required: true },
  },
  { _id: false }
);

const UserAcquisitionSchema = new Schema(
  {
    firstTouch: { type: AcquisitionTouchSchema, required: false },
    lastTouch: { type: AcquisitionTouchSchema, required: false },
    // A verified hop the signup followed - see IUserAcquisition.verifiedTouch.
    verifiedTouch: { type: VerifiedTouchSchema, required: false },
    // The OAuth client the account was created to sign in to - see IUserAcquisition.oauthTouch.
    oauthTouch: { type: AcquisitionTouchSchema, required: false },
    signupMethod: { type: String, required: true },
    capturedAt: { type: Date, required: true },
  },
  { _id: false }
);

const SignupMetaSchema = new Schema(
  {
    ...NETWORK_META_FIELDS,
    capturedAt: { type: Date, required: true },
    challengeVerified: { type: Boolean, default: undefined },
    isTorExit: { type: Boolean, default: undefined },
  },
  { _id: false }
);

const RiskScoreSchema = new Schema(
  {
    score: { type: Number, required: true },
    signals: [
      new Schema(
        {
          signal: { type: String, required: true, enum: [...SIGNUP_RISK_SIGNALS] },
          points: { type: Number, required: true },
          reason: { type: String, required: true },
        },
        { _id: false }
      ),
    ],
    computedAt: { type: Date, required: true },
    reviewState: { type: String, required: true, enum: [...SIGNUP_RISK_REVIEW_STATES] },
    reviewCause: { type: String, enum: [...SIGNUP_RISK_REVIEW_CAUSES] },
  },
  { _id: false }
);

const RiskEvidenceSchema = new Schema(
  {
    // Shape owned by riskEvidenceSummarySchema (Zod): validated on write and on read, versioned, so
    // an old summary is never misread after the shape changes.
    summary: { type: Schema.Types.Mixed, required: false, default: undefined },
    refresh: {
      type: new Schema(
        {
          pendingSince: { type: Date, default: null },
          lastTrigger: { type: String, enum: [...RISK_EVIDENCE_TRIGGERS], default: null },
          lastFailureAt: { type: Date, default: null },
          lastFailure: { type: String, default: null },
        },
        { _id: false }
      ),
      required: false,
      default: undefined,
    },
  },
  { _id: false }
);

export const UserSchema = new Schema<IUserDocument, IUserModel>(
  {
    freeQuestStartId: { type: String },
    username: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    email: { type: String }, // uniqueness enforced via the partial index below (allows multiple emailless accounts)
    // Addresses the account has changed away from, so a data subject request still reaches records keyed
    // by them (packages/server-utils/src/dataSubject/subjectMatcher.ts). Written by every email change:
    // verifyEmailChange and adminUpdateUser.
    previousEmails: { type: [String], default: undefined },
    password: { type: String, required: false, select: false },
    // Credential-state flag, NOT inferred from `password` truthiness: admin/migration
    // "shell" accounts store an auto-generated, unusable password (see
    // admin/create-user.ts, reg-invites/migrate.ts) that is bcrypt-hashed and therefore
    // indistinguishable from a real one once written. Passwordless-first (default false);
    // each creation site sets this explicitly based on whether a human actually knows a
    // working password. Gates the SSO auto-link local-email-verified requirement in
    // verifyCallback.ts / okta/callback.ts.
    hasUsablePassword: { type: Boolean, default: false },
    // toProviderEndUserId(_id): the identifier LLM providers receive for this account, stored so an
    // admin can resolve a provider safety notice back to the account. Set on create; backfilled by
    // migration 20260921241030. Hidden from reads like any other internal-only field.
    providerEndUserId: { type: String, select: false },
    groups: { type: [String], default: [] },
    isAdmin: { type: Boolean, default: false },
    adminPermissions: { type: [String], enum: ADMIN_PERMISSIONS, default: [] },
    // Assigned through the admin permissions endpoint. Resolved into the `roleAdminPermissions` virtual per request.
    adminRoleIds: { type: [Schema.Types.ObjectId], ref: 'AdminRole', default: [] },
    storageLimit: { type: Number, default: 1000 }, // Decimal MB
    storageLimitOverride: { type: Number },
    planStorageLimit: { type: Number },
    currentStorageSize: { type: Number, default: 0 }, // Bytes
    currentCredits: { type: Number, default: 0 },
    // Invite-resolved credits awaiting proof of email ownership; paired with
    // the pending-free-credits tag and nulled once granted.
    pendingCreditGrant: { type: Number, default: null },
    grantPackageId: { type: String, default: null },
    firstLandingPath: { type: String, default: null },
    // Canonical inbox (canonicalizeEmail) this account claimed its free-credit grant under; unset
    // until a grant is claimed. Unique, so one inbox earns one grant however many aliases sign up.
    freeCreditClaimEmail: { type: String },
    // mailboxKeyOf(email), kept in step by the save and update hooks below; see findSameMailboxPeers.
    mailboxKey: { type: String },
    signupGrantAssessment: { type: Schema.Types.Mixed, default: undefined },
    signupGrantHeldReason: { type: String, enum: ['budget_exhausted', 'risk_review', null], default: null },
    // When the tranche was last held for an exhausted budget; the activity drip ignores older holds.
    signupGrantHeldAt: { type: Date },
    interventionHolds: { type: [InterventionHoldSchema], default: undefined },
    signupGrant: {
      type: new Schema(
        {
          stage: { type: String, enum: ['pending_email', 'signup', 'unlocked'], required: true },
          signupCredits: { type: Number, min: 0, required: true },
          unlockCredits: { type: Number, min: 0, required: true },
          creditsReleased: { type: Number, min: 0, required: true },
          nextCondition: { type: String, enum: ['email_verification', 'verification', null], default: null },
          unlockedBy: { type: String, enum: SIGNUP_GRANT_UNLOCK_REASONS },
          unlockedOrgId: { type: String },
          dripCredits: { type: Number, min: 0 },
          lastDripDay: { type: String },
          lastDripPeriod: { type: String },
          inviteBonusPaid: { type: Number, min: 0 },
          activity: {
            type: new Schema({ day: String, ms: Number, lastAt: Date, period: String }, { _id: false }),
            default: undefined,
          },
          heldUnlock: {
            type: new Schema(
              {
                reason: { type: String, enum: PAYMENT_UNLOCK_REASONS, required: true },
                heldAt: { type: Date, required: true },
                releaseAt: { type: Date, required: true },
              },
              { _id: false }
            ),
            default: undefined,
          },
          unlockForfeited: {
            type: new Schema(
              {
                cause: { type: String, enum: SIGNUP_UNLOCK_FORFEIT_CAUSES, required: true },
                at: { type: Date, required: true },
              },
              { _id: false }
            ),
            default: undefined,
          },
          blocked: {
            type: new Schema({ at: { type: Date, required: true } }, { _id: false }),
            default: undefined,
          },
        },
        { _id: false }
      ),
      default: undefined,
    },
    lastCreditsPurchasedAt: { type: Date, default: null },
    tags: { type: [String], default: [] },
    level: { type: String, default: 'DemoUser' },
    isBanned: { type: Boolean, default: false },
    // Told to the user on the suspension notice; cleared on reinstatement. See accountSuspensionCategories.ts.
    suspensionReasonCategory: { type: String, enum: [...SUSPENSION_REASON_CATEGORIES, null], default: null },
    isModerated: { type: Boolean, default: false },
    apiKeyTrustApproved: { type: Boolean, default: false },
    newAccountSpendCapLifted: { type: Boolean, default: false },
    // Per-user moderation tracking + auto-throttle/suspend state.
    // Lazily populated - undefined until the user's first moderation hit.
    moderation: { type: UserModerationSchema, required: false, default: undefined },
    throttle: { type: UserThrottleSchema, required: false, default: undefined },
    riskSignals: { type: [UserRiskSignalSchema], required: false, default: undefined },
    disputePending: { type: Boolean, required: false, default: false },
    deletion: { type: UserDeletionSchema, required: false, default: undefined },
    nextBriefAt: { type: Date },
    lastBriefStartedAt: { type: Date },
    busyBlocks: {
      type: [
        new Schema({ start: { type: Date, required: true }, end: { type: Date, required: true } }, { _id: false }),
      ],
      default: undefined,
    },
    busyBlocksSyncedAt: { type: Date },
    nextBlockBriefAt: { type: Date },
    lastBlockBriefEnd: { type: Date },
    accountFilePurge: {
      type: new Schema(
        {
          startedAt: Date,
          leaseId: String,
          leaseExpiresAt: Date,
          initialized: Boolean,
          throughAuditId: String,
          afterAuditId: String,
          complete: Boolean,
        },
        { _id: false }
      ),
      required: false,
      default: undefined,
      select: false,
    },
    // No longer written (see ActivityCounterFence); declared so stored values stay out of ordinary reads.
    activityCounterWriteFence: { type: Number, required: false, select: false, min: 0 },
    activityInsightsReportAdmissions: {
      type: [String],
      default: undefined,
      select: false,
      validate: (ids: string[]) => ids.length <= 64,
    },
    accountDataExportLease: {
      type: new Schema(
        {
          id: { type: String, required: true },
          jobId: { type: String, required: false },
          expiresAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      required: false,
      default: undefined,
      select: false,
    },
    // No pre-save hook required; enforcement is via requireNonSystemUser() helper, not document-level.
    // Queries for human users MUST use { isSystem: { $ne: true } } - default: false does NOT backfill existing docs.
    isSystem: { type: Boolean, default: false },
    // An organization's service account (see IUser.serviceAccountOrganizationId). Set on insert only.
    serviceAccountOrganizationId: { type: String },
    serviceAccountRetiredAt: { type: Date },
    subscribedUntil: { type: String, default: null },
    systemFiles: { type: [SystemFileEntrySchema], default: [] },
    oauthCredentials: { type: Object, default: {} },
    authProviders: { type: [AuthProviderSchema], default: [] },
    lastNotebookId: { type: Schema.Types.ObjectId, ref: 'Session' },
    counters: { type: CountersSchema, default: () => ({ counters: [] }) },
    team: { type: String, default: null },
    role: { type: String, default: null },
    phone: { type: String, default: null },
    preferredLanguage: { type: String, default: null },
    preferredContact: { type: String, default: null },
    tshirtSize: { type: String, default: null },
    geoLocation: { type: String, default: null },
    stripeCustomerId: { type: String, default: null },
    securityQuestions: [SecurityQuestionSchema],
    userNotes: [UserNoteSchema],
    numReferralsAvailable: { type: Number, default: 0 },
    regInvites: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    referredByUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    referredViaLinkAt: { type: Date, default: null },
    // No default: the unique index below only covers string values, so accounts without a code never collide.
    referralCode: { type: String },
    signupInvite: {
      type: new Schema(
        {
          source: { type: String, enum: SIGNUP_INVITE_SOURCES, required: true },
          inviteId: { type: String, required: true },
          organizationId: { type: String },
          at: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    // Immutable so no update path can rewrite it; see IUser.signupClientId.
    signupClientId: { type: String, default: null, immutable: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
    // No default: absent means the user never picked an account (see IUser.hasChosenPayer).
    hasChosenPayer: { type: Boolean },
    loginRecords: [LoginRecordSchema],
    // reset password
    resetPasswordToken: { type: String, default: null },
    resetPasswordSentAt: { type: Date, default: null },
    resetPasswordExpires: { type: Date, default: null },
    // Monotonic kill-switch counter embedded in issued JWTs. Bumped on
    // security-relevant mutations (password reset, MFA change, OAuth unlink)
    // to invalidate every previously-issued token server-side.
    tokenVersion: { type: Number, default: 0 },
    // Bumped only to fence OAuth client role grants against account deletion (oauthClientAdmin.ts).
    roleAssignmentVersion: { type: Number, select: false },
    // force password change on first login (admin-created users)
    forcePasswordChangeRequired: { type: Boolean, default: false },

    // AUP/ToS acceptance + 18+ age attestation recorded at account creation (P0-B abuse
    // gate). Top-level so the legal record is server-authoritative. Optional (no `required`)
    // so legacy docs still load; the server middleware treats an absent version as "not accepted"
    // (fail-closed), and the grandfather migration backfills a sentinel for pre-existing accounts.
    // NO `default: null` on purpose: a default would make `toJSON()` materialize the field on every
    // legacy read, so any spread-into-$set update or `user.save()` (e.g. websocket/connect) run
    // BEFORE the backfill would persist `aupAcceptedVersion: null` - which the migration's
    // `$exists: false` branch would then miss, trapping that user on the interstitial. Leaving the
    // path absent keeps legacy docs matchable by the backfill. Readers use a falsy check, so
    // absent vs null is equivalent at the gate.
    aupAcceptedVersion: { type: String },
    aupAcceptedAt: { type: Date },
    ageAttestedAdult: { type: Boolean },
    // Stamped by the Stripe webhook when the payer ticks Checkout's terms checkbox.
    checkoutTermsAcceptedVersion: { type: String },
    checkoutTermsAcceptedAt: { type: Date },

    // email verification
    emailVerified: { type: Boolean, default: false, index: true },
    emailVerificationToken: { type: String, default: null, index: true },
    emailVerificationSentAt: { type: Date, default: null },
    emailVerificationExpires: { type: Date, default: null, index: true },
    emailVerifiedAt: { type: Date, default: null },
    emailVerificationUsed: { type: Boolean, default: null }, // Prevent token reuse

    // pending email change
    pendingEmail: { type: String, default: null },
    pendingEmailToken: { type: String, default: null, index: true },
    pendingEmailSentAt: { type: Date, default: null },
    pendingEmailExpires: { type: Date, default: null, index: true },
    pendingEmailUsed: { type: Boolean, default: null }, // Prevent token reuse

    googleDrive: {
      default: null,
      type: {
        accessToken: { type: String, required: true },
        refreshToken: { type: String, required: false },
        expiresAt: { type: Date, required: true },
      },
    },

    atlassianConnect: {
      default: null,
      type: {
        accessToken: { type: String, required: true },
        refreshToken: { type: String, required: true },
        expiresAt: { type: Date, required: true },
        siteName: { type: String, required: false }, // Not required during pending_site_selection
        resources: [
          {
            id: { type: String, required: true },
            name: { type: String, required: true },
            url: { type: String, required: true },
            scopes: { type: [String], required: true },
            resourceType: { type: String, required: false },
            productType: { type: String, required: false },
          },
        ],
        connectedAt: { type: Date, default: Date.now },
        status: {
          type: String,
          enum: ['connected', 'needs_reconnect', 'pending_site_selection'],
          default: 'connected',
        },
        disconnectReason: { type: String, required: false },
        selectedResourceId: { type: String, required: false },
        pendingSelectionExpiresAt: { type: Date, required: false },
      },
    },

    notionConnect: {
      default: null,
      type: NotionConnectSchema,
    },

    /** Single-use nonce for Notion OAuth; set at connect, consumed at callback. */
    pendingNotionOAuthNonce: { type: String, required: false, select: false },

    blogIntegration: {
      default: null,
      type: {
        apiKey: { type: String, required: true },
        baseUrl: { type: String, required: true },
        defaultAuthor: { type: String, required: false },
        defaultTags: { type: [String], required: false },
        connectedAt: { type: Date, default: Date.now },
      },
    },

    // Token rotation tracking per integration
    integrationRotation: {
      default: {},
      type: {
        github: {
          lastRotationInitiatedAt: { type: Date, required: false },
          lastRotationReason: { type: String, required: false },
          _id: false,
        },
        atlassian: {
          lastRotationInitiatedAt: { type: Date, required: false },
          lastRotationReason: { type: String, required: false },
          _id: false,
        },
        slack: {
          lastRotationInitiatedAt: { type: Date, required: false },
          lastRotationReason: { type: String, required: false },
          _id: false,
        },
        notion: {
          lastRotationInitiatedAt: { type: Date, required: false },
          lastRotationReason: { type: String, required: false },
          _id: false,
        },
        _id: false,
      },
    },

    lastActiveAt: { type: Date },
    isOnline: { type: Boolean, default: false },

    // Written by apps/client/server/middlewares/clientUsage.ts; keys must match CLIENT_SURFACES.
    // A hydrated doc reads an unset surface as {} (truthy): test `lastSeenAt`, not the surface object.
    clientUsage: {
      web: { firstSeenAt: Date, lastSeenAt: Date, version: String },
      desktop: { firstSeenAt: Date, lastSeenAt: Date, version: String },
      cli: { firstSeenAt: Date, lastSeenAt: Date, version: String },
      mcp: { firstSeenAt: Date, lastSeenAt: Date, version: String },
      api: { firstSeenAt: Date, lastSeenAt: Date, version: String },
    },

    mementos: [
      {
        type: Schema.Types.ObjectId,
        ref: 'Memento',
        default: [],
      },
    ],
    photoUrl: { type: String, default: null },

    // Slack integration settings
    slackSettings: {
      slackUserId: { type: String, required: false },
      slackTeamId: { type: String, required: false },
      slackUserToken: { type: String, required: false, select: false }, // User token for reminders API (protected by select: false)
      slackUserScopes: { type: [String], required: false, default: [] }, // OAuth scopes granted by user
      slackTeamDomain: { type: String, required: false },
      slackDisplayName: { type: String, required: false },
      slackLinkedAt: { type: Date, required: false },
      defaultNotebookId: { type: String, required: false },
      autoCreateNotebook: { type: Boolean, required: false, default: true },
      notebookNamePrefix: { type: String, required: false, default: 'Slack Chat' },
      lastUsedAgent: { type: String, required: false },
      defaultProjectId: { type: String, required: false }, // Optional project for auto-created notebooks
      // Per-agent notebook routing (optional)
      agentNotebookRouting: {
        dev: { type: String, required: false },
        pm: { type: String, required: false },
        analyst: { type: String, required: false },
        researcher: { type: String, required: false },
        agent: { type: String, required: false },
      },
      keywordRouting: { type: [KeywordRoutingRuleSchema], required: false, default: [] },
      customAgentId: { type: String, required: false }, // User's custom agent for @agent command
      githubNotifications: {
        enabled: { type: Boolean, required: false, default: false },
        githubUsername: { type: String, required: false },
        prOpened: { type: Boolean, required: false, default: true },
        prReviewRequested: { type: Boolean, required: false, default: true },
        prApproved: { type: Boolean, required: false, default: true },
        prChangesRequested: { type: Boolean, required: false, default: true },
        prMerged: { type: Boolean, required: false, default: true },
        ciFailed: { type: Boolean, required: false, default: true },
        ciPassed: { type: Boolean, required: false, default: false },
        mentions: { type: Boolean, required: false, default: true },
        channels: {
          default: { type: String, required: false },
          ciAlerts: { type: String, required: false },
        },
        lastNotificationAt: { type: Date, required: false },
        notificationCount: { type: Number, required: false, default: 0 },
      },
    },

    // MFA (Multi-Factor Authentication) field
    mfa: { type: MFASchema, default: null },
    // Last accepted TOTP time step (unix seconds / 30), see IUser.totpLastStep.
    totpLastStep: { type: Number, default: null },

    // User preferences
    showCreditsUsed: { type: Boolean, default: true },

    // Email Integration (Email-to-Platform Ingestion)
    platformEmailAddress: { type: String, unique: true, sparse: true },
    authorizedEmailAddresses: { type: [String], default: [] },
    // Addresses this user held before; never reassigned to anyone else.
    releasedPlatformEmailAddresses: {
      type: [
        new Schema(
          { address: { type: String, required: true }, releasedAt: { type: Date, required: true } },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    preferredVoice: { type: String, default: null },
    voiceOverrideId: { type: String, default: null },
    preferredRealtimeVoice: { type: String, default: null },
    assistantName: { type: String, default: null },
    voiceSystemPromptOverride: { type: String, default: null },
    preferredReasoningEffort: {
      type: String,
      enum: ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
      default: 'auto',
    },

    // Cross-device user preferences (synced from client localStorage). Defaults to null, not
    // {} - a dot-path $set (e.g. 'preferences.foo') on a user who has never set a preference
    // fails with "Cannot create field 'foo' in element {preferences: null}"; coerce to {} in
    // a separate update first (see docx-template.ts) before writing a nested path.
    preferences: { type: UserPreferencesSchema, default: null },

    lastCreditGrantAt: { type: Date, required: false },

    // Written once at signup, consent-gated - see IUser.acquisition.
    acquisition: { type: UserAcquisitionSchema, required: false, default: undefined },
    // Written once at signup - see IUser.signupMeta.
    signupMeta: { type: SignupMetaSchema, required: false, default: undefined },
    // Written once at an OAuth signup that landed on another account's notebook - see IUser.signupLanding.
    signupLanding: {
      type: new Schema(
        { notebookOwnerId: { type: String, required: true }, capturedAt: { type: Date, required: true } },
        { _id: false }
      ),
      required: false,
      default: undefined,
    },
    // Recomputed by userService.refreshSignupRiskScore - see IUser.riskScore.
    riskScore: { type: RiskScoreSchema, required: false, default: undefined },
    // Written by riskReviewAutoApproval (apps/client) - see IUser.riskReviewAutoApproval.
    riskReviewAutoApproval: {
      type: new Schema(
        {
          policy: { type: String, required: true, enum: [...SIGNUP_RISK_AUTO_APPROVAL_POLICIES] },
          decidedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      required: false,
      default: undefined,
    },
    // Written by setRiskReviewState on an admin reopen and by reopenRiskAutoApproval - see IUser.riskReviewReopenedAt.
    riskReviewReopenedAt: { type: Date, required: false, default: undefined },
    // Written by forfeitSignupUnlock (apps/client/server/credits/paymentUnlockForfeit.ts) - see IUser.paymentRiskEventAt.
    paymentRiskEventAt: { type: Date, required: false, default: undefined },
    // Written by markRiskReviewAutoChecked - see IUser.riskReviewAutoCheckedAt.
    riskReviewAutoCheckedAt: { type: Date, required: false, default: undefined },
    // Written by userService.refreshRiskEvidence - see IUser.riskEvidence.
    riskEvidence: { type: RiskEvidenceSchema, required: false, default: undefined },
    isSynthetic: { type: Boolean, required: false },
    // See IUser.isInternal. No default, like isSynthetic: absent reads as "not marked".
    isInternal: { type: Boolean, required: false },
    // See IUser.accountSegment. No default: absent reads as customer.
    accountSegment: { type: String, required: false, enum: [...USER_ACCOUNT_SEGMENTS] },
    // See IUser.isPersona. Written only by the persona mint route.
    isPersona: { type: Boolean, required: false },
    personaExpiresAt: { type: Date, required: false },
    // See IUser.mfaEnforcement. Written only by the e2e create-user route.
    mfaEnforcement: { type: String, enum: ['force'], required: false },
    personaName: { type: String, required: false },
    personaOwnerId: { type: String, required: false },
    personaLoginCodeHash: { type: String, required: false },
    personaLoginCodeExpiresAt: { type: Date, required: false },
    firstValueAt: { type: Date, required: false },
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

// The permissions the user's admin roles carry, resolved per request into $locals by
// packages/server-utils/src/auth/adminRoles.ts. A virtual so toJSON() carries it to the self view
// while save() never persists it; undefined when roles were not resolved for this read. A
// lean({ virtuals: true }) read runs this getter on a plain object, which has no $locals.
UserSchema.virtual('roleAdminPermissions').get(function () {
  return this.$locals?.roleAdminPermissions;
});

// Dedupe key for an authProviders entry: strategy and id joined by a U+0000 delimiter, a
// byte no legitimate strategy or id contains - nothing schema-level enforces this (the
// strategy enum blocks it on validated paths; id has no validator), but no real value
// carries it. Written as an escape (not a raw NUL) so the file stays greppable; see #1221.
// Exported so the delimiter's separating property is unit-tested directly (see
// UserModel.test.ts).
export const authProviderDedupeKey = (strategy: AuthStrategy, id: string | null): string =>
  `${strategy}\u0000${id ?? ''}`;

// Duplicate-(strategy, id) integrity guard for authProviders. A concurrent
// first-login race (two logins racing stage-1 miss -> stage-2 miss, see
// verifyCallback.ts) can try to persist the same provider identity twice on
// one user; the authProviders_strategy_id index below is deliberately
// NON-unique (legacy id:null rows), so the guard lives here at the app level.
// Dedupes rather than rejects so pre-existing duplicate rows self-heal on the
// next save instead of locking the account out. Later entries win: they carry
// the freshest tokens. Complements the same-strategy collapse in
// oauthAccountLink.ts applyAccountLink(), which covers the updateOne link path
// this save hook never sees.
UserSchema.pre('save', function () {
  const providers = this.authProviders;
  if (Array.isArray(providers) && providers.length > 1) {
    const lastIndexByKey = new Map<string, number>();
    providers.forEach((p, i) => lastIndexByKey.set(authProviderDedupeKey(p?.strategy, p?.id), i));
    if (lastIndexByKey.size !== providers.length) {
      this.authProviders = providers.filter(
        (p, i) => lastIndexByKey.get(authProviderDedupeKey(p?.strategy, p?.id)) === i
      );
    }
  }
});

// Derived from _id, so it never changes after create; insert paths that skip document middleware
// (insertMany, bulkWrite) are covered by the backfill migration rather than this hook.
UserSchema.pre('save', function () {
  if (this.isNew && !this.providerEndUserId) this.providerEndUserId = toProviderEndUserId(String(this._id));
});

// Stripe-customer resolution for business metrics.
UserSchema.index({ stripeCustomerId: 1 }, { name: 'user_stripeCustomerId' });
// Admin lookup of the account behind a provider safety notice. Partial so accounts created before the
// backfill are not indexed as null. Explicit name so migration 20260921241030 and autoIndex agree.
UserSchema.index(
  { providerEndUserId: 1 },
  {
    unique: true,
    partialFilterExpression: { providerEndUserId: { $type: 'string' } },
    name: 'user_providerEndUserId',
  }
);

// This will support the $or queries in findByUsernameOrEmail efficiently
UserSchema.index({
  username: 1,
  email: 1,
});

// email is unique only when it is actually present as a string. A plain unique
// index treats every null/absent email as the SAME value, so only one emailless
// account could exist - every subsequent OAuth/SSO signup without an email (e.g.
// a private GitHub email) collided with E11000 on `email_1`. The partial filter
// scopes uniqueness to real emails and excludes emailless docs from the index.
// Existing deployments are migrated by 20260619000000_user-email-partial-unique-index.
UserSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: 'string' } }, name: 'email_1' }
);

// One free-credit grant per inbox: see claimFreeCreditGrant. Partial so unclaimed accounts are
// not indexed. Existing deployments are backfilled and indexed by migration 20260921235965.
UserSchema.index(
  { freeCreditClaimEmail: 1 },
  {
    unique: true,
    partialFilterExpression: { freeCreditClaimEmail: { $type: 'string' } },
    name: 'freeCreditClaimEmail_1',
  }
);

// Same-mailbox account links (findSameMailboxPeers, countSameMailboxPeers). Partial so accounts with no usable email are not
// indexed. Explicit name so migration 20261215031926 and autoIndex agree.
UserSchema.index(
  { mailboxKey: 1 },
  { partialFilterExpression: { mailboxKey: { $type: 'string' } }, name: 'user_mailboxKey' }
);

// Case-insensitive email index for collation-based lookups (findByEmail).
// The existing email_1 index is case-sensitive and won't be used by .collation() queries.
UserSchema.index(
  { email: 1 },
  {
    collation: { locale: 'en', strength: 2 },
    partialFilterExpression: { email: { $type: 'string' } },
    name: 'email_ci',
  }
);

// Case-insensitive username index for collation-based lookups (findAllByEmailsOrUsernames).
// Same reasoning as email_ci above: the case-sensitive username_1 index above won't be used
// by a .collation() query, and without a matching collated index that $in falls back to a
// full collection scan.
UserSchema.index({ username: 1 }, { collation: { locale: 'en', strength: 2 }, name: 'username_ci' });
// Serves the data subject lookup of accounts holding an address, which queries email_ci with the same
// collation (packages/server-utils/src/dataSubject/accountSubject.ts). Built by the ensure-user-previous-emails-index migration.
UserSchema.index(
  { previousEmails: 1 },
  { collation: { locale: 'en', strength: 2 }, sparse: true, name: 'user_previousEmails_ci' }
);

// resetPasswordToken index intentionally removed - password reset flow replaced by OTC email auth
// Non-unique multikey index for the two-stage OAuth lookup (stage-1 matches by provider identity).
// NOT unique: legacy rows carry id:null; a unique multikey would collide every (strategy, null).
// Explicit name MUST match migration 20260620000000's createIndex name, otherwise autoIndex
// (mongo.ts) and the migrator create the same key pattern under two names -> IndexKeySpecsConflict.
UserSchema.index({ 'authProviders.strategy': 1, 'authProviders.id': 1 }, { name: 'authProviders_strategy_id' });
// Serves the group-membership reads added by org-groups #1172: the per-group memberCount on
// GET /organizations/:id/groups and the $pull in removeGroupsFromAllUsers on group-type revoke.
// Without it both scan the full users collection. Explicit name so the migration and autoIndex
// (mongo.ts) agree - see the authProviders_strategy_id note above.
UserSchema.index({ groups: 1 }, { name: 'user_groups' });
UserSchema.index({ createdAt: 1, 'signupMeta.ja4': 1 }, { name: 'user_signup_fingerprint_window' });
// Serves the forward member lookup in OrganizationRepository.findMemberUserIds, which the org
// feedback report and its drill-down routes call on every request. Without it that read scans the
// full users collection. Explicit name so the migration and autoIndex (mongo.ts) agree - see the
// authProviders_strategy_id note above.
UserSchema.index({ organizationId: 1 }, { name: 'user_organizationId' });
// Members of a role: the member count refused on delete and reported on edit, and access review.
// Explicit name so migration 20261114140117 and autoIndex agree.
UserSchema.index({ adminRoleIds: 1 }, { name: 'user_adminRoleIds' });
// Serves the per-organization lookup of accounts an org invite unlocked.
// Sparse: only those accounts carry the field. Explicit name so the migration
// 20260921235968 and autoIndex (mongo.ts) agree.
UserSchema.index({ 'signupGrant.unlockedOrgId': 1 }, { sparse: true, name: 'signupGrant_unlockedOrgId' });
UserSchema.index({ createdAt: 1 });
// Serves the signupIpRetention cron's range scan for signups past the retention window. Sparse:
// accounts created before signup network capture carry no signupMeta. Explicit name so migration
// 20260921235973 and autoIndex agree - see the authProviders_strategy_id note above.
UserSchema.index({ 'signupMeta.capturedAt': 1 }, { name: 'user_signupMeta_capturedAt', sparse: true });
// Serves the linked-account lookup by signup IP (packages/server-utils/src/billing/linkedAccounts.ts). Partial:
// the signupIpRetention cron clears the IP, and older accounts never had one. Explicit name so migration
// 20260921236600 and autoIndex agree.
UserSchema.index(
  { 'signupMeta.ip': 1 },
  { name: 'user_signupMeta_ip', partialFilterExpression: { 'signupMeta.ip': { $type: 'string' } } }
);
// Expiry stamping of graduated holds (apps/workers/src/cron/abuseAssessmentSweep.ts). Only accounts that
// carry a hold: a null-equality filter would also match every account with no holds field.
UserSchema.index(
  { 'interventionHolds.expiresAt': 1 },
  {
    name: 'user_interventionHolds_expiresAt_held',
    partialFilterExpression: { 'interventionHolds.expiresAt': { $exists: true } },
  }
);
UserSchema.index({ 'slackSettings.slackUserId': 1 });
UserSchema.index({ 'slackSettings.githubNotifications.githubUsername': 1 });
UserSchema.index({ 'atlassianConnect.status': 1 });
UserSchema.index({ 'notionConnect.status': 1 });
// Admin users list: the Signed up, Last active and Credits sorts and the built-in view counts
// (packages/server-utils/src/admin/usersList/listAdminUsers.ts). The sort keys end in _id because
// adminUsersSort adds an _id tiebreak, and a sort only uses an index whose key it prefixes; each
// serves both directions. The flag and band indexes are partial/sparse so they stay small. Built
// by the ensure-user-admin-list-indexes migration.
UserSchema.index({ createdAt: -1, _id: -1 }, { name: 'user_createdAt_id' });
UserSchema.index({ lastActiveAt: -1, _id: -1 }, { name: 'user_lastActiveAt_id' });
UserSchema.index({ currentCredits: -1, _id: -1 }, { name: 'user_currentCredits_id' });
UserSchema.index({ isBanned: 1 }, { partialFilterExpression: { isBanned: true }, name: 'user_isBanned_true' });
// Serve findModerationReviewQueue, one per $or branch. Not partial: a partial index is only chosen when
// the query provably implies its filter, which an $in does not; sparse keeps users with no moderation
// state out. Built by the ensure-user-moderation-review-indexes migration.
UserSchema.index({ 'moderation.status': 1 }, { sparse: true, name: 'user_moderation_status' });
UserSchema.index({ 'moderation.hits.categories': 1 }, { sparse: true, name: 'user_moderation_hit_categories' });
// The persona caps and expiry sweep read only persona accounts, a handful among all users.
UserSchema.index(
  { isPersona: 1, personaExpiresAt: 1 },
  { partialFilterExpression: { isPersona: true }, name: 'user_isPersona_expiresAt' }
);
// Login-code redemption looks a persona up by the code's hash; only personas with a pending code carry one.
UserSchema.index(
  { personaLoginCodeHash: 1 },
  { partialFilterExpression: { personaLoginCodeHash: { $type: 'string' } }, name: 'user_personaLoginCodeHash' }
);
UserSchema.index({ 'signupGrantAssessment.band': 1 }, { sparse: true, name: 'user_signupGrantAssessment_band' });
// Serves findPendingRiskReviews (the signup risk review queue). Name and keys must match migration
// 20260921235956 byte-for-byte.
UserSchema.index({ 'riskScore.reviewState': 1, 'riskScore.score': -1 }, { name: 'user_riskScore_review' });
// Serves the held-grants admin list and release sweep, and the activity drip held-tranche existence check.
UserSchema.index(
  { signupGrantHeldReason: 1, _id: 1 },
  { partialFilterExpression: { signupGrantHeldReason: { $type: 'string' } }, name: 'user_signupGrantHeldReason' }
);
// Serves the Invite Center pending list and exposure summary. Built by the ensure-user-signup-grant-stage-index migration.
UserSchema.index(
  { 'signupGrant.stage': 1, _id: 1 },
  { partialFilterExpression: { 'signupGrant.stage': { $type: 'string' } }, name: 'user_signupGrant_stage' }
);
// Serves the held-release job's scan for payment unlocks whose settling window has passed.
UserSchema.index(
  { 'signupGrant.heldUnlock.releaseAt': 1, _id: 1 },
  {
    partialFilterExpression: { 'signupGrant.heldUnlock.releaseAt': { $type: 'date' } },
    name: 'user_signupGrant_heldUnlock_releaseAt',
  }
);
// Serves the inviter's referral counts (invited, active). Built by the ensure-referral-inviter-indexes migration.
UserSchema.index({ referredByUserId: 1 }, { name: 'user_referredByUserId' });
// Resolves a share-link visit to its owner and keeps two accounts from minting the same code. Built by the
// ensure-referral-code-index migration.
UserSchema.index(
  { referralCode: 1 },
  { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } }, name: 'user_referralCode' }
);
// Serves the account deletion purge job's scan for grace periods that have ended.
UserSchema.index(
  { 'deletion.scheduledFor': 1 },
  { partialFilterExpression: { 'deletion.scheduledFor': { $type: 'date' } }, name: 'user_deletion_scheduledFor' }
);
// Serves the brief-schedule reconciler's due scan; only users with a schedule on carry the field.
UserSchema.index(
  { nextBriefAt: 1 },
  { partialFilterExpression: { nextBriefAt: { $type: 'date' } }, name: 'user_nextBriefAt' }
);
// Serves the block-end brief due scan; only opted-in users with a pending block carry the field.
UserSchema.index(
  { nextBlockBriefAt: 1 },
  { partialFilterExpression: { nextBlockBriefAt: { $type: 'date' } }, name: 'user_nextBlockBriefAt' }
);
// Serves the per-client sign-up counts and the admin users filter; partial because almost every user has no client.
const SIGNUP_CLIENT_ID_INDEX_FILTER = { signupClientId: { $type: 'string' } } as const;
UserSchema.index(
  { signupClientId: 1, createdAt: -1 },
  { partialFilterExpression: SIGNUP_CLIENT_ID_INDEX_FILTER, name: 'user_signupClientId_createdAt' }
);

/** Match on signupClientId that states the partial index's filter, which the planner needs to pick that index. */
export const signupClientIdMatch = (value: string | { $in: string[] }) => ({
  signupClientId: {
    ...SIGNUP_CLIENT_ID_INDEX_FILTER.signupClientId,
    ...(typeof value === 'string' ? { $eq: value } : value),
  },
});
// platformEmailAddress index is already created by the 'unique: true' option in the schema definition
UserSchema.index(
  { 'releasedPlatformEmailAddresses.address': 1 },
  { sparse: true, name: 'user_releasedPlatformEmailAddresses_address' }
);

// Add text index for fast user search in admin panel
UserSchema.index(
  { username: 'text', email: 'text', name: 'text' },
  {
    weights: { username: 10, name: 5, email: 2 },
    background: true,
    name: 'user_search_text',
  }
);

// TODO: Move to a utility file
export const validatePassword = async function (user: IUserDocument, password: string): Promise<boolean> {
  return !!user.password && bcrypt.compare(password, user.password);
};

// TODO: Move to a utility file
export const changeStorageSize = async function (user: IUserDocument, size: number) {
  user.currentStorageSize += size;

  // Prevent negative storage size
  if (user.currentStorageSize < 0) {
    user.currentStorageSize = 0;
  }
};

/**
 * Update pipeline counting one MFA attempt at `now`. Stage 1 increments failedAttempts, resetting
 * to 1 when the last failure is older than the reset window; stage 2 sets lockedUntil from stage
 * 1's output, so the increment and the lockout land in one atomic write.
 */
function mfaAttemptPipeline(now: Date): PipelineStage.Set[] {
  return [
    {
      $set: {
        'mfa.failedAttempts': {
          $cond: {
            if: {
              $and: [
                { $gt: [{ $ifNull: ['$mfa.lastFailedAttempt', null] }, null] },
                {
                  $gt: [
                    { $subtract: [now, { $ifNull: ['$mfa.lastFailedAttempt', now] }] },
                    MFA_ATTEMPT_RESET_WINDOW_MS,
                  ],
                },
              ],
            },
            then: 1,
            else: { $add: [{ $ifNull: ['$mfa.failedAttempts', 0] }, 1] },
          },
        },
        'mfa.lastFailedAttempt': now,
      },
    },
    {
      $set: {
        'mfa.lockedUntil': {
          $cond: {
            if: { $gte: ['$mfa.failedAttempts', MFA_MAX_FAILED_ATTEMPTS] },
            then: new Date(now.getTime() + MFA_LOCKOUT_DURATION_MS),
            else: '$$REMOVE',
          },
        },
      },
    },
  ];
}

/**
 * Structural guard for the select:false MFA secrets (`mfa.totpSecret` / `mfa.backupCodes`).
 *
 * Because those fields are select:false, any read other than `findByIdWithMfaSecrets` returns an
 * `mfa` subdocument WITHOUT them. Persisting such a subdocument via an update - repository writes
 * (`$set: { mfa }`) OR direct model calls (`User.updateOne(filter, { mfa })`, `findByIdAndUpdate`) -
 * would REPLACE the stored subdocument and erase the secrets while leaving `totpEnabled: true`,
 * permanently bricking MFA. Update operations run no document validators, so the schema's
 * `required: true` on `totpSecret` does not catch it.
 *
 * This query middleware strips any `mfa` value that is an object lacking `totpSecret` (a
 * secret-less echo) from the update - in both `$set` and top-level forms - so the stored
 * subdocument is left untouched. It sits at the schema layer (not the repository) so it covers
 * every write path, present and future. Deliberate MFA writes load the secrets first
 * (`findByIdWithMfaSecrets`) and therefore carry `totpSecret`, so they pass through unchanged;
 * deliberate teardowns pass `mfa: null` (falsy, not an object), which also passes through.
 * A passkey-only user has no secret at all, so every write for them must be field-level (dotted)
 * or a pipeline (see atomicEnablePasskeyMfa), never a whole `mfa` object.
 */
function stripSecretlessMfaFromUpdate(this: Query<unknown, IUserDocument>) {
  const update = this.getUpdate() as Record<string, unknown> | null;
  if (!update) return;
  const isSecretlessMfa = (value: unknown): boolean =>
    !!value && typeof value === 'object' && !(value as { totpSecret?: string }).totpSecret;

  if (isSecretlessMfa(update.mfa)) {
    delete update.mfa;
  }
  const set = update.$set as Record<string, unknown> | undefined;
  if (set && isSecretlessMfa(set.mfa)) {
    delete set.mfa;
  }
  this.setUpdate(update);
}

/**
 * Encrypts `mfa.totpSecret` (and `mfa.pendingBackupCodes`) on every update that writes it, so a
 * read-only DB or backup exposure cannot mint second-factor codes. Covers the whole-subdocument forms (`{ mfa }`, `$set: { mfa }`)
 * that setupMFA and the snapshot writers (passkey authenticate, regenerate-backup-codes) use, and the
 * dotted `mfa.totpSecret` form. encryptAtRest leaves ciphertext untouched, so re-writing an
 * already-encrypted value is a no-op. Must stay in sync with the decrypt in findByIdWithMfaSecrets.
 */
const MFA_ENCRYPTED_FIELDS = ['totpSecret', 'pendingBackupCodes'] as const;

function encryptTotpSecretInUpdate(this: Query<unknown, IUserDocument>) {
  const update = this.getUpdate() as Record<string, unknown> | null;
  if (!update || Array.isArray(update)) return;

  const encrypt = (value: string) => (isEncrypted(value) ? value : encryptAtRest(value));
  const encryptIn = (container: Record<string, unknown> | undefined) => {
    if (!container) return;
    const mfa = container.mfa as Record<string, unknown> | null | undefined;
    if (mfa && typeof mfa === 'object') {
      const encrypted = { ...mfa };
      for (const field of MFA_ENCRYPTED_FIELDS) {
        if (typeof encrypted[field] === 'string') encrypted[field] = encrypt(encrypted[field]);
      }
      container.mfa = encrypted;
    }
    for (const field of MFA_ENCRYPTED_FIELDS) {
      const dotted = container[`mfa.${field}`];
      if (typeof dotted === 'string') container[`mfa.${field}`] = encrypt(dotted);
    }
  };

  encryptIn(update);
  encryptIn(update.$set as Record<string, unknown> | undefined);
  this.setUpdate(update);
}

UserSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], stripSecretlessMfaFromUpdate);

const isHashedAnswer = (answer: string): boolean => /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(answer);
async function hashSecurityQuestions(questions: unknown): Promise<void> {
  if (!Array.isArray(questions)) return;
  if (questions.length > 10) throw new Error('At most 10 security questions are allowed');
  for (const question of questions) {
    if (typeof question !== 'object' || question === null || typeof question.answer !== 'string') continue;
    if (question.answer.length > 1024) throw new Error('Security answer is too long');
    if (!isHashedAnswer(question.answer)) question.answer = await bcrypt.hash(question.answer, 12);
  }
}

UserSchema.pre('validate', async function () {
  if (this.isModified('securityQuestions')) await hashSecurityQuestions(this.securityQuestions);
});
UserSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], async function () {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return;
  for (const container of [update, update.$set, update.$setOnInsert]) {
    if (!container || typeof container !== 'object') continue;
    await hashSecurityQuestions(container.securityQuestions);
    for (const [path, value] of Object.entries(container)) {
      if (!/^securityQuestions\.[^.]+\.answer$/.test(path) || typeof value !== 'string') continue;
      if (value.length > 1024) throw new Error('Security answer is too long');
      container[path] = isHashedAnswer(value) ? value : await bcrypt.hash(value, 12);
    }
  }
});

UserSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], encryptTotpSecretInUpdate);

/**
 * Keeps mailboxKey in step with every update that writes `email` (top-level, $set, $setOnInsert or
 * $unset). Writes that skip middleware (raw collection, insertMany) are covered by the backfill migration.
 */
function syncMailboxKeyInUpdate(this: Query<unknown, IUserDocument>) {
  const update = this.getUpdate() as Record<string, unknown> | null;
  if (!update || Array.isArray(update)) return;
  const set = update.$set as Record<string, unknown> | undefined;
  const unset = update.$unset as Record<string, unknown> | undefined;
  const setOnInsert = update.$setOnInsert as Record<string, unknown> | undefined;
  const written = 'email' in update ? update.email : set && 'email' in set ? set.email : undefined;
  if (written !== undefined || (unset && 'email' in unset)) {
    const key = typeof written === 'string' ? mailboxKeyOf(written) : null;
    if (key) update.$set = { ...set, mailboxKey: key };
    else update.$unset = { ...unset, mailboxKey: '' };
  }
  if (setOnInsert && typeof setOnInsert.email === 'string') {
    const key = mailboxKeyOf(setOnInsert.email);
    if (key) setOnInsert.mailboxKey = key;
  }
  this.setUpdate(update);
}

UserSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], syncMailboxKeyInUpdate);

// The document-save counterpart of syncMailboxKeyInUpdate (User.create / doc.save()).
UserSchema.pre('save', function () {
  if (this.isNew || this.isModified('email')) this.mailboxKey = mailboxKeyOf(this.email) ?? undefined;
});

// The document-save counterpart of encryptTotpSecretInUpdate (User.create / doc.save()).
UserSchema.pre('save', function () {
  if (this.mfa?.totpSecret && !isEncrypted(this.mfa.totpSecret) && this.isModified('mfa.totpSecret')) {
    this.mfa.totpSecret = encryptAtRest(this.mfa.totpSecret);
  }
  const pendingCodes = this.mfa?.pendingBackupCodes;
  if (pendingCodes && !isEncrypted(pendingCodes) && this.isModified('mfa.pendingBackupCodes')) {
    this.mfa!.pendingBackupCodes = encryptAtRest(pendingCodes);
  }
});

export const User =
  (mongoose.models.User as unknown as IUserModel) ?? model<IUserDocument, IUserModel>('User', UserSchema);
export default User;

export const userRepository = new UserRepository(User);
