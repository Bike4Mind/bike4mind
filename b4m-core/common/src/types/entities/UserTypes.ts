import type { AdminErasureCollection } from './adminDataErasure';
import { IBaseRepository, IMongoDocument } from '.';
import { ISessionDocument } from './SessionTypes';
import { IRegInviteDocument } from './RegistrationInviteType';
import { IOrganizationDocument } from './OrganizationTypes';
import { ICounters } from './CounterTypes';
import type { InterruptionFeedback, PushNotificationPreferences } from '../../schemas/pushNotification';
import type { BriefSchedule } from '../../schemas/brief';
import type { TextSize } from '../../textSize';
import { IMementoDocument } from './MementoTypes';
import {
  ICreditHolder,
  ICreditHolderCappedIncrement,
  IUserOwnedAgentCredits,
  ICreditHolderFlooredDebit,
  ICreditHolderMethods,
} from './CreditHolderTypes';
import { PaginatedResponse, UserReasoningEffort } from '../common';
import type { AuthStrategy } from '../../schemas/user';
import type { InterventionHold } from '../../schemas/autoContainment';
import type { SuspensionReasonCategory } from '../../accountSuspensionCategories';
import type { SignupRiskSignal } from '../../schemas/settings';
import type { SignupRiskAutoApprovalPolicy } from '../../schemas/signupRiskReview';
import type { RiskEvidenceRecord, RiskEvidenceSummary, RiskEvidenceTrigger } from '../../schemas/riskEvidence';
import type { SignupGrant, SignupGrantAssessment } from '../../signupGrant';
import type { ClientSurface } from '../analytics';
import type { AdminPermissionId } from '../../adminPermissions';
import type { UserAccountSegment } from './SpendExplorerTypes';

export enum CollectionType {
  NOTEBOOK = 'notebook',
  KNOWLEDGE = 'knowledge',
  PROJECT = 'project',
  AI_IMAGE = 'ai_image',
}

export interface Collection {
  id: string;
  type: CollectionType;
  name: string;
  updatedAt: Date;
  tags: string[];
  imageUrl?: string; // Optional field for image collections
}

export interface ISystemFileEntry {
  fileId: string;
  enabled: boolean;
}

/**
 * Network facts about the request that created or signed in to an account, read server-side
 * (apps/client server/auth/networkMeta.ts). Every field is null when unknown: a failed or missing
 * lookup never blocks auth.
 */
export interface INetworkMeta {
  ip: string | null;
  userAgent: string | null;
  asn: number | null;
  /** Operator name, known only for ASNs on the bundled hosting-provider list. */
  asnOrg: string | null;
  /** ISO 3166-1 alpha-2. */
  country: string | null;
  /** Whether the ASN is a hosting/datacenter network; null when the ASN is unknown. */
  isDatacenter: boolean | null;
  ja4?: string | null;
  /**
   * WAF anonymous-IP label matched; null on self-host and when ORIGIN_VERIFY_SECRET is absent (no WAF attached).
   * Only set to true on /api/otc/ paths -- the AnonymousIpList rule is scoped there;
   * false on other deployed paths means unchecked, not "not anonymous".
   */
  wafAnonIp?: boolean | null;
  /** WAF bot-control bot label matched; null on self-host and when ORIGIN_VERIFY_SECRET is absent (no WAF attached). */
  wafBotSignal?: boolean | null;
}

export interface ISignupMeta extends INetworkMeta {
  capturedAt: Date;
  /** Server-verified challenge proof; absent/null when skipped, unavailable, or a test secret was used. */
  challengeVerified?: true | null;
  /** The signup IP was on the Tor exit list; null when that could not be checked. */
  isTorExit?: boolean | null;
}

/**
 * Scoring can move none to pending. Pending holds AI access until an admin decides, except for a paid
 * account whose review was queued only by its signup grant hold (services accountState.ts);
 * recomputing never clears pending or changes an approved/banned ruling.
 */
export const SIGNUP_RISK_REVIEW_STATES = ['none', 'pending', 'approved', 'banned'] as const;
export type SignupRiskReviewState = (typeof SIGNUP_RISK_REVIEW_STATES)[number];

export const SIGNUP_RISK_REVIEW_CAUSES = ['grant_hold'] as const;
export type SignupRiskReviewCause = (typeof SIGNUP_RISK_REVIEW_CAUSES)[number];

export interface ISignupRiskAutoApproval {
  policy: SignupRiskAutoApprovalPolicy;
  decidedAt: Date;
}

export interface RiskEvidenceCoverage {
  accounts: number;
  withSignupMeta: number;
  withJa4: number;
  /** WAF label forwarding was on: both WAF fields are booleans, not null. */
  withWafSignals: number;
}

export interface ISignupRiskScore {
  /** 0-100, from scoreSignupRisk (b4m-core/services/src/userService/signupRiskScore.ts). */
  score: number;
  signals: { signal: SignupRiskSignal; points: number; reason: string }[];
  computedAt: Date;
  reviewState: SignupRiskReviewState;
  /**
   * Set only while the signup grant policy's hold is the one reason the review is pending. A score that needs
   * review clears it for good, and it is absent on reviews queued before it existed: absent means unknown.
   */
  reviewCause?: SignupRiskReviewCause;
}

export interface ILoginRecord {
  loginTime: Date;
  logoutTime?: Date; // Optional, in case the user doesn't explicitly logout
  userAgent: string;
  browser: string;
  operatingSystem: string;
  deviceType: string; // e.g., 'Mobile', 'Desktop', 'Tablet'
  screenResolution: string;
  viewportSize: string;
  colorDepth: number;
  pixelDepth: number;
  devicePixelRatio: number;
  ip?: string | '0.0.0.0'; // Collected server-side for accuracy and privacy
  location?: string; // Optional, more precise location if available/appropriate
  networkType?: string; // e.g., 'wifi', '4g'
}

export type UserLevelType = 'DemoUser' | 'PaidUser' | 'VIPUser' | 'ManagerUser' | 'AdminUser';

export const ROTATABLE_INTEGRATIONS = ['github', 'atlassian', 'slack', 'notion'] as const;
export type RotatableIntegration = (typeof ROTATABLE_INTEGRATIONS)[number];
export interface ISecurityQuestion {
  question: string;
  answer: string;
}

export interface IUserNote {
  timestamp: string;
  note: string;
  userName: string; // Who updated the note
}

export interface IKeywordRoutingRule {
  keywords: string[];
  notebookId: string;
}

/**
 * Use this on client side, it excludes Mongoose specific properties
 * that will not be present on the client side.
 */
export interface IMFAConfig {
  /** Absent for a passkey-only user, who never set up an authenticator app. */
  totpSecret?: string;
  totpEnabled: boolean;
  /**
   * True once a passkey was enrolled as a factor. Denormalized from the passkey collection so the
   * per-request "has MFA" check stays synchronous; set and cleared only through dotted writes
   * (see the user model's secret-less `mfa` guard).
   *
   * Authoritative only for a user without an authenticator app. An app user who registered
   * passkeys before this flag existed has it unset until their next registration (totpEnabled
   * carries their MFA meanwhile), so an absent flag alongside totpEnabled does not mean "no
   * passkeys": ask the passkey collection when that matters.
   */
  passkeyEnabled?: boolean;
  backupCodes: string[];
  setupAt: Date;
  lastUsedAt?: Date;
  /**
   * Plaintext backup codes (comma-joined) for a setup not yet verified, so a repeat setup call
   * can re-serve the codes the user already saved. Encrypted at rest; cleared on enable.
   */
  pendingBackupCodes?: string;
  // Server-side attempt tracking (can't be bypassed by refresh/cancel)
  failedAttempts?: number;
  lastFailedAttempt?: Date;
  lockedUntil?: Date;
}

/**
 * A WebAuthn credential (passkey) enrolled as an MFA factor. Lives in its own
 * collection rather than on `IMFAConfig`: the user model's guard strips any `mfa` write that
 * lacks the select:false `totpSecret`, which a credential write would routinely trip.
 * Binary fields are base64url-encoded.
 */
export interface IPasskeyCredential {
  id: string;
  userId: string;
  credentialId: string;
  /** COSE-encoded public key. */
  publicKey: string;
  /** Authenticator signature counter; a regression on use signals a cloned authenticator. */
  counter: number;
  transports?: string[];
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  name: string;
  createdAt: Date;
  lastUsedAt?: Date;
}

export type PasskeyChallengePurpose = 'registration' | 'authentication';

export interface IPasskeyCredentialRepository {
  create(input: Omit<IPasskeyCredential, 'id' | 'createdAt' | 'lastUsedAt'>): Promise<IPasskeyCredential>;
  listByUser(userId: string): Promise<IPasskeyCredential[]>;
  countByUser(userId: string): Promise<number>;
  findByCredentialId(userId: string, credentialId: string): Promise<IPasskeyCredential | null>;
  recordUse(id: string, counter: number): Promise<void>;
  /** Returns true when a credential was actually removed (false = unknown id or not this user's). */
  remove(id: string, userId: string): Promise<boolean>;
  /** `createdBefore` limits the purge to credentials older than that instant. */
  removeAllForUser(userId: string, options?: { createdBefore?: Date }): Promise<number>;
}

/**
 * Server-held WebAuthn challenges. One live challenge per user + purpose; `consume` returns it
 * at most once, so a captured ceremony response cannot be replayed.
 */
export interface IPasskeyChallengeRepository {
  issue(userId: string, purpose: PasskeyChallengePurpose, challenge: string): Promise<void>;
  consume(userId: string, purpose: PasskeyChallengePurpose): Promise<string | null>;
}

/**
 * User preferences that are synced to the database for cross-device persistence.
 * All fields are optional - missing/null means "use default".
 */
export interface IUserPreferences {
  language?: string;
  favoriteTags?: string[];
  favoriteModelIds?: string[];
  /** Workspace surface ids the user hid from their own UI; display only, access is unchanged (see surfaces.ts). */
  hiddenSurfaces?: string[];
  fileBrowserViewMode?: 'home' | 'list' | 'grid' | 'tags';
  optiSessionId?: string | null;
  lastUsedTextModel?: string | null;
  lastUsedImageModel?: string | null;
  lastUsedImageEditModel?: string | null;
  showDebug?: boolean;
  showHelp?: boolean;
  maxVisibleLines?: number;
  autoCollapseContent?: boolean;
  enableAutoScroll?: boolean;
  scrollbarWidth?: number;
  experimentalFeatures?: Partial<Record<string, boolean>>;
  contextTelemetryLevel?: 'none' | 'basic' | 'enhanced';
  /** ISO timestamp of last telemetry consent change (GDPR Article 7(3) proof) */
  contextTelemetryConsentedAt?: Date;
  rechartsDisplayMode?: 'inline' | 'artifact';
  /** Whether the Smart Tools catalog ("Individual tools") starts collapsed in the composer dropdown. Default: expanded. */
  toolsCatalogCollapsed?: boolean;
  /** File ID of the user's custom DOCX export template */
  docxTemplateFileId?: string | null;
  /**
   * Default behavior of the Agent-mode composer toggle.
   * Layer-2 of the two-layer gating: only takes effect when the Layer-1 gate
   * resolves true via `useFeatureEnabled('agentMode')` (admin `EnableAgentMode`
   * plus per-user pref / admin default).
   * - `off`: agent_executor disabled even on @-mention paths (feature flag off)
   * - `auto`: classifier may route to agent_executor on complex queries
   * - `on`: agent_executor used by default; toggle starts in the ON state
   */
  agentModeDefault?: 'off' | 'auto' | 'on';
  /** Whether to show fun/novelty tools (chess, dice, ISS tracker, etc.) in the tools catalog. Default: false. */
  showFunTools?: boolean;
  /** Whether to show the prompt suggestion cards on the splash screen. Default: false. */
  showSplashCards?: boolean;
  /** Set once the user closes the "Try the desktop app" pill in the sidebar; it never shows again. */
  desktopPromoDismissed?: boolean;
  /** Prompt-cache lifetime for web chats that haven't picked their own, on models that support both. Default: '5m'. */
  promptCacheTtl?: '5m' | '1h';
  /** Whole-UI text size percentage, one of TEXT_SIZES (textSize.ts). Default: 100. */
  textSize?: TextSize;
  /** Per-category push opt-outs for first-party native clients; a missing key means on (see isPushCategoryEnabled). */
  pushNotifications?: PushNotificationPreferences;
  /**
   * Set through `PUT /api/v1/briefs/schedule`, which also sets the top-level `nextBriefAt`. A general
   * preferences write can still revert or clear it without touching `nextBriefAt`; the reconciler and
   * the GET route treat a missing or disabled schedule as off.
   */
  briefSchedule?: BriefSchedule;
  /** Opt-in for a brief after each synced busy block; set through `PUT /api/v1/briefs/busy-blocks`. */
  busyBlockBrief?: { enabled: boolean };
  /**
   * Which block-end brief pushes to hold (see isBlockEndPushHeld). The run summary sent when the block brief
   * does not cover the runs still goes out. Set through `PUT /api/v1/assistant/interruptions`; a general
   * preferences write can still revert or clear it.
   */
  interruptionFeedback?: InterruptionFeedback;
}

/**
 * Which system produced a moderation hit.
 * - 'openai': OpenAI Moderation API pre-send check.
 * - 'bedrock': Bedrock Guardrails pre-send check.
 * - 'provider': provider-side block (settled refusal/content_filter stop reason or a
 *   classifier throw that no fallback model answered); no pre-call moderation service was involved and
 *   no category labels are available from the provider.
 */
export type ModerationHitSource = 'openai' | 'bedrock' | 'provider';

/**
 * Escalation state for a user's moderation record.
 * - `active`: no action; normal usage.
 * - `throttled`: auto-applied on repeat hits; a tighter rate limit is enforced until `throttledUntil`.
 * - `suspend_pending`: threshold for suspension reached - flagged for a human to confirm. NOT auto-blocking.
 * - `suspended`: human-confirmed suspension; the account is blocked at sign-in.
 */
export type UserModerationStatus = 'active' | 'throttled' | 'suspend_pending' | 'suspended';

/** A single moderation flag recorded against a user. */
export interface IModerationHit {
  /** When the prompt was flagged. */
  at: Date;
  /** Flagged category labels (e.g. `hate`, `violence`) reported by the moderation backend. */
  categories: string[];
  /** Which moderation backend produced the hit. */
  source: ModerationHitSource;
  /** The quest whose prompt was flagged, when available. */
  questId?: string;
  /**
   * Whether the hit counts toward escalation (see `isModerationStrike` in the services package).
   * Absent on hits recorded before the field existed; those count.
   */
  strike?: boolean;
}

/**
 * Per-user moderation tracking + auto-throttle/suspend state.
 * Catches repeat offenders before the LLM provider does. Populated lazily -
 * absent until a user's first moderation hit.
 */
export interface IUserModeration {
  /** Lifetime count of moderation hits (monotonic; not window-scoped). */
  hitCount: number;
  /** Timestamp of the most recent hit, or null if none. */
  lastHitAt: Date | null;
  /** Recent hits, newest-first, bounded to the most recent `MODERATION_HITS_RETAINED`. */
  hits: IModerationHit[];
  /** Current escalation state. */
  status: UserModerationStatus;
  /** When an admin last set `status`. Automatic escalations leave it alone, so it marks the last human review. */
  statusChangedAt: Date | null;
  /** While `throttled`, the instant the throttle expires. */
  throttledUntil: Date | null;
  /** When the user last submitted an appeal, or null if none. */
  appealedAt?: Date | null;
  /** The most recent appeal message the user submitted, surfaced to admins for review. */
  appealText?: string | null;
}

/**
 * Moderation categories severe enough that every hit is alerted on and queued for admin review,
 * whatever the user's escalation status. Matching is exact against `IModerationHit.categories`.
 */
export const MODERATION_SEVERE_CATEGORIES: readonly string[] = ['sexual/minors'];

/**
 * Self-harm categories: the prompt is still blocked, but a hit is never a strike. Instead the user is
 * queued for a welfare review until an admin next acts on them.
 */
export const MODERATION_WELFARE_CATEGORIES: readonly string[] = [
  'self-harm',
  'self-harm/intent',
  'self-harm/instructions',
];

/**
 * How far back a welfare hit can be and still queue a review or hold back a new welfare alert (ms). Keeps
 * old self-harm hits, kept for up to MODERATION_HITS_RETAINED entries, from flooding the review list.
 */
export const MODERATION_WELFARE_REVIEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Display names for each {@link ModerationHitSource}, shared by the review list and the escalation alert. */
export const MODERATION_SOURCE_LABELS: Record<ModerationHitSource, string> = {
  openai: 'OpenAI moderation',
  bedrock: 'Bedrock guardrail',
  provider: 'Provider refusal',
};

/** Statuses the admin moderation review list always shows: they await a human decision. */
export const MODERATION_REVIEW_STATUSES = [
  'throttled',
  'suspend_pending',
] as const satisfies readonly UserModerationStatus[];

/** One row of the admin text-moderation review list. */
export interface ModerationReviewUser {
  id: string;
  name: string | null;
  email: string | null;
  createdAt: Date | null;
  moderation: IUserModeration;
  /** Whether a retained hit carries a {@link MODERATION_SEVERE_CATEGORIES} label newer than the last status change. */
  hasUnreviewedSevereHit: boolean;
  /**
   * Whether a retained hit carries a {@link MODERATION_WELFARE_CATEGORIES} label newer than the last status change
   * and inside {@link MODERATION_WELFARE_REVIEW_WINDOW_MS}.
   */
  hasUnreviewedWelfareHit: boolean;
}

export const THROTTLE_TIERS = ['none', 'shadow'] as const;
export type ThrottleTier = (typeof THROTTLE_TIERS)[number];
export const THROTTLE_SOURCES = ['admin', 'signup_honeypot', 'signup_timing'] as const;
export type ThrottleSource = (typeof THROTTLE_SOURCES)[number];
export const USER_RISK_SIGNAL_TYPES = [
  'signup_honeypot',
  'signup_too_fast',
  'signup_token_missing',
  'signup_token_invalid',
  'signup_token_expired',
  'signup_token_reused',
] as const;
export type UserRiskSignalType = (typeof USER_RISK_SIGNAL_TYPES)[number];

/** Per-user restricted tier. Absent is equivalent to tier 'none'. Written only by userService.setThrottleTier. */
export interface IUserThrottle {
  tier: ThrottleTier;
  reason: string;
  source: ThrottleSource;
  changedAt: Date;
  /** Admin user id; absent when set by the system. */
  changedBy?: string;
}

export interface IUserRiskSignal {
  type: UserRiskSignalType;
  at: Date;
}

/**
 * `self`: the person's own request. `support`: an admin scheduling it on the person's request. Both wait out
 * the grace period. `admin`: a data subject erasure an admin started, due at once.
 */
export const ACCOUNT_DELETION_SOURCES = ['self', 'support', 'admin'] as const;
export type AccountDeletionSource = (typeof ACCOUNT_DELETION_SOURCES)[number];

/** Days between a deletion request and the purge; the user can cancel until then. */
export const ACCOUNT_DELETION_GRACE_DAYS = 14;

/**
 * Days after a deletion request at which one still not completed raises the deadline alarm, leaving
 * five days of margin inside the one-month erasure window.
 */
export const ACCOUNT_DELETION_DEADLINE_ALERT_DAYS = 25;

export interface AccountDeletionRetainedRecord {
  category: string;
  reason: string;
  retention: string;
}

// The full list is owned by the personal-data inventory and must stay in sync with the privacy policy.
/** What survives a completed deletion, as listed in the deletion-complete email. */
export const ACCOUNT_DELETION_RETAINED_RECORDS: readonly AccountDeletionRetainedRecord[] = [
  { category: 'Account security audit log', reason: 'Account security', retention: '12 months' },
  { category: 'API key security audit log', reason: 'Account security', retention: 'Up to 90 days' },
  {
    category: "Hidden annotations on other owners' published pages",
    reason: 'Existing annotation audit retention; annotations are hidden immediately',
    retention: '90 days after deletion',
  },
  { category: 'Pseudonymized performance telemetry', reason: 'Service reliability', retention: 'Up to 90 days' },
  {
    category: 'Organization-owned content and independently owned copies',
    reason: "Deleting your account does not delete another owner's data",
    retention: "Their owners' existing retention periods",
  },
  {
    category: 'Files held by moderation, including their contents and related records',
    reason: 'Existing moderation restrictions preserve these files and their evidence',
    retention: 'While the moderation restriction remains in place',
  },
  {
    category: 'Minimal deletion markers',
    reason: 'Preventing removed data from reappearing; the markers contain no deleted memory content',
    retention: 'Indefinitely',
  },
];

/** Error `code` (status 403) for every request a deletion-pending account may not make. */
export const ACCOUNT_DELETION_PENDING_CODE = 'ACCOUNT_DELETION_PENDING';

/** Error `code` (status 409) when a deletion request is refused because the user owns an organization. */
export const ACCOUNT_DELETION_ORG_OWNER_CODE = 'ACCOUNT_DELETION_ORG_OWNER';

/**
 * A pending account deletion. While set the account is locked down to the cancel screen, and the
 * purge job deletes it once `scheduledFor` passes. Cleared on cancel. Distinct from `deletedAt`,
 * which existing queries read as "already deleted".
 */
export interface IUserDeletion {
  requestedAt: Date;
  scheduledFor: Date;
  source: AccountDeletionSource;
  /** The admin who requested an `admin` erasure. */
  requestedBy?: string;
  /**
   * What the data holder registry counted before the first purge attempt of an `admin` erasure, kept
   * so the deletion record describes the whole erasure even when a retry finds less left. Counts only.
   */
  erasureScope?: AdminErasureCollection[];
  /** Set once irreversible cleanup starts; cancellation is no longer allowed. */
  purgeStartedAt?: Date;
  purgeLeaseId?: string;
  purgeLeaseExpiresAt?: Date;
}

export interface IClientUsageEntry {
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** Last reported client version (desktop and CLI only). */
  version?: string;
}

export interface IUser extends ICreditHolder {
  id: string;
  /** Stored data only: written by the retired in-chat QuestMaster free start, read by nothing. */
  freeQuestStartId?: string;
  username: string;
  name: string;
  email: string | null;
  /** Addresses the account has changed away from, normalised; erased with the account. */
  previousEmails?: string[];
  password: string | null;
  /**
   * Whether `password` is a real, user-known credential usable for authentication
   * (password-based login via emergency-login). NOT inferable from `password`
   * truthiness - admin/migration "shell" accounts store an auto-generated, unusable
   * password that is bcrypt-hashed and therefore indistinguishable from a real one.
   * Passwordless-first: each creation site sets this explicitly. Gates the SSO
   * auto-link local-email-verified requirement - see verifyCallback.ts / okta/callback.ts.
   * @default false
   */
  hasUsablePassword?: boolean;
  groups: Array<string> | null;
  isAdmin: boolean;
  adminPermissions?: AdminPermissionId[];
  /** Admin roles held (b4m-core/common adminRoles.ts). Assigned through the admin permissions endpoint. */
  adminRoleIds?: string[];
  /**
   * The permissions those roles carry, resolved per request by the auth step. A virtual, never
   * stored: absent when roles were not resolved for this read.
   */
  roleAdminPermissions?: AdminPermissionId[];
  storageLimit: number /** Effective storage limit in decimal MB */;
  /** Manual or custom signup allocation; null means use plan/default. */
  storageLimitOverride?: number | null;
  /** Plan allocation in decimal MB, separate from the manual override. */
  planStorageLimit?: number | null;
  currentStorageSize: number /** Current storage size in Bytes */;
  tags: Array<string> | null;
  /**
   * Invite-resolved credit amount awaiting proof of email ownership. Set at
   * registration alongside PENDING_FREE_CREDITS_TAG; released (and nulled) by
   * userService.releasePendingFreeCredits on OTC registration, email-link verify, first
   * OTC login, OAuth signup/link, or the backfillPendingFreeCredits script. Null when
   * nothing is pending - an enrolled signup leaves it null and is paid by its `signupGrant`;
   * an older account with neither is paid the signup schedule's initial credits.
   */
  pendingCreditGrant?: number | null;
  /** GrantPackage this account redeemed at signup; its grant claims the inbox like the default grant. */
  grantPackageId?: string | null;
  /**
   * One-time post-sign-in landing path stamped at signup (invite, then grant package). Returned in the
   * response that issues the first full session, and cleared in the same write.
   */
  firstLandingPath?: string | null;
  /**
   * Canonical inbox (canonicalizeEmail) this account claimed its free-credit grant under. Unset
   * until a grant is claimed; unique across users, so aliases of one inbox share a single grant.
   */
  freeCreditClaimEmail?: string | null;
  /**
   * SHA-256 of the inbox the email delivers to (linkMailboxOf), kept in step with `email` by the
   * user model. Links accounts on aliases of one mailbox by index; never returned to any client.
   */
  mailboxKey?: string | null;
  /**
   * The opaque id LLM providers receive for this account (toProviderEndUserId of `_id`). Stored only so
   * an admin can resolve a provider safety notice to the account; `select: false` on the model.
   */
  providerEndUserId?: string;
  /** Absent on accounts created before staged grants were enabled. */
  signupGrant?: SignupGrant;
  signupGrantAssessment?: SignupGrantAssessment;
  /** Why free credits are being withheld; cleared when they are paid. */
  signupGrantHeldReason?: 'budget_exhausted' | 'risk_review' | null;
  /** When the signup tranche was last held for an exhausted daily budget. */
  signupGrantHeldAt?: Date | null;
  /** Graduated automated holds (apps/workers/src/security/autoContainment), one per deciding decision. */
  interventionHolds?: InterventionHold[];
  level: UserLevelType;
  isBanned: boolean;
  /** Why the account is suspended, as told to the user; null when not suspended or suspended without one. */
  suspensionReasonCategory?: SuspensionReasonCategory | null;
  isModerated: boolean;
  /** Admin override that trusts the account for personal API keys (userApiKeyService/trust.ts). Absent on legacy docs. */
  apiKeyTrustApproved?: boolean;
  /** Admin override that exempts a young account from the new-account spend cap (creditService/newAccountSpendCap.ts). */
  newAccountSpendCapLifted?: boolean;
  /**
   * Per-user moderation tracking + auto-throttle/suspend state.
   * Absent until the user's first moderation hit. Independent of `isModerated`, the admin's
   * AI-only block.
   */
  moderation?: IUserModeration;
  /** Restricted-tier state; admin-only (see ADMIN_ONLY_USER_FIELDS). Distinct from `moderation.status`. */
  throttle?: IUserThrottle;
  /** Append-only signals recorded at signup; admin-only. */
  riskSignals?: IUserRiskSignal[];
  /**
   * Set to true when a Stripe dispute (chargeback) is opened against this user.
   * Blocks chat completions and API key access until resolved by an admin.
   */
  disputePending?: boolean;
  /** Set while a requested deletion is in its grace period (see IUserDeletion). */
  deletion?: IUserDeletion | null;
  /** When the next scheduled brief is due; unset while the brief schedule is off. See `preferences.briefSchedule`. */
  nextBriefAt?: Date;
  /** When the last scheduled or event-triggered brief started; the debounce both paths claim. */
  lastBriefStartedAt?: Date;
  /** Busy intervals synced from the device calendar, merged and sorted; see `preferences.busyBlockBrief`. */
  busyBlocks?: { start: Date; end: Date }[];
  busyBlocksSyncedAt?: Date;
  /** End of the earliest stored block not yet briefed; unset when none is pending or the opt-in is off. */
  nextBlockBriefAt?: Date;
  /** End of the last block a brief was claimed for, so a re-sync cannot re-arm it. */
  lastBlockBriefEnd?: Date;
  /** Private erasure retry state, including restored accounts with no deletion schedule. */
  accountFilePurge?: {
    startedAt?: Date;
    leaseId?: string;
    leaseExpiresAt?: Date;
    initialized?: boolean;
    throughAuditId?: string;
    afterAuditId?: string;
    complete?: boolean;
  };
  /** Server-side lease preventing a data export from racing permanent account cleanup. */
  /** `jobId` names the export job holding it; leases taken before it was recorded have none. */
  accountDataExportLease?: { id: string; jobId?: string; expiresAt: Date };
  activityInsightsReportAdmissions?: string[];
  /** No longer written (see ActivityCounterFence). Kept private: existing rows still carry a value. */
  activityCounterWriteFence?: number;
  /**
   * Marks a non-human system account (e.g., the Overwatch ingest user).
   * All auth surfaces must call requireNonSystemUser() - system accounts cannot log in.
   * Queries for human users must use { isSystem: { $ne: true } } - default: false does NOT backfill existing docs.
   */
  isSystem?: boolean;
  /**
   * Set only on an organization's service account (an `isSystem` user that owns the org's API keys,
   * see constants/orgServiceAccount.ts). Binds the account to that one org; it never sits on the
   * org's `users[]` roster, so it takes no seat and is not listed as a member.
   */
  serviceAccountOrganizationId?: string;
  /** Set on a service account when its organization is deleted; getOrCreateOrgServiceAccount refuses a retired account. */
  serviceAccountRetiredAt?: Date;
  subscribedUntil: string | null;
  photoUrl: string | null;

  /**
   * Multi-Factor Authentication configuration
   */
  mfa: IMFAConfig | null;
  /**
   * Last accepted TOTP time step; a code at or below it is a replay. Kept outside `mfa` because
   * MFA success writes replace that subdocument whole and would roll a concurrent claim back.
   */
  totpLastStep?: number | null;

  /**
   * The IDs of the system files that the user has created and enabled on their profile
   * In general, these are CRUD editable by the user with priority 501-999
   */
  systemFiles: ISystemFileEntry[] | null;

  /**
   * @todo This needs to be refactored to be an array of Oauth credentials.
   * Right now, it only supports one set of credentials, which is not ideal.
   */
  oauthCredentials: IOAuthCredentials | null;
  authProviders: Array<IAuthProviders> | null;

  lastNotebookId: ISessionDocument['id'] | null;
  /** @deprecated Will be removed in future versions. Please use UserActivityCounter instead */
  counters?: ICounters | null;
  team: string | null;
  role: string | null;
  phone: string | null;
  preferredLanguage: string | null;
  preferredContact: string | null;
  tshirtSize: string | null;
  geoLocation: string | null;
  stripeCustomerId: string | null;
  securityQuestions: Array<ISecurityQuestion> | null;
  userNotes: Array<IUserNote> | null;
  loginRecords: Array<ILoginRecord> | null;

  // reset password
  resetPasswordToken: string | null;
  resetPasswordSentAt: Date | null;
  resetPasswordExpires: Date | null;
  /**
   * Monotonic kill-switch counter embedded in issued JWTs. Bumped on
   * security-relevant mutations (password reset, MFA change, OAuth unlink) so
   * that every previously-issued token whose embedded version is now stale is
   * rejected server-side on all verify paths (REST, websocket, refresh).
   */
  tokenVersion: number;
  /** Bumped only to fence OAuth client role grants against account deletion (oauthClientAdmin.ts). */
  roleAssignmentVersion?: number;

  /**
   * When true, the user must change their password before accessing the application.
   * Set when an admin creates a user with a temporary password.
   * Cleared after the user successfully sets their own password.
   * @default false
   */
  forcePasswordChangeRequired?: boolean;

  // AUP/ToS acceptance + 18+ age attestation recorded at account creation (P0-B abuse
  // gate). Top-level (not in preferences) so the legal record is server-authoritative and
  // never overwritten by a client preferences sync. Optional so legacy docs still load; the
  // grandfather migration backfills a sentinel version for pre-existing accounts.
  aupAcceptedVersion?: string | null;
  aupAcceptedAt?: Date | null;
  /** True when the user attested to being 18 or older. No DOB is collected or stored. */
  ageAttestedAdult?: boolean | null;
  /** Terms version (`CURRENT_POLICY_VERSION`) accepted on Stripe Checkout's consent checkbox, and when. */
  checkoutTermsAcceptedVersion?: string | null;
  checkoutTermsAcceptedAt?: Date | null;

  // email verification
  emailVerified: boolean;
  emailVerificationToken: string | null;
  emailVerificationSentAt: Date | null;
  emailVerificationExpires: Date | null;
  /**
   * Timestamp when email was verified
   * Can distinguish between grandfathered users (cutoff date) vs actually verified users (later date)
   */
  emailVerifiedAt: Date | null;
  /**
   * Flag to prevent token reuse after successful verification
   * Set to true when token is used, prevents race condition exploits
   */
  emailVerificationUsed: boolean | null;

  // pending email change
  pendingEmail: string | null;
  pendingEmailToken: string | null;
  pendingEmailSentAt: Date | null;
  pendingEmailExpires: Date | null;
  /**
   * Flag to prevent token reuse after successful email change
   * Set to true when token is used, prevents race condition exploits
   */
  pendingEmailUsed: boolean | null;

  // Slack integration settings
  slackSettings?: {
    slackUserId?: string;
    slackTeamId?: string;
    // User access token for user-scoped APIs (e.g., reminders). Protected by select: false in DB schema.
    slackUserToken?: string;
    // OAuth scopes granted by the user (e.g., ['reminders:write'])
    slackUserScopes?: string[];
    // The linked workspace's subdomain and the member's name in it, as Slack reported them at link time.
    slackTeamDomain?: string | null;
    slackDisplayName?: string | null;
    slackLinkedAt?: Date | null;
    defaultNotebookId?: string;
    autoCreateNotebook?: boolean;
    notebookNamePrefix?: string;
    lastUsedAgent?: string;
    defaultProjectId?: string; // Optional project for auto-created notebooks
    // Per-agent notebook routing (optional)
    agentNotebookRouting?: {
      dev?: string;
      pm?: string;
      analyst?: string;
      researcher?: string;
      agent?: string;
    };
    keywordRouting?: IKeywordRoutingRule[];
    customAgentId?: string; // User's custom agent for @agent command
    githubNotifications?: {
      enabled: boolean;
      githubUsername?: string;
      prOpened?: boolean;
      prReviewRequested?: boolean;
      prApproved?: boolean;
      prChangesRequested?: boolean;
      prMerged?: boolean;
      ciFailed?: boolean;
      ciPassed?: boolean;
      mentions?: boolean;
      channels?: {
        default?: string;
        ciAlerts?: string;
      };
      lastNotificationAt?: Date;
      notificationCount?: number;
    };
  };

  numReferralsAvailable: number;
  regInvites: Array<IRegInviteDocument['id']>;
  /**
   * Who referred this account: the sender of a redeemed referral invite, or the owner of the share link
   * it signed up through (then referredViaLinkAt is set too). Unset for accounts nobody referred.
   */
  referredByUserId?: string | null;
  /** When a share link credited this account to referredByUserId; null for invite referrals and the unreferred. */
  referredViaLinkAt?: Date | null;
  /** This account's own share-link code (`/r/<code>`), minted the first time it asks for its link. */
  referralCode?: string | null;
  /** The invite this account signed up through; absent for uninvited and pre-existing accounts. */
  signupInvite?: SignupInvite;
  /**
   * The active OAuth client whose /oauth/authorize flow this account was created in. Written once at
   * creation (immutable in UserModel); null for every other signup and for pre-existing accounts.
   */
  signupClientId?: string | null;

  /**
   * The saved payer: the organization that pays for requests naming no account, or null for personal
   * credits. Set by the account selector, or by the first organization joined when the user never chose.
   * It says nothing about membership or which organization a feature works in: a user can belong to
   * several, so read `findMembershipOrgIds` for that. Written only through savePayerChoice,
   * fillPayerOnJoin, clearPayerForOrganization, resetPayer and clearOrganizationPointer.
   */
  organizationId: IOrganizationDocument['id'] | null;
  /**
   * True once the user picked an account in the selector, so a null `organizationId` they chose
   * (Personal) differs from one nobody has set. Absent on accounts that never picked.
   */
  hasChosenPayer?: boolean;
  /** This is used to store the Google Drive OAuth tokens */
  googleDrive: null | {
    accessToken: string;
    refreshToken?: string;
    expiresAt: Date;
  };

  /** This is used to store the Atlassian OAuth tokens */
  atlassianConnect: null | {
    accessToken: string;
    refreshToken: string;
    expiresAt: Date;
    siteName: string;
    resources: Array<{
      id: string;
      name: string;
      url: string;
      scopes: string[];
      resourceType?: string;
      productType?: string;
    }>;
    connectedAt: Date;
    /**
     * Connection status:
     * - 'connected': Integration is working normally
     * - 'needs_reconnect': Refresh token expired/revoked, user needs to re-authenticate
     * - 'pending_site_selection': User has multiple Atlassian sites, waiting for selection
     */
    status?: 'connected' | 'needs_reconnect' | 'pending_site_selection';
    /** Error message when status is 'needs_reconnect' */
    disconnectReason?: string;
    /**
     * The ID of the selected Atlassian resource/site
     * Set when user completes site selection in multi-site flow
     */
    selectedResourceId?: string;
    /**
     * Expiration timestamp for pending site selection.
     * If the user doesn't complete site selection before this time,
     * the pending state can be cleared and OAuth can be re-initiated.
     * Only set when status is 'pending_site_selection'.
     */
    pendingSelectionExpiresAt?: Date;
  };

  /**
   * Notion OAuth integration
   * Note: Notion access tokens are long-lived and don't expire unless revoked.
   * There is no refresh token in the Notion OAuth flow.
   */
  notionConnect: null | {
    /** Encrypted access token from Notion OAuth */
    accessToken: string;
    /** Workspace ID from Notion */
    workspaceId: string;
    /** Workspace name for display */
    workspaceName: string;
    /** Workspace icon URL (if available) */
    workspaceIcon?: string;
    /** Bot ID associated with the integration */
    botId: string;
    /** User who authorized the integration */
    owner?: {
      type: 'user' | 'workspace';
      user?: {
        id: string;
        name?: string;
        avatarUrl?: string;
        email?: string;
      };
    };
    /** When the integration was connected */
    connectedAt: Date;
    /**
     * Connection status:
     * - 'connected': Integration is working normally
     * - 'needs_reconnect': Token was revoked or access was removed
     */
    status?: 'connected' | 'needs_reconnect';
    /** Error message when status is 'needs_reconnect' */
    disconnectReason?: string;
    /** Whether write operations (create page, append blocks) are enabled */
    writeEnabled?: boolean;
    /**
     * Root page ID that all write operations are scoped to.
     * When set, created pages default to this parent and append operations
     * are restricted to this page and its descendants.
     */
    rootPageId?: string;
    /** 'all' = full workspace access (legacy default), 'selected' = curated page list */
    accessMode?: 'all' | 'selected';
    /** Pages explicitly granted access - children inherit unless excluded */
    allowedPages?: Array<{
      id: string;
      title: string;
      type: 'page' | 'database';
      access: 'read' | 'readwrite';
    }>;
    /** Child page IDs explicitly excluded from inherited parent access */
    excludedPageIds?: string[];
  };

  /** Single-use nonce for Notion OAuth; set at connect, consumed at callback. */
  pendingNotionOAuthNonce?: string | null;

  /**
   * This field is used to track the last time the user was active.
   * This is set using websockets upon connection and disconnection.
   */
  lastActiveAt?: Date;
  /** Tracks if the user is online or not */
  isOnline?: boolean;

  /**
   * Which first-party clients this user has used, keyed by surface. Stamped at most daily per
   * surface by apps/client/server/middlewares/clientUsage.ts; absent means not seen since that
   * shipped, not "never used". Attribution only: the client header behind it is caller-controlled.
   */
  clientUsage?: Partial<Record<ClientSurface, IClientUsageEntry>>;

  /**
   * Array of memento references belonging to the user
   * @default []
   */
  mementos: Array<IMementoDocument['id']>;

  /**
   * User preference to display credit usage in AI replies
   * @default false
   */
  showCreditsUsed: boolean;

  /**
   * Email Integration (Email-to-Platform Ingestion)
   * Unique platform email address for ingesting emails
   * @example "consumer.smith@app.example.com"
   */
  platformEmailAddress?: string | null;

  /**
   * List of authorized email addresses that can send to the platform email address
   * Only emails from these addresses will be accepted
   * @example ["consumer.smith@gmail.com", "csmith@company.com"]
   * @default []
   */
  authorizedEmailAddresses?: string[];

  /** Platform addresses this user held before; they are never reassigned to another user. */
  releasedPlatformEmailAddresses?: { address: string; releasedAt: Date }[];

  /**
   * User's preferred voice for voice sessions
   * Falls back to admin setting if not set
   * @default null
   */
  preferredVoice: string | null;

  /**
   * Per-user TTS voice override (ElevenLabs voice ID). Applied on top of the
   * org default voice agent at session start as `overrides.tts.voiceId`. When
   * unset, the agent's own configured voice is used.
   */
  voiceOverrideId?: string | null;

  /** ElevenLabs voice id for realtime calls; null is the agent's own voice. */
  preferredRealtimeVoice?: string | null;

  /** What the user calls the assistant on a live call; null is no name. */
  assistantName?: string | null;

  /**
   * Per-user system prompt override. Applied on top of the active voice agent
   * at session start as `overrides.agent.prompt.prompt`. When unset, the
   * agent's own system prompt is used.
   */
  voiceSystemPromptOverride?: string | null;

  /**
   * User's preferred reasoning effort level for OpenAI reasoning models (O1, O3, GPT-5 series)
   * 'auto' means the system automatically classifies based on query complexity
   * Falls back to 'auto' if not set
   * @default 'auto'
   */
  preferredReasoningEffort: UserReasoningEffort | null;

  /**
   * Blog Publishing Integration
   * Stores API credentials for publishing content to external blogs
   */
  blogIntegration?: {
    apiKey: string;
    baseUrl: string; // e.g., "https://blog.example.com"
    defaultAuthor?: string;
    defaultTags?: string[];
    connectedAt?: Date;
  } | null;

  /**
   * Tracks the last manual token rotation initiation per integration.
   * Stamped when the user clicks "Re-authorize" and the OAuth URL is generated.
   * Note: this records when rotation was *initiated*, not when OAuth completed.
   */
  integrationRotation?:
    | {
        [K in RotatableIntegration]?: { lastRotationInitiatedAt: Date; lastRotationReason: string } | null;
      }
    | null;

  /**
   * User preferences synced to DB for cross-device persistence.
   * Null/undefined means no preferences have been set yet (use defaults).
   */
  preferences?: IUserPreferences | null;

  /**
   * Timestamp of the last subscription credit grant.
   * Used to enforce a 72-hour cooldown against cancel-and-resubscribe credit farming.
   */
  lastCreditGrantAt?: Date | null;

  /**
   * Campaign touches the browser carried at signup, written once and only with attribution consent
   * (apps/client server/analytics/funnel.ts). Absent when there was no consented touch.
   */
  acquisition?: IUserAcquisition | null;

  /** Network metadata of the signup request, written once at account creation. Admin-only PII. */
  signupMeta?: ISignupMeta | null;

  /**
   * Set at an OAuth signup whose post-login redirect named a notebook another account owns: that
   * owner. Abuse evidence only (an invite link is a normal reason); written once, admin-only.
   */
  signupLanding?: { notebookOwnerId: string; capturedAt: Date } | null;

  /** Abuse risk of a new account. Never shown to the user: the signals would say how to avoid them. */
  riskScore?: ISignupRiskScore | null;

  /** Set when the pending review was approved automatically; any admin review decision clears it. */
  riskReviewAutoApproval?: ISignupRiskAutoApproval | null;

  /**
   * Set when a decided review is reopened, by an admin or by a payment reversal after a settled-payment
   * approval; the automatic approval rules never act on it again.
   */
  riskReviewReopenedAt?: Date | null;

  /**
   * First refund, dispute or early fraud warning on the account's payments; disqualifies it from the
   * automatic approval rules even when it has no signup grant to forfeit.
   */
  paymentRiskEventAt?: Date | null;

  /** Last time the auto-approval sweep evaluated this pending review; the sweep visits the oldest first. */
  riskReviewAutoCheckedAt?: Date | null;

  /**
   * Behavioral evidence and its refresh state (b4m-core/common/src/schemas/riskEvidence.ts).
   * Shadow-only: never feeds riskScore.reviewState. Admin-only, like riskScore.
   */
  riskEvidence?: RiskEvidenceRecord | null;

  /**
   * A test persona or test-domain account, decided at signup. Funnel analytics skip or tag these so
   * synthetic traffic never reaches conversion metrics.
   */
  isSynthetic?: boolean;

  /**
   * An account of the team's own: set at signup for an email on a NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS
   * domain (or an admin-created admin), by an admin through the user's internal toggle, and for
   * existing accounts by a one-off backfill. Analytics only: the user's events are stamped
   * `internal: true` (server-utils analytics/lane.ts) so they can be kept out of customer counts.
   * Never an authorization source.
   */
  isInternal?: boolean;

  /**
   * Set by an admin through the user's partner toggle. Only `partner` is ever stored from the user
   * route; absent reads as `customer`. Internal stays `isInternal`, the only source of that for a user.
   * Spend explorer splits cost by it. Never an authorization source.
   */
  accountSegment?: UserAccountSegment;

  /**
   * Minted through POST /api/v1/personas, never through signup. Only these accounts can be deleted
   * through the persona routes, and the expiry sweep disables them at `personaExpiresAt`.
   */
  isPersona?: boolean;

  /**
   * `'force'` makes this one account owe MFA enrollment as if the admin enforced MFA, with the
   * stage-wide `enforceMFA` setting untouched, so e2e can drive the real enforcement path. Set only
   * by POST /api/test/create-user; no signup, profile or admin update path writes it. Every reader
   * goes through isMfaForcedForUser (common mfaEnforcement.ts).
   */
  mfaEnforcement?: 'force' | null;

  /** When the persona expiry sweep disables this persona account; set only on persona accounts. */
  personaExpiresAt?: Date | null;

  /** The name the persona was minted under; a re-mint of a live name returns this account. */
  personaName?: string | null;

  /** The user who minted this persona; only they (or an admin) may re-mint or delete it. */
  personaOwnerId?: string | null;

  /** SHA-256 of the persona's single-use login code. Secret: never serialized. */
  personaLoginCodeHash?: string | null;

  /** When the persona's login code stops being redeemable. */
  personaLoginCodeExpiresAt?: Date | null;

  /** When the user first got a completed chat answer; set once, drives the first_value event. */
  firstValueAt?: Date | null;
}

export interface IUserAcquisitionTouch {
  source: string;
  medium?: string;
  campaign?: string;
  content?: string;
}

/**
 * The verified hop a signup followed (apps/client server/analytics/hops.ts): the product whose own
 * server sent the visitor here, as that server proved with its ingest key, not as the browser
 * claimed. Written only when the hop was redeemed in the same visit as the signup, with consent.
 */
export interface IUserVerifiedTouch {
  /** The Overwatch product whose ingest key minted the hop. */
  srcProductId: string;
  hopId: string;
  redeemedAt: Date;
}

export interface IUserAcquisition {
  firstTouch?: IUserAcquisitionTouch;
  lastTouch?: IUserAcquisitionTouch;
  /** Absent for a signup that followed no verified hop. */
  verifiedTouch?: IUserVerifiedTouch;
  /**
   * The product of the OAuth client the account was created to sign in to (apps/client
   * server/analytics/oauthSignupCredit.ts): `source` is the client's Overwatch product, `medium`
   * is `oauth` and `content` the client_id. Written once, with consent, by the server that issued
   * the authorization code, so the browser never names it.
   */
  oauthTouch?: IUserAcquisitionTouch;
  /** How the account was created (`otc`, `google`, `github`, ...). */
  signupMethod: string;
  capturedAt: Date;
}

export interface IOAuthCredentials {
  strategy: string;
  accessToken: string;
  refreshToken: string;
}

export interface IAuthProviders {
  /** Provider subject/user id. Nullable: legacy rows pre-date schema validation and may carry null. */
  id: string | null;
  strategy: AuthStrategy;
  accessToken?: string;
  refreshToken?: string;
  // SAML-specific metadata
  samlNameId?: string;
  samlSessionIndex?: string;
  samlIdentityProviderId?: string;
  // Okta-specific metadata
  oktaIdentityProviderId?: string;
  /** Indicates if tokens are encrypted with SECRET_ENCRYPTION_KEY */
  encrypted?: boolean;
}

export interface IUserDocument extends IUser, IMongoDocument {}

/** The fields findPendingRiskReviews projects. */
export type PendingRiskReviewUser = Pick<
  IUserDocument,
  'id' | 'email' | 'username' | 'createdAt' | 'riskScore' | 'signupGrant' | 'signupGrantAssessment'
>;

/** The fields findRiskAutoApprovals projects. */
export type RiskAutoApprovalUser = Pick<
  IUserDocument,
  'id' | 'email' | 'username' | 'riskScore' | 'riskReviewAutoApproval'
>;

export const SIGNUP_INVITE_SOURCES = ['referral', 'organization'] as const;
export type SignupInviteSource = (typeof SIGNUP_INVITE_SOURCES)[number];

export interface SignupInvite {
  source: SignupInviteSource;
  /** RegistrationInvite id for a referral, organization Invite id for an organization invite. */
  inviteId: string;
  organizationId?: string;
  at: Date;
}

/** A user a lake digest may be sent to. */
export interface LakeDigestRecipient {
  id: string;
  email: string;
  isAdmin: boolean;
  tags: string[];
  lastCreditsPurchasedAt: Date | null;
  serviceAccountOrganizationId: string | null;
}

export interface IUserRepository
  extends
    IBaseRepository<IUserDocument>,
    ICreditHolderMethods,
    ICreditHolderFlooredDebit,
    ICreditHolderCappedIncrement,
    IUserOwnedAgentCredits {
  findByUsernameOrEmail: (username: string, email?: string | null) => Promise<IUserDocument | null>;
  findByEmail: (email: string) => Promise<IUserDocument | null>;
  /**
   * Whether any user other than `excludeUserId` holds `email`, compared trimmed and
   * case-insensitively. Engine-portable (MongoDB and DocumentDB), unlike the collation lookups.
   */
  existsOtherUserWithEmail: (email: string, excludeUserId?: string) => Promise<boolean>;
  /** Username counterpart of {@link IUserRepository.existsOtherUserWithEmail}. */
  existsOtherUserWithUsername: (username: string, excludeUserId?: string) => Promise<boolean>;
  /**
   * Whether a live, unbanned, non-system user whose email is on `domain` or a subdomain of it
   * verified that email no later than `verifiedBefore`. An unindexed suffix scan: call it rarely and cache the answer.
   */
  existsVerifiedUserOnEmailDomain: (domain: string, verifiedBefore: Date) => Promise<boolean>;
  /**
   * Remove the given group ids from EVERY user's `groups[]` (org-wide blast radius; used when a
   * group type is revoked and its instances are soft-deleted). Named for the scope so a caller
   * cannot mistake it for a single-user operation.
   */
  removeGroupsFromAllUsers: (groupIds: string[]) => Promise<void>;
  /** Save the account the user picked as their payer (null = personal credits). The caller checks membership. */
  savePayerChoice: (userId: string, organizationId: string | null) => Promise<void>;
  /**
   * Let a joined organization pay for a user who has no saved payer and never chose one; otherwise a
   * no-op. A payer they are no longer a member of counts as none. Conditional in the write itself, so a
   * concurrent choice always wins. Returns whether it filled.
   */
  fillPayerOnJoin: (userId: string, organizationId: string) => Promise<boolean>;
  /** Return a departing member to personal credits when this organization was their payer, and forget the choice. */
  clearPayerForOrganization: (userId: string, organizationId: string) => Promise<void>;
  /** Return the user to personal credits as if they had never chosen, whichever organization was paying. */
  resetPayer: (userId: string) => Promise<void>;
  /** clearPayerForOrganization for EVERY user the org pays for (used when the org is deleted). */
  clearOrganizationPointer: (organizationId: string) => Promise<void>;
  /** Stamp `serviceAccountRetiredAt` on the org's service account (used when the org is deleted). */
  retireOrgServiceAccount: (userId: string, organizationId: string) => Promise<void>;
  /** Add a single group id to one user's `groups[]` (idempotent; used when assigning a member). */
  addGroupToUser: (userId: string, groupId: string) => Promise<void>;
  /** Merge tags into one user's `tags[]` (idempotent, no duplicates; used by partner signup rules). */
  addTagsToUser: (userId: string, tags: string[]) => Promise<void>;
  /** Remove the given file ids from the named users' `systemFiles[]` (idempotent $pull, enabled or not). */
  pullSystemFilesForUsers: (userIds: string[], fileIds: string[]) => Promise<void>;
  /** Remove a single group id from one user's `groups[]` (used when unassigning a member). */
  removeGroupFromUser: (userId: string, groupId: string) => Promise<void>;
  /**
   * Charge `count` referrals (floored at zero) and add the invites they created to `regInvites`.
   * @deprecated Reservations are not atomic and can overspend under concurrency. Use
   * `reserveReferrals` before side effects and `settleReferrals` afterward.
   */
  recordReferrals: (userId: string, count: number, newInviteIds: string[]) => Promise<void>;
  /** Atomically charge `count` referrals; resolves false when the allowance is below `count`. */
  reserveReferrals: (userId: string, count: number) => Promise<boolean>;
  /** Refund `refundCount` failed referrals and add `newInviteIds` to `regInvites`; not idempotent, do not retry. */
  settleReferrals: (userId: string, refundCount: number, newInviteIds: string[]) => Promise<void>;
  /**
   * Remove several group ids from ONE user's `groups[]` (idempotent $pull). Used when a member
   * leaves or is removed from an org, to strip that org's group ids from just that member.
   */
  removeGroupsFromUser: (userId: string, groupIds: string[]) => Promise<void>;
  /**
   * Member ids per group id in a single aggregation (keyed by group id, absent = no members).
   * Used by the group-list route - one pass instead of an N+1 of per-group reads. The management
   * UI needs the ids (to render + unassign members), and memberCount is derived from them.
   */
  findUserIdsByGroupIds: (groupIds: string[]) => Promise<Record<string, string[]>>;
  findByEmailVerificationToken: (token: string) => Promise<IUserDocument | null>;
  findByPendingEmailToken: (token: string) => Promise<IUserDocument | null>;
  findByIdWithPassword: (id: string) => Promise<IUserDocument | null>;
  findByIdWithNotionToken: (id: string) => Promise<IUserDocument | null>;
  findByIdWithMfaSecrets: (id: string) => Promise<IUserDocument | null>;
  atomicRecordMfaFailedAttempt: (userId: string) => Promise<IUserDocument | null>;
  atomicReserveMfaAttempt: (userId: string) => Promise<{ reserved: boolean; user: IUserDocument | null }>;
  atomicClaimTotpStep: (userId: string, step: number) => Promise<boolean>;
  atomicConsumeBackupCode: (userId: string, codeHash: string) => Promise<boolean>;
  /**
   * Claim the one free-credit grant allowed per inbox. True when this account holds the claim
   * (now or from an earlier attempt), false when another account already does.
   */
  claimFreeCreditGrant: (userId: string) => Promise<boolean>;
  /**
   * Reapplies a reversed grant release's saved fields only while signupGrant.creditsReleased still equals
   * `creditsReleased` (or signupGrant is absent when null). False when nothing matched.
   */
  restoreReleasedGrantState: (
    userId: string,
    input: { creditsReleased: number | null; set: Partial<IUserDocument>; unset: (keyof IUserDocument)[] }
  ) => Promise<boolean>;
  /** Sets signupGrant.inviteBonusPaid only where it is unset; false when another write set it first. */
  markInviteBonusPaid: (userId: string, credits: number) => Promise<boolean>;
  /**
   * Enable MFA only while the stored secret is still `totpSecret` and MFA is still disabled.
   * Returns null when a concurrent setup replaced the secret, so a code verified against a
   * superseded secret never enables a secret the user's authenticator does not hold.
   */
  atomicEnableMfa: (userId: string, totpSecret: string, hashedBackupCodes?: string[]) => Promise<IUserDocument | null>;
  /**
   * Make a passkey the user's first factor: set `mfa.passkeyEnabled` and store `hashedBackupCodes`,
   * discarding any unconfirmed app setup. Only while the user has no factor yet; returns null when
   * a concurrent enrollment got there first, so backup codes are never issued twice.
   */
  atomicEnablePasskeyMfa: (userId: string, hashedBackupCodes: string[]) => Promise<IUserDocument | null>;
  findAllByEmailsOrUsernames: (emails: string[], usernames: string[]) => Promise<IUserDocument[]>;
  findByStripeCustomerId: (stripeCustomerId: string) => Promise<IUserDocument | null>;
  // `id` is included so callers can map results back to the requested ids (Mongoose adds the
  // id virtual regardless of the projection); other consumers already rely on it at runtime.
  findByIds: (
    ids: string[]
  ) => Promise<Pick<IUserDocument, 'id' | 'name' | 'email' | 'username' | 'lastActiveAt' | 'isOnline' | 'photoUrl'>[]>;
  /**
   * Who each id is for an admin action on it: the admin flags an actor-outranks-target guard reads, plus the
   * email or username an audit entry shows. Ids that are not ObjectId-shaped are dropped. Never return this
   * to a client: it carries admin permissions.
   */
  findAdminTargetsByIds?: (ids: string[]) => Promise<
    Array<{
      id: string;
      email?: string;
      username?: string;
      isAdmin?: boolean;
      adminPermissions?: string[];
      adminRoleIds?: string[];
    }>
  >;
  /** Active (non-soft-deleted), emailed users among `ids` - for a notification addressee resolver. */
  findActiveEmailsByIds: (ids: string[]) => Promise<Array<{ id: string; email: string }>>;
  /** Platform admins with a deliverable address, system users excluded. */
  findActiveAdminEmails?: (limit: number) => Promise<Array<{ id: string; email: string }>>;
  /**
   * Users among `ids` a digest email may go to: not soft-deleted, no pending account deletion, a
   * verified address. Carries the fields the entitlement and lake-access reads need, so the caller
   * does not load each user again.
   */
  findDigestRecipientsByIds: (ids: string[]) => Promise<LakeDigestRecipient[]>;
  searchCollections: (
    userId: string,
    options: {
      page: number;
      limit: number;
      search: string;
      type?: CollectionType;
    },
    deps: {
      findSessionIdsByUserId: (userId: string) => Promise<string[]>;
    }
  ) => Promise<PaginatedResponse<Collection>>;
  /**
   * Increment the current storage size of a user
   * @param userId - The ID of the user
   * @param count - The amount to increment by (can be negative for decrements)
   */
  incrementCurrentStorage: (userId: string, count: number) => Promise<void>;
  /**
   * Compare-and-set `currentStorageSize`: writes `next` only while the stored counter still equals
   * `expected` (a missing counter counts as 0). Returns false when a concurrent charge or refund moved
   * it, so a recalculated absolute value never overwrites an adjustment it did not see.
   */
  setCurrentStorageIfUnchanged: (userId: string, expected: number, next: number) => Promise<boolean>;
  /**
   * Sets `planStorageLimit` and re-derives the enforced `storageLimit` in one write, so a manual
   * `storageLimitOverride` keeps winning (same precedence as resolveUserStorageLimit). A row without the
   * override field first gets its legacy-derived override written. False when the user does not exist.
   */
  setPlanStorageLimit: (userId: string, planStorageLimitMb: number) => Promise<boolean>;
  /**
   * Clears `planStorageLimit` (to null) and re-derives `storageLimit` the same way, so it falls back to the
   * override, or to DEFAULT_STORAGE_LIMIT_MB without one. Deletes nothing. False when the user does not exist.
   */
  clearPlanStorageLimit: (userId: string) => Promise<boolean>;
  /** The user's `currentStorageSize` (missing counts as 0), or null when the user does not exist. */
  findCurrentStorageSize: (userId: string) => Promise<number | null>;
  /** One keyset page of user ids in `_id` order, starting after `afterId` (null = first page). */
  listUserIdsAfter: (afterId: string | null, limit: number) => Promise<string[]>;
  /**
   * Atomically bump the user's tokenVersion - the server-side session kill switch.
   * Every currently-issued access/refresh token for the user carries the old version and
   * is rejected on its next request (per-request check in auth.ts, and at WS connect).
   * Returns the new tokenVersion. Throws NotFoundError if the user no longer exists,
   * rather than silently reporting a successful revoke that never happened.
   */
  incrementTokenVersion: (userId: string) => Promise<number>;
  /**
   * Find a user by their Slack user ID
   * Used for OAuth user linking to prevent duplicate Slack ID associations
   */
  findBySlackUserId: (slackUserId: string) => Promise<IUserDocument | null>;
  findOrCreateByEmail: (email: string, defaults: Partial<IUserDocument>) => Promise<IUserDocument>;
  /**
   * Atomically append a moderation hit and bump counters. Does not change
   * `moderation.status` - escalation is decided by the policy layer. Returns the updated user.
   */
  recordModerationHit: (userId: string, hit: IModerationHit) => Promise<IUserDocument | null>;
  /**
   * The admin text-moderation review list: users in a {@link MODERATION_REVIEW_STATUSES} status, plus
   * users with a severe-category hit newer than their last status change, plus users with a welfare
   * (self-harm) hit newer than that and inside MODERATION_WELFARE_REVIEW_WINDOW_MS. Most recent hit first.
   */
  findModerationReviewQueue: (limit: number) => Promise<ModerationReviewUser[]>;
  /** How many users {@link findModerationReviewQueue} would list, counting stops at `limit`. */
  countModerationReviewQueue: (options?: { limit?: number }) => Promise<number>;
  /**
   * Transition a user's moderation escalation state. Leaves `isModerated` alone. Returns the
   * updated user. `automatic` marks a policy-driven transition: it does not stamp
   * `statusChangedAt`, which records the last admin decision.
   */
  setModerationStatus: (
    userId: string,
    status: UserModerationStatus,
    options?: { throttledUntil?: Date | null; automatic?: boolean }
  ) => Promise<IUserDocument | null>;
  /**
   * Store a recomputed risk score. Preserve pending holds and approved/banned rulings in the
   * same write, so rescoring cannot clear a hold or undo a concurrent admin decision.
   */
  setRiskScore: (userId: string, riskScore: ISignupRiskScore) => Promise<void>;
  /**
   * Ids of users created at or after `since` whose risk review is not settled (approved or banned),
   * in id order; pass the last id back as `afterId` for the next page.
   */
  findRiskScoringCandidateIds: (since: Date, options: { afterId?: string; limit: number }) => Promise<string[]>;
  /**
   * Non-system users created within [from, to] whose email host is exactly `host` (case-insensitive,
   * soft-deleted rows included), and how many of them are banned. Feeds the signup risk score.
   */
  countSignupsOnEmailHost: (host: string, from: Date, to: Date) => Promise<{ total: number; banned: number }>;
  /** Unbanned users whose risk review is pending, highest score first, at most `limit`. */
  findPendingRiskReviews: (limit: number) => Promise<PendingRiskReviewUser[]>;
  /** Count of the users findPendingRiskReviews would return; `options.limit` stops counting there. */
  countPendingRiskReviews: (options?: { limit?: number }) => Promise<number>;
  /**
   * Move a user's review from `from` to `to`, only if it is still `from`; false when it was not
   * (already decided or no score). Used for admin approve and its undo; clears riskReviewAutoApproval,
   * and a move back to pending stamps riskReviewReopenedAt.
   */
  setRiskReviewState: (userId: string, from: SignupRiskReviewState, to: SignupRiskReviewState) => Promise<boolean>;
  /** An admin chose to leave the review pending, so the signup grant hold is no longer its only reason. */
  clearRiskReviewCause: (userId: string) => Promise<void>;
  /**
   * Approve a pending review and record why; false when it was no longer pending, an admin reopened
   * it, or the account is banned, disputed, suspended, has a payment risk event, has forfeited its
   * payment unlock or holds a signup grant tranche for review.
   */
  autoApproveRiskReview: (userId: string, approval: ISignupRiskAutoApproval) => Promise<boolean>;
  /** Stamp paymentRiskEventAt, only when it is not already set, so the first event's time is kept. */
  recordPaymentRiskEvent: (userId: string, at: Date) => Promise<void>;
  /**
   * Ids of pending reviews the auto-approval rules can still act on and that were not evaluated since
   * `checkedBefore`, least recently evaluated first. `heldGrants` adds the accounts whose signup tranche the
   * grant policy holds, whatever their review state; without it they are left out, pending or not.
   */
  findPendingRiskReviewIds: (options: { checkedBefore: Date; limit: number; heldGrants: boolean }) => Promise<string[]>;
  /** Stamp riskReviewAutoCheckedAt, so the next sweep page and run move on to other accounts. */
  markRiskReviewAutoChecked: (userIds: string[], at: Date) => Promise<void>;
  /**
   * Move an automatic approval made under `policy` back to pending and stamp riskReviewReopenedAt;
   * false when the account is no longer approved under that policy.
   */
  reopenRiskAutoApproval: (userId: string, policy: SignupRiskAutoApprovalPolicy) => Promise<boolean>;
  /** Users still approved by an automatic approval decided at or after `since`, newest first. */
  findRiskAutoApprovals: (options: { since: Date; limit: number }) => Promise<RiskAutoApprovalUser[]>;
  /**
   * Mark an evidence refresh queued, only if none is pending or the pending one is older than
   * `staleBefore` (its message was lost). True when this call claimed it and should enqueue.
   */
  claimRiskEvidenceRefresh: (
    userId: string,
    options: { now: Date; staleBefore: Date; trigger: RiskEvidenceTrigger }
  ) => Promise<boolean>;
  /** Clear the pending marker as a refresh starts, so activity during the refresh queues another. */
  releaseRiskEvidenceRefresh: (userId: string, claimedAt: Date) => Promise<void>;
  /**
   * Store a summary unless a newer one (by computedAt) is already stored; false when it lost that
   * race. Clears lastFailure. Touches nothing outside riskEvidence.
   */
  setRiskEvidenceSummary: (userId: string, summary: RiskEvidenceSummary) => Promise<boolean>;
  /** Record why a refresh failed, for the admin view. */
  recordRiskEvidenceFailure: (userId: string, failure: { at: Date; error: string }) => Promise<void>;
  /** Signup metadata coverage of accounts created at or after `since`, for the evidence baseline. */
  riskEvidenceCoverage: (since: Date) => Promise<RiskEvidenceCoverage>;
  /**
   * Record a user's moderation appeal: stamps `moderation.appealedAt` and stores
   * the appeal text for admin review. Returns the updated user.
   */
  recordModerationAppeal: (userId: string, appealText: string) => Promise<IUserDocument | null>;
}

export type WithOrgRef<T extends IUserDocument> = T & {
  organizationId: IOrganizationDocument;
};

export interface IUserActivityCounter {
  userId: string;
  /**
   * Name of the action that the user performed
   * @todo It may be better to make this a predefined list of actions in enums
   **/
  action: string;
  count: number;
  tags: string[];
  updatedAt: Date;
}

export interface IUserActivityCounterDocument extends IUserActivityCounter, IMongoDocument {}
