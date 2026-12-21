import { z } from 'zod';
import { IMongoDocument } from '.';
import { PromptMeta } from './PromptMetaTypes';
import { IOrganizationDocument } from './OrganizationTypes';
import { AdminActionReasonSchema } from './adminActionReason';
import { AdminNoteBodySchema } from '../../adminUserNotes';
import type { FeedbackBugReason, FeedbackDiagnosticEntry, FeedbackTurnState } from './FeedbackReportTypes';
import { FEEDBACK_AI_AREAS, FEEDBACK_AI_SEVERITIES } from '../../schemas/feedbackAi';

export enum FeedbackStatus {
  New = 'New',
  Closed = 'Closed',
  InProgress = 'InProgress',
}

export const FEEDBACK_RESOLUTIONS = ['fixed', 'wont_fix', 'duplicate', 'no_action_needed'] as const;
export type FeedbackResolution = (typeof FEEDBACK_RESOLUTIONS)[number];
export const FEEDBACK_RESOLUTION_LABELS: Record<FeedbackResolution, string> = {
  fixed: 'Fixed',
  wont_fix: "Won't fix",
  duplicate: 'Duplicate',
  no_action_needed: 'No action needed',
};

export const AddFeedbackNoteRequestSchema = z.object({ note: AdminNoteBodySchema }).strict();

export type FeedbackHistoryItem = {
  id: string;
  occurredAt: string;
  author: string;
  summary: string;
  note?: string;
  reason?: string;
  changes?: { field: string; before: unknown; after: unknown }[];
};
export type FeedbackHistoryPage = { items: FeedbackHistoryItem[]; nextCursor: string | null };
/**
 * Reporter context for one report. `reporter` is null when the report's userId cannot be trusted as a
 * user id: legacy waitlist rows, and reports whose userId came from an unauthenticated request body.
 */
export type FeedbackReporterSummary =
  | { reporter: null }
  | {
      reporter: {
        userId: string;
        exists: boolean;
        /** Plan name, null for no plan. Absent when the caller may not read subscriptions. */
        plan?: string | null;
        createdAt: string | null;
        isBanned: boolean;
        /** Reports this user filed before the one being viewed. */
        earlierReports: number;
      };
    };

export enum FeedbackType {
  BUG = 'Bug',
  FEEDBACK = 'Feedback',
  THUMBS_UP = 'Thumbs Up',
  THUMBS_DOWN = 'Thumbs Down',
}

/** Tag the pre-subscriber "coming soon" form put on the waitlist signups it stored as feedback,
 * always with no `type`. Those rows, and any a stale client still sends, are kept out of triage. */
export const WAITLIST_FEEDBACK_TAG = 'comingSoon';

/** Content older bug-report modals sent when the user typed nothing. It is not a comment. */
export const NO_FEEDBACK_DETAILS_PLACEHOLDER = 'No feedback details provided';

/** Whether submitted feedback text is a real comment: not blank and not the legacy placeholder. */
export function hasFeedbackComment(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.length > 0 && trimmed !== NO_FEEDBACK_DETAILS_PLACEHOLDER;
}

/**
 * Whether a new report has nothing for triage to act on, so it is stored Closed rather than New:
 * a thumbs-up with no comment (it still counts in trends), or an untyped waitlist signup - a typed
 * report carrying the tag is still a real report. A comment-less thumbs-down stays New. Keep in
 * sync with the waitlist filter in packages/scripts/migrate/feedbackTriageNoise.ts. Historical
 * thumbs-ups are preserved by that migration because their original comments may be unavailable.
 */
export function isFeedbackTriageNoise(report: { type?: string; hasContent: boolean; tags?: string[] }): boolean {
  if (!report.type && report.tags?.includes(WAITLIST_FEEDBACK_TAG)) return true;
  return report.type === FeedbackType.THUMBS_UP && !report.hasContent;
}

/** What a feedback report is about - server-derived from what the submission actually resolved
 * to, never client-set (see the create handler). 'help' is derived from the route that wrote the
 * report rather than from a resolved quest/session, so `resolveFeedbackContext` never returns it;
 * the help handlers set it directly. */
export const FEEDBACK_SUBJECTS = ['turn', 'session', 'product', 'help'] as const;
export type FeedbackSubject = (typeof FEEDBACK_SUBJECTS)[number];

/** Which help-center surface a routed comment was written on. */
export const HELP_FEEDBACK_SURFACES = ['article', 'chat'] as const;
export type HelpFeedbackSurface = (typeof HELP_FEEDBACK_SURFACES)[number];

/** The thumbs verdict on a help article or help-chat answer. Single source of truth for the store
 * that persists it (`HelpEvent.rating`), the request schemas that accept it, and the derivation of
 * a routed report's `FeedbackType` - they have to agree or a valid submission fails one side's
 * validation. */
export const HELP_FEEDBACK_RATINGS = ['helpful', 'not_helpful'] as const;
export type HelpFeedbackRating = (typeof HELP_FEEDBACK_RATINGS)[number];

/** Structured problem reports a reader can file against an article, alongside the thumbs. Single
 * source of truth for the same three consumers `HELP_FEEDBACK_RATINGS` serves. */
export const HELP_FEEDBACK_REPORT_TYPES = ['outdated'] as const;
export type HelpFeedbackReportType = (typeof HELP_FEEDBACK_REPORT_TYPES)[number];

/**
 * Identifying context copied onto a report routed from the help center, so that a permanent row
 * saying "this help answer was wrong" is still actionable on its own. Deliberately carries no
 * free text: the slug and the outdated report are structured signal and are safe to keep
 * permanently, whereas the chat question and answer are not, and stay on the 90-day `HelpEvent`
 * row that `eventId` points at.
 *
 * The thumbs verdict is deliberately NOT among these fields. It lives on the report as `type`
 * (see `feedbackTypeForRating`), which is what every reader renders and filters on; a second copy
 * here would be a field nothing reads that two concurrent writers could still disagree about.
 *
 * These rows carry no `sessionId`/`questId`, so they are invisible to the session-scoped reader
 * by design - `subject: 'help'` plus `organizationId` is how they are found instead.
 */
export interface IHelpFeedbackContext {
  /** The `HelpEvent` row this comment annotates. The event expires on a 90-day TTL and this
   * report does not, so the join goes dead while the row lives on - which is exactly why the
   * fields below are copied rather than read through it. */
  eventId: string;
  surface: HelpFeedbackSurface;
  /** Article slug - set for the 'article' surface only; help chat has no slug. */
  slug?: string;
  /** Set for the 'article' surface only; help chat has nothing to report as outdated. */
  reportType?: HelpFeedbackReportType;
}

/** Which app surface wrote a report. Client-declared, so it is a label for triage and never a key
 * anything authorizes on. */
export const FEEDBACK_CLIENT_PLATFORMS = ['web', 'desktop', 'ios'] as const;
export type FeedbackClientPlatform = (typeof FEEDBACK_CLIENT_PLATFORMS)[number];

/** Per-field ceilings for a stored `clientContext`. Every string is client-controlled and the
 * object rides on a permanent row, so each one is clipped rather than trusted. */
export const FEEDBACK_CLIENT_CONTEXT_LIMITS = {
  path: 200,
  appVersion: 50,
  model: 100,
  userAgent: 300,
  viewportMax: 20000,
} as const;

// A path segment this long and containing a digit is treated as an opaque credential (reset link,
// signed URL, token), not a route name or a 24-char object id. The digit requirement keeps a long
// kebab-case slug readable, so a base64url token that happens to have no digit slips past it:
// routes known to carry credentials are masked by position instead (see sanitizeFeedbackPagePath).
const OPAQUE_PATH_SEGMENT = /^(?=.*\d)[A-Za-z0-9_-]{32,}$/;

/**
 * Reduces a location to the route alone: query string and hash are dropped (they carry tokens and
 * search text) and any opaque long segment is masked, then the result is clipped. Applied on both
 * sides, since the server cannot assume the client sanitized.
 */
export function sanitizeFeedbackPagePath(path: string): string {
  const pathOnly = path.split(/[?#]/, 1)[0] ?? '';
  const segments = pathOnly.split('/');
  const masked = segments.map((segment, index) => {
    // The /share/ param is an invite credential in several shapes (comma-joined ids, a base64url
    // token, a legacy 24-hex id), so it is masked whatever its length or characters.
    if (index === 2 && segments[1] === 'share' && segment !== '') return ':redacted';
    return OPAQUE_PATH_SEGMENT.test(segment) ? ':redacted' : segment;
  });
  return masked.join('/').slice(0, FEEDBACK_CLIENT_CONTEXT_LIMITS.path);
}

const viewportDimension = z.number().int().min(0).max(FEEDBACK_CLIENT_CONTEXT_LIMITS.viewportMax);

const clientContextFields = {
  path: z.string().transform(sanitizeFeedbackPagePath).pipe(z.string().min(1)),
  appVersion: z.string().trim().min(1).max(FEEDBACK_CLIENT_CONTEXT_LIMITS.appVersion),
  platform: z.enum(FEEDBACK_CLIENT_PLATFORMS),
  viewport: z.object({ width: viewportDimension, height: viewportDimension }),
  model: z.string().trim().min(1).max(FEEDBACK_CLIENT_CONTEXT_LIMITS.model),
};

/**
 * What a producer reports about where the report was written. Unknown keys are stripped, so
 * nothing outside this list reaches the document. `userAgent` is deliberately not a member: the
 * server reads it from the request itself rather than taking the client's word for it.
 */
export const FeedbackClientContextSchema = z.object({
  path: clientContextFields.path.optional(),
  appVersion: clientContextFields.appVersion.optional(),
  platform: clientContextFields.platform.optional(),
  viewport: clientContextFields.viewport.optional(),
  model: clientContextFields.model.optional(),
});

export type FeedbackClientContextInput = z.input<typeof FeedbackClientContextSchema>;

/** The stored shape: the validated client fields plus the request's user agent. */
export interface IFeedbackClientContext {
  path?: string;
  appVersion?: string;
  platform?: FeedbackClientPlatform;
  viewport?: { width: number; height: number };
  /** The model selected in the client when the report was written. */
  model?: string;
  userAgent?: string;
}

/**
 * Request-side parse of `clientContext`, one field at a time: an invalid field is dropped and the
 * rest survive, so a producer from a newer deploy sending a value this server does not know yet
 * (a new platform, say) costs only that field. A malformed object costs the report its context,
 * never the report - it was the thing worth keeping.
 */
export function parseFeedbackClientContext(input: unknown, userAgent?: string): IFeedbackClientContext | undefined {
  const raw = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const pick = <T>(schema: z.ZodType<T>, value: unknown): T | undefined => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };

  const clipped = userAgent?.slice(0, FEEDBACK_CLIENT_CONTEXT_LIMITS.userAgent);
  const context: IFeedbackClientContext = {
    path: pick(clientContextFields.path, raw.path),
    appVersion: pick(clientContextFields.appVersion, raw.appVersion),
    platform: pick(clientContextFields.platform, raw.platform),
    viewport: pick(clientContextFields.viewport, raw.viewport),
    model: pick(clientContextFields.model, raw.model),
    userAgent: clipped || undefined,
  };

  const defined = Object.fromEntries(Object.entries(context).filter(([, value]) => value !== undefined));
  return Object.keys(defined).length > 0 ? defined : undefined;
}

/**
 * Page bounds for the feedback list endpoint. Shared rather than mirrored on each side: the
 * server rejects a larger `limit`, and the CSV export pages at exactly the maximum - so a lower
 * server cap with a stale client copy turns every export request into a validation error.
 */
export const FEEDBACK_LIST_DEFAULT_LIMIT = 20;
export const FEEDBACK_LIST_MAX_LIMIT = 100;

export interface IFeedback {
  userId: string;
  /** Moved to `IFeedbackText` (a TTL'd sibling document sharing this doc's `_id`) 90 days after
   * creation - optional here because an expired or same-request-write-failure report has none. */
  content?: string;
  status: FeedbackStatus;
  resolution?: FeedbackResolution;
  resolutionDuplicateId?: string;
  tags?: Array<string>;
  username: string;
  userEmail: string;
  customerService: string;
  /** Display name only (kept for backward compatibility) - `organizationId` below is the actual
   * authorization key; the two are resolved from the same source and cannot disagree. */
  organization: string;
  type: FeedbackType;
  promptMeta: PromptMeta;
  /** Server-derived from the authenticated session's quest/session re-read - never trust
   * `promptMeta`'s copy of these for authorization (see the create handler). */
  sessionId?: string;
  questId?: string;
  /** The turn that was on screen when a session-subject report was written - context only, never
   * the subject, so it does not promote `subject` to 'turn'. Server-derived like the keys above,
   * and only kept when the quest belongs to the resolved `sessionId`. */
  contextQuestId?: string;
  organizationId?: IOrganizationDocument['id'] | null;
  subject: FeedbackSubject;
  /** Set only on reports routed from the help center (`subject: 'help'`). */
  helpContext?: IHelpFeedbackContext;
  /** Where the report was written. Absent on reports from before it was captured. */
  clientContext?: IFeedbackClientContext;
  /** The reporter's one-tap reason, set on Bug reports. Client-declared triage label only. */
  bugReason?: FeedbackBugReason;
  /** The newest client console errors, rejections and failed requests when the report was written. */
  diagnostics?: FeedbackDiagnosticEntry[];
  /** What the client knew about an unsaved or failed reply the report is about. */
  turnState?: FeedbackTurnState;
  /** True iff the sibling `IFeedbackText` document was successfully written - lets a reader tell
   * "text expired under the 90-day TTL" apart from "this report never had text". */
  contentStored: boolean;
  /** True when `userId` came from the authenticated session, false when it came from an unauthenticated
   * request body. Absent on reports from before it was captured. */
  userIdVerified?: boolean;
  /** The admin who last set `status`, and when. Admin-only: written by the status route alone. */
  handledBy?: string;
  handledAt?: Date;
  /** Identifies the latest status transition so an old Undo cannot overwrite a later change. */
  handledAuditEntryId?: string;
  /** The staff member who owns this report. Set by routing at create, or by an admin reassign. */
  assigneeId?: string;
  /** When the current owner got it. The escalation clock runs from here. */
  assignedAt?: Date;
  routingTeamId?: string;
  /** Absent when no rule matched and the report fell through to the triage team. */
  routingRuleId?: string;
  /** Escalation steps already sent for the current owner: 0 none, 1 reminded, 2 team, 3 triage. */
  escalationLevel?: number;
  lastEscalatedAt?: Date;
}

export interface IFeedbackDocument extends IFeedback, IMongoDocument {}

/**
 * Body of the admin status route (`/api/admin/feedback/[id]/status`). `expectedStatus` is the
 * status the admin saw: a report changed since then is a 409 rather than a silent overwrite, which
 * also keeps an Undo from reverting someone else's later change. `undoOf` names the audit entry an
 * Undo reverses.
 */
export const UpdateFeedbackStatusRequestSchema = z
  .object({
    status: z.nativeEnum(FeedbackStatus),
    expectedStatus: z.nativeEnum(FeedbackStatus).optional(),
    undoOf: z.string().min(1).max(64).optional(),
    resolution: z.enum(FEEDBACK_RESOLUTIONS).optional(),
    resolutionDuplicateId: z
      .string()
      .regex(/^[a-f\d]{24}$/i, 'Enter a valid report id')
      .optional(),
    reason: AdminActionReasonSchema.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.status === FeedbackStatus.Closed && !body.resolution && !body.undoOf) {
      ctx.addIssue({ code: 'custom', path: ['resolution'], message: 'Choose a resolution before closing' });
    }
    if (body.resolution === 'duplicate' && !body.resolutionDuplicateId) {
      ctx.addIssue({ code: 'custom', path: ['resolutionDuplicateId'], message: 'Enter the original report id' });
    }
    if (body.status !== FeedbackStatus.Closed && (body.resolution || body.resolutionDuplicateId)) {
      ctx.addIssue({ code: 'custom', message: 'Only closed reports have a resolution' });
    }
    if (body.resolutionDuplicateId && body.resolution !== 'duplicate') {
      ctx.addIssue({ code: 'custom', message: 'Only duplicate resolutions take a report id' });
    }
  });
export type UpdateFeedbackStatusRequest = z.infer<typeof UpdateFeedbackStatusRequestSchema>;

export type UpdateFeedbackStatusResponse = {
  status: FeedbackStatus;
  previousStatus: FeedbackStatus;
  handledBy: string | null;
  handledAt: string | null;
  /** Null when the status was already the requested one, so nothing changed and nothing was logged. */
  auditEntryId: string | null;
};

const objectIdString = z.string().regex(/^[a-f\d]{24}$/i, 'Enter a valid id');

export const UpdateFeedbackAssigneeRequestSchema = z
  .object({ assigneeId: objectIdString, reason: AdminActionReasonSchema.optional() })
  .strict();
export type UpdateFeedbackAssigneeRequest = z.infer<typeof UpdateFeedbackAssigneeRequestSchema>;

/** Hours a report may sit at New with its owner before each escalation step. */
export const FEEDBACK_ESCALATION_DEFAULT_HOURS = { remind: 24, team: 48, triage: 72 } as const;

export const FeedbackRoutingMemberSchema = z
  .object({
    userId: objectIdString,
    // A Slack member id (U.../W...), used for the <@id> mention in the team channel.
    slackMemberId: z
      .string()
      .regex(/^[UW][A-Z0-9]{2,30}$/, 'Enter a Slack member id like U01ABCDEF')
      .optional(),
    away: z.boolean().default(false),
  })
  .strict();

const escalationHours = z
  .number()
  .int()
  .min(1)
  .max(24 * 30);

export const FeedbackRoutingTeamInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    members: z.array(FeedbackRoutingMemberSchema).max(50).default([]),
    // Only Slack incoming webhooks: the server posts to this URL, so it must not point anywhere else.
    slackWebhookUrl: z
      .string()
      .url()
      .startsWith('https://hooks.slack.com/', 'Enter a Slack incoming webhook URL')
      .optional()
      .or(z.literal('')),
    isTriage: z.boolean().default(false),
    escalationHours: z
      .object({ remind: escalationHours, team: escalationHours, triage: escalationHours })
      .strict()
      .refine(h => h.remind < h.team && h.team < h.triage, 'Each step must come after the one before it')
      .default({ ...FEEDBACK_ESCALATION_DEFAULT_HOURS }),
  })
  .strict();
export type FeedbackRoutingTeamInput = z.infer<typeof FeedbackRoutingTeamInputSchema>;

export const FeedbackRoutingRuleInputSchema = z
  .object({
    order: z.number().int().min(0).max(10_000),
    teamId: objectIdString,
    enabled: z.boolean().default(true),
    aiArea: z.array(z.enum(FEEDBACK_AI_AREAS)).optional(),
    aiSeverity: z.array(z.enum(FEEDBACK_AI_SEVERITIES)).optional(),
    pathPrefix: z.string().trim().max(200).optional(),
    subject: z.array(z.enum(FEEDBACK_SUBJECTS)).optional(),
    type: z.array(z.nativeEnum(FeedbackType)).optional(),
    platform: z.array(z.enum(FEEDBACK_CLIENT_PLATFORMS)).optional(),
    organizationId: z.array(objectIdString).optional(),
  })
  .strict();
export type FeedbackRoutingRuleInput = z.infer<typeof FeedbackRoutingRuleInputSchema>;

export interface FeedbackRoutingMember {
  userId: string;
  slackMemberId?: string;
  away: boolean;
  /** Bumped on every pick; the oldest wins a tie on open load (round-robin). */
  lastAssignedAt?: Date;
}

export interface IFeedbackRoutingTeam {
  name: string;
  members: FeedbackRoutingMember[];
  slackWebhookUrl?: string;
  /** Exactly one team is the triage team: it takes reports no rule matched, and the last escalation step. */
  isTriage: boolean;
  escalationHours: { remind: number; team: number; triage: number };
}
export interface IFeedbackRoutingTeamDocument extends IFeedbackRoutingTeam, IMongoDocument {}

/** Every match field is optional; a set field must match, and an unset one matches anything. */
export type IFeedbackRoutingRule = Omit<FeedbackRoutingRuleInput, 'enabled'> & { enabled: boolean };
export interface IFeedbackRoutingRuleDocument extends IFeedbackRoutingRule, IMongoDocument {}

/** GET /api/admin/feedback/routing. Members carry a display label so the editor need not look them up. */
export interface FeedbackRoutingConfigResponse {
  teams: (Omit<IFeedbackRoutingTeam, 'members'> & {
    id: string;
    members: (Omit<FeedbackRoutingMember, 'lastAssignedAt'> & { label: string })[];
  })[];
  rules: (IFeedbackRoutingRule & { id: string })[];
}

/**
 * The free-text half of a Feedback report, split into its own TTL'd collection because Mongo's
 * TTL monitor deletes whole documents, not fields - `content` cannot expire on its own if it
 * lives on the permanent `IFeedbackDocument`.
 *
 * `_id` is always the owning `IFeedbackDocument`'s `_id` (see `FeedbackTextModel.ts`), so the
 * join back to the report is a plain `findById`/`$in` lookup, and "more than one text per report"
 * is structurally impossible rather than merely disallowed.
 */
export interface IFeedbackText {
  revision?: number;
  content: string;
  contentTruncated: boolean;
  expiresAt: Date;
}

export interface IFeedbackTextDocument extends IFeedbackText, IMongoDocument {}

/**
 * Delivery-outcome types for the feedback notification fan-out (Slack + email). These describe
 * whether a submitted feedback record actually reached a human, independent of FeedbackStatus
 * above (which is an admin-triage workflow state and has nothing to do with delivery).
 */
export type FeedbackDeliveryChannel = 'slack' | 'email';

/** 'production' is the only real-production signal (Resource.App.stage === 'production'); every other stage is 'nonprod'. */
export type FeedbackDeliveryStageClass = 'production' | 'nonprod';

/**
 * Binary production/non-production bucket for a raw stage string. Pure so callers that need to
 * unit-test stage-dependent routing/dimensioning can pass an arbitrary stage without mocking the
 * SST-secret-loading module that owns the real deploy stage. Single source of truth for callers
 * that used to each repeat `stage === 'production'` themselves.
 */
export function classifyStage(stage: string | undefined): FeedbackDeliveryStageClass {
  return stage === 'production' ? 'production' : 'nonprod';
}

export type FeedbackDeliverySkipReason = 'disabled' | 'no_recipients' | 'unconfigured_webhook' | 'nonprod_unconfigured';

export interface FeedbackChannelDelivery {
  outcome: 'delivered' | 'skipped' | 'failed';
  reason?: FeedbackDeliverySkipReason | 'error';
}

export interface FeedbackDeliveryResult {
  /** True iff at least one channel actually fired - not merely attempted. */
  delivered: boolean;
  channels: Record<FeedbackDeliveryChannel, FeedbackChannelDelivery>;
}

/**
 * Whether anything actually went WRONG delivering a report - which is not the same question as
 * `delivered`, and is the one a submitter's confirmation line wants answered.
 *
 * `delivered` is false both when a channel threw and when every channel was deliberately skipped
 * (feedback-to-Slack switched off, no recipients configured, a non-production stage an operator
 * has not opted in). Reading `delivered === false` as failure tells a user on staging that "we
 * could not notify the team" on every single send, though nothing failed and the report is sitting
 * on the admin Feedback page - and it contradicts postFeedbackToSlack, which logs the same
 * `nonprod_unconfigured` skip as a warning precisely because it is the expected default.
 *
 * So a failed channel counts only when NOTHING else got through. When Slack throws and the email
 * goes out, `delivered` is true and the team has been told - warning the submitter there would be
 * the same false line in a new place. Ops is not relying on this either way: the handler's own
 * `isIncident` logs and alarms on a dead channel regardless of what the other one did, so this
 * answers only the submitter's question - did this reach anybody.
 *
 * A reply with no `delivery` at all (a rolling deploy answering from an instance that predates
 * the field) is not news either.
 */
export function feedbackDeliveryFailed(delivery?: {
  channels?: Partial<Record<FeedbackDeliveryChannel, { outcome?: string } | undefined>>;
}): boolean {
  const outcomes = Object.values(delivery?.channels ?? {}).map(channel => channel?.outcome);
  return outcomes.includes('failed') && !outcomes.includes('delivered');
}

/** POST /api/feedback response: the saved document plus how far delivery got.
 * `contentTruncated` is echoed here (not read off the document itself - it lives on the
 * FeedbackText sibling, not FeedbackModel) so a caller can tell the submitter their text was cut. */
export type CreateFeedbackResponse = IFeedbackDocument & {
  delivery?: FeedbackDeliveryResult;
  contentTruncated?: boolean;
};

/** One `{ key, count }` row of a report grouping. `key` is the grouped field's value. */
export interface FeedbackCountBucket {
  key: string;
  count: number;
}

/**
 * Feedback rollup: counts only, never content and never a username. The window is capped in DAYS
 * because every $facet arm groups the whole matched set in memory before its own top-N cut, so
 * the day cap is what bounds the rows those groupings accumulate over.
 *
 * The cap counts COVERAGE, not the gap between the bounds: every feedback window is inclusive at
 * both ends, so a span of exactly this many days covers one instant more than that. Both sides
 * measure it that way - the org routes read this same constant through
 * `apps/client/server/utils/orgFeedbackWindow.ts`.
 */
export const FEEDBACK_ROLLUP_MAX_WINDOW_DAYS = 366;

/**
 * Keys kept per rollup dimension. The day cap bounds rows scanned, not DISTINCT keys, so an
 * unbounded dimension (sessionId, questId, tags) needs its own ceiling. Shared so a client caption naming the
 * ceiling reads the same number the server applied.
 */
export const FEEDBACK_ROLLUP_TOP_N = 25;

const ROLLUP_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reads a rollup bound as a UTC instant. The schema below accepts an offset-less value (what a
 * date picker emits), and a bare `new Date` would read that in the host's local zone - so the
 * same query would cover a different window depending on where it ran.
 */
export function parseFeedbackRollupBound(value: string): Date {
  return new Date(/([Zz]|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`);
}

/**
 * GET /api/feedback/rollup query contract. There is deliberately no `userId` key: the server
 * derives the principal from the session, so `?userId=<someone-else>` is stripped here rather
 * than trusted. The window is INCLUSIVE at both ends in UTC (`$gte from`, `$lte to`): `to` is the
 * last instant included, so a caller tiling consecutive windows counts a row on a shared bound
 * twice. Both aggregations compose their scope through buildFeedbackWindowFilter
 * (@bike4mind/database), which is what keeps the personal rollup and orgFeedbackReport from
 * disagreeing about the documents sitting exactly on a bound. Agreeing on the bound is all it
 * buys: an org total equals the personal totals under it only when those are scoped
 * `{ userId, organizationId }`.
 */
export const FeedbackRollupQuerySchema = z
  .object({
    from: z.iso.datetime({ offset: true, local: true }),
    to: z.iso.datetime({ offset: true, local: true }),
  })
  .refine(query => parseFeedbackRollupBound(query.from) < parseFeedbackRollupBound(query.to), {
    message: 'from must be strictly before to',
    path: ['from'],
  })
  .refine(
    query =>
      // Strictly less than: `to` is included, so a span of exactly the cap covers the cap plus an
      // instant. Same comparison on the org side, against the same constant.
      parseFeedbackRollupBound(query.to).getTime() - parseFeedbackRollupBound(query.from).getTime() <
      FEEDBACK_ROLLUP_MAX_WINDOW_DAYS * ROLLUP_DAY_MS,
    {
      message: `window must not exceed ${FEEDBACK_ROLLUP_MAX_WINDOW_DAYS} days`,
      path: ['to'],
    }
  );

export type FeedbackRollupQuery = z.infer<typeof FeedbackRollupQuerySchema>;

export interface FeedbackRollupBucket {
  key: string;
  count: number;
}

/** A member named in the report, resolved to something a reader recognizes. */
export interface OrgFeedbackMember {
  userId: string;
  /** `name`, else `username`, else `email`, else the raw id - never blank. */
  displayName: string;
}

export interface OrgFeedbackMemberCount extends OrgFeedbackMember {
  count: number;
}

/**
 * Tag keys kept in the org report. Tags are free-form, so unlike the enum-sized groupings beside
 * them the key space is unbounded. Shared so a client caption naming the ceiling reads the same
 * number the server applied.
 */
export const ORG_FEEDBACK_BY_TAG_LIMIT = 50;

/**
 * Tag rows a written summary is built from: the summary worker feeds only this many to the model,
 * and the stored-summary panel shows only this many so its table matches what the prose describes.
 */
export const ORG_FEEDBACK_SUMMARY_TAG_LIMIT = 20;

/**
 * GET /api/organizations/:id/feedback-report. Declared here rather than beside the route so the
 * handler, the aggregate that builds it and the client hook that reads it share one shape.
 *
 * `membership` is not decoration: the report scopes on the UNION of the org ACL and the
 * `Feedback.organizationId` stamp population (see `OrgMemberPopulation`), and those two disagree
 * often enough that a count with no note of the disagreement is a number nobody can check. The
 * one-sided lists say which members were counted on one source's word alone.
 */
export interface OrgFeedbackReport {
  /** The resolved window, echoed back because the route defaults it when the caller omits it. */
  range: { from: string; to: string };
  totals: { count: number };
  byDay: { day: string; count: number }[];
  bySubject: FeedbackCountBucket[];
  byType: FeedbackCountBucket[];
  byStatus: FeedbackCountBucket[];
  /** Rows carrying no tag are absent, so these counts do not sum to `totals.count`. */
  byTag: FeedbackCountBucket[];
  /** True when more than `ORG_FEEDBACK_BY_TAG_LIMIT` distinct tags matched, so `byTag` is a top-N
   * cut rather than the whole key space. A fresh report always sets it either way; it is absent
   * only on one serialized before the field existed, which is why it is optional. */
  byTagTruncated?: boolean;
  byMember: OrgFeedbackMemberCount[];
  membership: {
    /** Size of the union the report scoped on. */
    memberCount: number;
    /** In the org's ACL, but authoring no org-stamped content. */
    aclOnly: OrgFeedbackMember[];
    /** Authoring org-stamped content, but holding no ACL row. */
    stampOnly: OrgFeedbackMember[];
  };
}

/**
 * One row behind a report cell, as the drill-down returns it.
 *
 * METADATA ONLY, by rule: no feedback text and no `promptMeta`. Verbatim stays reachable only
 * through GET /api/feedback/:id/read, whose CASL check grants it to the reporter or a platform
 * admin - an org owner or manager is neither, and widening that grant is exactly the escalation
 * this report is built to avoid. Anything added here is visible to every org administrator, so
 * the mapper that fills it is an explicit field list rather than a document spread.
 */
export interface OrgFeedbackItem {
  id: string;
  createdAt: string;
  userId: string;
  username: string;
  subject: FeedbackSubject;
  status: FeedbackStatus;
  type?: FeedbackType;
  tags: string[];
  sessionId?: string;
  questId?: string;
  /** Tells "text expired under the 90-day TTL" apart from "this report never had text". */
  contentStored: boolean;
}

/** GET /api/organizations/:id/feedback-report/items - one page of `OrgFeedbackItem`. */
export interface OrgFeedbackItemPage {
  items: OrgFeedbackItem[];
  /** Rows matching the whole window, not just this page - the drill-down paginates. */
  total: number;
  limit: number;
  offset: number;
}
/** One rollup dimension: its top keys by count, and whether keys were dropped to get there. */
export interface FeedbackRollupDimension {
  buckets: FeedbackRollupBucket[];
  truncated: boolean;
}

/**
 * GET /api/feedback/rollup response. Every bucket value is a count over the matched set; nothing
 * here carries report text, an email, or a display name.
 */
export interface FeedbackRollupResponse {
  /** Echoed back as the normalized UTC bounds actually queried, not the raw query strings. */
  from: string;
  to: string;
  total: number;
  topN: number;
  textRetentionDays: number;
  /**
   * Whether the matched reports still have their free text, derived per document from
   * `contentStored` and the retention cutoff. A report that never stored text is in neither arm,
   * since "never had text" and "text expired" are different facts (see IFeedback.contentStored).
   */
  textAvailability: { stored: number; expired: number };
  buckets: {
    sessionId: FeedbackRollupDimension;
    questId: FeedbackRollupDimension;
    subject: FeedbackRollupDimension;
    status: FeedbackRollupDimension;
    tags: FeedbackRollupDimension;
  };
}
