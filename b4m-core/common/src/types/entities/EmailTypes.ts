import { IBaseRepository, IMongoDocument } from '.';
import { PaginatedResponse } from '../common';
import type { EmailComputedVariable } from '../../schemas/emailJobVariables';
import type { EmailRecipientFilter } from '../../schemas/emailRecipientFilter';
import type { NewsletterCoverageEntry, NewsletterIssue } from '../../schemas/newsletterIssue';

// ================== ENUMS ==================

/**
 * What the transport did with one message: `at` is when it accepted it. `messageId` is the
 * provider's id for the message, the key SES bounce and complaint events are matched back by.
 */
export type EmailDeliveryOutcome = { ok: true; at: Date; messageId?: string } | { ok: false; error: string };

/** Why an address stopped receiving campaign mail without the reader asking (SES feedback). */
export type EmailSuppressionReason = 'bounce' | 'complaint';

/** A bounce or complaint SES reported for one sent message. */
export interface EmailSendFeedback {
  kind: 'bounce' | 'complaint';
  /** SES bounceType (Permanent, Transient, Undetermined) or complaintFeedbackType. */
  type?: string;
  /** SES bounceSubType, e.g. General, NoEmail, MailboxFull. */
  subType?: string;
  /** SES feedbackId; one per bounce or complaint report. */
  feedbackId: string;
  at: Date;
}

export enum EmailJobStatus {
  DRAFT = 'draft',
  SCHEDULED = 'scheduled',
  QUEUED = 'queued',
  PROCESSING = 'processing',
  COMPLETED = 'completed',
  FAILED = 'failed',
  CANCELLED = 'cancelled',
}

export enum EmailSendStatus {
  PENDING = 'pending',
  PROCESSING = 'processing',
  /** Accepted by the event bus; the email-send worker writes SENT or FAILED once it has tried the transport. */
  QUEUED = 'queued',
  SENT = 'sent',
  DELIVERED = 'delivered',
  OPENED = 'opened',
  CLICKED = 'clicked',
  BOUNCED = 'bounced',
  COMPLAINED = 'complained',
  FAILED = 'failed',
  CANCELLED = 'cancelled',
}

/**
 * Overall status for reusable campaigns
 * Unlike EmailJobStatus which tracks processing state, this tracks send history
 */
export enum EmailJobOverallStatus {
  DRAFT = 'draft', // Never been sent
  SENDING = 'sending', // Currently sending
  COMPLETE = 'complete', // Last send completed successfully
  PARTIAL = 'partial', // Last send partially completed
  FAILED = 'failed', // Last send failed
}

export enum EmailCategory {
  MARKETING = 'marketing',
  PRODUCT_UPDATE = 'product_update',
  NEWSLETTER = 'newsletter',
  ANNOUNCEMENT = 'announcement',
  TRANSACTIONAL = 'transactional',
}

/** One name per category, shared by the admin campaign screens and the recipient's unsubscribe page. */
export const EMAIL_CATEGORY_LABELS: Record<EmailCategory, string> = {
  [EmailCategory.MARKETING]: 'Marketing',
  [EmailCategory.PRODUCT_UPDATE]: 'Product updates',
  [EmailCategory.NEWSLETTER]: 'Newsletter',
  [EmailCategory.ANNOUNCEMENT]: 'Announcements',
  [EmailCategory.TRANSACTIONAL]: 'Account emails',
};

/** What a recipient gets in each category, as the unsubscribe page describes it. */
export const EMAIL_CATEGORY_DESCRIPTIONS: Record<EmailCategory, string> = {
  [EmailCategory.MARKETING]: 'Offers, events and promotions',
  [EmailCategory.PRODUCT_UPDATE]: 'New features and changes to the product',
  [EmailCategory.NEWSLETTER]: 'The newsletter: product news, tips and highlights',
  [EmailCategory.ANNOUNCEMENT]: 'Service notices, such as planned maintenance or policy changes',
  [EmailCategory.TRANSACTIONAL]: 'Sign-in codes, receipts and account notices',
};

// ================== EMAIL TEMPLATE ==================

/** Inbox clients show roughly the first 100-150 characters; the cap only bounds storage. */
export const PREHEADER_MAX_LENGTH = 255;

/**
 * Base interface for email template data
 */
export interface IEmailTemplate {
  name: string;
  slug: string; // unique identifier for programmatic access
  description?: string;
  subject: string; // supports variables like {{userName}}
  htmlContent: string; // HTML template with variables
  textContent?: string; // Plain text part; derived from htmlContent when empty
  preheader?: string; // Inbox preview text, injected as the first (hidden) element of the HTML and first line of the text
  category: EmailCategory;
  // Sender overrides, each falling back to the global sender. fromAddress must be on the sending domain.
  fromName?: string;
  fromAddress?: string;
  replyTo?: string;
  variables: string[]; // list of supported variables: ['userName', 'content', 'unsubscribeUrl']
  isActive: boolean;
  /** The newsletter issue this template is rendered from. Written only by the newsletter draft save. */
  newsletterIssueId?: string;
  createdBy: string;
}

/**
 * Extends IEmailTemplate with MongoDB document properties
 */
export interface IEmailTemplateDocument extends IEmailTemplate, IMongoDocument {}

/**
 * Repository interface for email template operations
 */
export interface IEmailTemplateRepository extends IBaseRepository<IEmailTemplateDocument> {
  findBySlug: (slug: string) => Promise<IEmailTemplateDocument | null>;
  findByNewsletterIssueId: (issueId: string) => Promise<IEmailTemplateDocument | null>;
  findActiveByCategory: (category: EmailCategory) => Promise<IEmailTemplateDocument[]>;
  listTemplates: (options: {
    page: number;
    limit: number;
    search?: string;
    category?: EmailCategory;
  }) => Promise<PaginatedResponse<IEmailTemplateDocument>>;
}

// ================== EMAIL JOB ==================

/** Recipient filter for targeting email recipients; the shape is EmailRecipientFilterSchema's. */
export type IEmailRecipientFilter = EmailRecipientFilter;

/**
 * Base interface for email job data
 */
export interface IEmailJob {
  name: string;
  templateId: string;
  subject?: string; // override template subject
  variables: Record<string, string>; // job-level variables
  computedVariables?: EmailComputedVariable[]; // evaluated per send, see renderCampaign in server-utils
  category: EmailCategory;
  status: EmailJobStatus;

  // Reusable campaign status - tracks send history
  overallStatus: EmailJobOverallStatus;

  // Targeting
  recipientFilter?: IEmailRecipientFilter;
  recipientCount: number;

  // Test Mode - sends to test addresses instead of actual recipients
  isTestMode?: boolean;
  testEmailAddresses?: string[]; // emails to send to when in test mode

  /** Generated once per unsaved campaign form, so a repeated create from that form returns the same job. */
  draftKey?: string;

  /**
   * The newsletter issue this campaign sends. The draft save and the history attach write all three fields; a
   * clone gets `issue` alone, so the issue keeps saving into its source and history lists it once.
   */
  newsletter?: {
    /** Set on the one campaign the issue saves into. */
    issueId?: string;
    /** The issue as authored. Not selected by default: read it with findNewsletterIssue. */
    issue?: NewsletterIssue;
    /** Its presence, even empty, makes the campaign a history candidate. */
    coverage?: NewsletterCoverageEntry[];
  };
  /** Changes on a newsletter rewrite, including for other campaigns sharing its template. */
  newsletterRevision?: string;

  /**
   * Written with every FAILED status, by the orchestrator and by the scheduler when it refuses a send; false
   * once any real run has failed, and never true again after that. Absent on a FAILED job, the failed run counts as a real one.
   */
  onlyTestRunsFailed?: boolean;

  // Scheduling
  scheduledAt?: Date;
  /** The count an admin typed when scheduling a non-internal audience; null when it was internal-only. */
  confirmedRecipientCount?: number | null;
  startedAt?: Date;
  completedAt?: Date;

  // Cumulative Progress/Analytics (across all sends)
  totalEmailsSent: number; // Total emails sent across all sends
  sentCount: number;
  failedCount: number;
  cancelledCount: number;
  openedCount: number;
  clickedCount: number;

  // Last send info
  lastSentAt?: Date;
  lastSentBy?: string;

  // Audit
  createdBy: string;
  startedBy?: string; // Who triggered the campaign (user ID or 'scheduler' for automated)

  /** Unguessable key of the public web version page; absent on jobs created before it existed until their next send. */
  webVersionToken?: string;

  /** Neutral render inputs for the first run with a confirmed non-staff, non-test transport success. */
  webVersionSnapshot?: EmailWebVersionSnapshot;
  /** An unbound legacy snapshot lacks this proof and is not served. */
  webVersionDeliveredAttemptId?: string | null;
}

/** De-personalised render inputs, frozen when a campaign first goes to real (non-test, non-staff-only) recipients. */
export interface EmailWebVersionSnapshot {
  subject: string;
  htmlContent: string;
  textContent?: string;
  preheader?: string;
  variables: Record<string, string>;
  sentAt: Date;
}

/**
 * Extends IEmailJob with MongoDB document properties
 */
export interface IEmailJobDocument extends IEmailJob, IMongoDocument {}

/**
 * Repository interface for email job operations
 */
export interface IEmailJobRepository extends IBaseRepository<IEmailJobDocument> {
  findByDraftKey: (draftKey: string) => Promise<IEmailJobDocument | null>;
  findByNewsletterIssueId: (issueId: string) => Promise<IEmailJobDocument | null>;
  findNewsletterIssue: (id: string) => Promise<NewsletterIssue | null>;
  findNewsletterSubject: (id: string) => Promise<string | null>;
  listNewsletterHistoryCandidates: () => Promise<IEmailJobDocument[]>;
  attachNewsletterIssue: (
    id: string,
    newsletter: Required<NonNullable<IEmailJob['newsletter']>>
  ) => Promise<IEmailJobDocument | null>;
  findByStatus: (status: EmailJobStatus) => Promise<IEmailJobDocument[]>;
  findByWebVersionToken: (token: string) => Promise<IEmailJobDocument | null>;
  ensureWebVersionToken: (id: string) => Promise<string | null>;
  createWebVersionCandidate: (id: string, snapshot: EmailWebVersionSnapshot) => Promise<string | null>;
  findDueScheduledJobs: () => Promise<IEmailJobDocument[]>;
  listJobs: (options: {
    page: number;
    limit: number;
    status?: EmailJobStatus;
    excludeTest?: boolean;
    startDate?: Date;
    endDate?: Date;
  }) => Promise<PaginatedResponse<IEmailJobDocument>>;
  incrementCounts: (
    id: string,
    field: 'sentCount' | 'failedCount' | 'cancelledCount' | 'openedCount' | 'clickedCount' | 'totalEmailsSent'
  ) => Promise<void>;
  incrementCountsBy: (
    id: string,
    field: 'sentCount' | 'failedCount' | 'cancelledCount' | 'openedCount' | 'clickedCount' | 'totalEmailsSent',
    amount: number
  ) => Promise<void>;
}

// ================== EMAIL SEND ATTEMPT ==================

/**
 * Recipient type for tracking purposes
 */
export type EmailRecipientType = 'user' | 'subscriber' | 'direct';

/**
 * Base interface for email send attempt data
 */
export interface IEmailSendAttempt {
  jobId: string;
  recipientId: string; // userId or subscriberId
  recipientType: EmailRecipientType;
  recipientEmail: string;

  status: EmailSendStatus;

  // Tracking
  trackingToken: string; // unique token for this send
  sentAt?: Date;
  openedAt?: Date;
  clickedAt?: Date;
  clickedLinks?: string[];

  // Test mode fields
  isTestEmail?: boolean; // Was this a test send?
  testRequestedAt?: Date; // Present on manual tests that did not claim a campaign run
  originalRecipient?: string; // If test, the original intended recipient email
  testSubjectIndicator?: boolean; // Whether [TEST] was added to subject
  isStaffOnly?: boolean; // Sent by a run restricted to staff domains; absent on attempts that predate the marker

  // Send metadata
  sentBy?: string; // User who triggered this send
  renderedSubject?: string; // The rendered subject line
  renderedHtml?: string; // The rendered HTML content (stored for preview)

  // Error handling
  errorMessage?: string;
  retryCount: number;

  // Batch send lease and sent marker (apps/workers/src/queueHandlers/emailBatch.ts)
  claimedAt?: Date;
  sendAccepted?: { at: Date; queued: boolean };

  /** Reference to the job-owned candidate for this orchestration. Null means ineligible for publication. */
  webVersionCandidateId?: string | null;
  /** Retired anchor fields, retained only to keep old documents hidden and redacted. */
  webVersionSourceAttemptId?: string | null;
  webVersionCandidate?: EmailWebVersionSnapshot;
  /** Records a successful transport result even when open/click state already advanced. */
  webVersionTransportAcceptedAt?: Date;

  // SES feedback (apps/workers/src/queueHandlers/sesFeedback.ts)
  providerMessageId?: string;
  feedback?: EmailSendFeedback;
}

/**
 * Extends IEmailSendAttempt with MongoDB document properties
 */
export interface IEmailSendAttemptDocument extends IEmailSendAttempt, IMongoDocument {}

/**
 * Repository interface for email send attempt operations
 */
export interface IEmailSendAttemptRepository extends IBaseRepository<IEmailSendAttemptDocument> {
  findByTrackingToken: (token: string) => Promise<IEmailSendAttemptDocument | null>;
  hasDeliveredToRealRecipients: (jobId: string) => Promise<boolean>;
  firstRealDeliveryAt: (jobId: string) => Promise<Date | null>;
  hasRealAttempts: (jobIds: readonly string[]) => Promise<boolean>;
  getRunHistory: (jobId: string) => Promise<{ hasReal: boolean; hasTest: boolean }>;
  findByJob: (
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
  ) => Promise<PaginatedResponse<IEmailSendAttemptDocument>>;
  markQueued: (id: string, updates: { sentAt: Date; retryCount: number }) => Promise<boolean>;
  recordDeliveryOutcome: (
    id: string,
    outcome: EmailDeliveryOutcome,
    options?: { retryCount?: number }
  ) => Promise<string | null>;
  markSendFailed: (id: string, updates: { errorMessage: string; retryCount: number }) => Promise<boolean>;
  claimForSend: (
    id: string,
    options: { now: Date; staleBefore: Date; renderedSubject: string; renderedHtml: string }
  ) => Promise<boolean>;
  markSendAccepted: (id: string, accepted: { at: Date; queued: boolean }) => Promise<boolean>;
  markOpened: (trackingToken: string) => Promise<IEmailSendAttemptDocument | null>;
  recordClick: (trackingToken: string, link: string) => Promise<IEmailSendAttemptDocument | null>;
  recordFeedback: (
    providerMessageId: string,
    feedback: EmailSendFeedback,
    status?: EmailSendStatus.BOUNCED | EmailSendStatus.COMPLAINED
  ) => Promise<{ jobId: string; applied: boolean } | null>;
  getJobSummary: (jobId: string) => Promise<{
    total: number;
    pending: number;
    processing: number;
    sent: number;
    failed: number;
    cancelled: number;
    /** Subset of `failed`. */
    bounced: number;
    /** Subset of `sent`: a complaint is about mail that arrived. */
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
  }>;
  cancelPendingAttempts: (jobId: string, userIds?: string[]) => Promise<number>;
}

// ================== EMAIL PREFERENCES ==================

/**
 * Base interface for email preferences data
 */
export interface IEmailPreferences {
  userId?: string;
  subscriberId?: string;
  email: string;

  // Per-category opt-out
  unsubscribedCategories: EmailCategory[];

  // Global unsubscribe
  globalUnsubscribe: boolean;

  // Token for secure unsubscribe links
  unsubscribeToken: string;

  unsubscribedAt?: Date;
  /**
   * The send attempt whose email link made the latest unsubscribe; unset when it came from anywhere else.
   * That link may undo it even though its email is older than unsubscribedAt (pages/api/email/unsubscribe.ts).
   */
  unsubscribedViaAttemptId?: string;

  // Set by SES feedback alongside globalUnsubscribe, so suppression is told apart from a reader's choice.
  suppressedAt?: Date;
  suppressionReason?: EmailSuppressionReason;
}

/**
 * Extends IEmailPreferences with MongoDB document properties
 */
export interface IEmailPreferencesDocument extends IEmailPreferences, IMongoDocument {}

/**
 * The email link asking to re-subscribe: its send attempt and when that email was sent. A link may only undo an
 * unsubscribe its email predates when that same link made it (pages/api/email/unsubscribe.ts).
 */
export type ResubscribeLink = { attemptId: string; sentAt: Date };

export type ResubscribeResult = { ok: true } | { ok: false; reason: 'stale_link' };

export type ClearGlobalUnsubscribeResult = { ok: true } | { ok: false; reason: 'suppressed' | 'stale_link' };

/** What the preference surfaces (unsubscribe page, Settings, admin) read about one address. */
export interface EmailPreferencesView {
  email: string;
  unsubscribedCategories: EmailCategory[];
  globalUnsubscribe: boolean;
  unsubscribedAt?: Date;
  /** Present when SES feedback stopped the address; not clearable from these surfaces. */
  suppression?: { reason?: EmailSuppressionReason; at: Date };
}

export const toEmailPreferencesView = (
  prefs: Pick<
    IEmailPreferences,
    'email' | 'unsubscribedCategories' | 'globalUnsubscribe' | 'unsubscribedAt' | 'suppressedAt' | 'suppressionReason'
  >
): EmailPreferencesView => ({
  email: prefs.email,
  unsubscribedCategories: prefs.unsubscribedCategories,
  globalUnsubscribe: prefs.globalUnsubscribe,
  ...(prefs.unsubscribedAt && { unsubscribedAt: prefs.unsubscribedAt }),
  ...(prefs.suppressedAt && {
    suppression: { at: prefs.suppressedAt, ...(prefs.suppressionReason && { reason: prefs.suppressionReason }) },
  }),
});

/**
 * Repository interface for email preferences operations
 */
export interface IEmailPreferencesRepository extends IBaseRepository<IEmailPreferencesDocument> {
  findByEmail: (email: string) => Promise<IEmailPreferencesDocument | null>;
  findByUnsubscribeToken: (token: string) => Promise<IEmailPreferencesDocument | null>;
  findOrCreate: (email: string, userId?: string, subscriberId?: string) => Promise<IEmailPreferencesDocument>;
  /** `viaAttemptId` names the send attempt whose email link made this unsubscribe, if any. */
  unsubscribeFromCategory: (email: string, category: EmailCategory, viaAttemptId?: string) => Promise<void>;
  globalUnsubscribe: (email: string, viaAttemptId?: string) => Promise<void>;
  /** With `link`, refuses (stale_link) when a later unsubscribe that link did not make is on the row. */
  resubscribeToCategory: (email: string, category: EmailCategory, link?: ResubscribeLink) => Promise<ResubscribeResult>;
  /**
   * Clears a reader's own "unsubscribe from all". Refuses a suppressed address (bounce or complaint):
   * re-subscribing must never undo a suppression.
   */
  clearGlobalUnsubscribe: (email: string, link?: ResubscribeLink) => Promise<ClearGlobalUnsubscribeResult>;
  /** Stops all campaign mail to `email` after a permanent bounce or a complaint. Idempotent. */
  suppress: (email: string, reason: EmailSuppressionReason, at: Date) => Promise<void>;
  /** The subset of `emails` (any case) whose address has a global unsubscribe set, lowercased. */
  findGloballyUnsubscribedEmails: (emails: string[]) => Promise<string[]>;
}
