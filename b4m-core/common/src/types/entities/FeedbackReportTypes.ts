import { z } from 'zod';
import { sanitizeFeedbackPagePath } from './FeedbackTypes';

/** One-tap reasons offered when a user files a Bug report. */
export const FEEDBACK_BUG_REASONS = [
  'wrong_answer',
  'no_response',
  'error_shown',
  'ui_broken',
  'slow',
  'other',
] as const;
export type FeedbackBugReason = (typeof FEEDBACK_BUG_REASONS)[number];

export const FEEDBACK_BUG_REASON_LABELS: Record<FeedbackBugReason, string> = {
  wrong_answer: 'Wrong answer',
  no_response: "Didn't respond",
  error_shown: 'Error shown',
  ui_broken: 'UI broken',
  slow: 'Slow',
  other: 'Other',
};

export const FeedbackBugReasonSchema = z.enum(FEEDBACK_BUG_REASONS);

/** Ceilings for the client diagnostics buffer. It rides on a permanent row, so every part is capped. */
export const FEEDBACK_DIAGNOSTICS_LIMITS = {
  maxEntries: 30,
  method: 10,
  route: 200,
  requestId: 100,
  message: 200,
  timestampMs: 8_640_000_000_000_000,
} as const;

export const FEEDBACK_DIAGNOSTIC_KINDS = [
  'console_error',
  'unhandled_rejection',
  'failed_request',
  /** An error the desktop app showed; carries the request fields too when an API call caused it. */
  'app_error',
  /** A labelled fact, not a problem: `message` is `key: value`. */
  'context',
] as const;
export type FeedbackDiagnosticKind = (typeof FEEDBACK_DIAGNOSTIC_KINDS)[number];

const ID_PATH_SEGMENT =
  /^(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+|(?=.*\d)[A-Za-z0-9_-]{20,})$/i;

/** `/api/sessions/65f...c1/quests?x=1` -> `/api/sessions/:redacted/quests`. Same placeholder as sanitizeFeedbackPagePath. */
export function toRouteTemplate(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url, 'http://placeholder.invalid').pathname;
  } catch {
    pathname = url.split(/[?#]/, 1)[0] ?? '';
  }
  return pathname
    .split('/')
    .map(segment => (ID_PATH_SEGMENT.test(segment) ? ':redacted' : segment))
    .join('/')
    .slice(0, FEEDBACK_DIAGNOSTICS_LIMITS.route);
}

/**
 * One captured client problem. Deliberately has no body or query-string fields: a failed request is
 * identified by method, route template, status and request id alone, so nothing a user typed or a
 * server returned can ride along. `message` is for every other kind.
 */
export const FeedbackDiagnosticEntrySchema = z.object({
  kind: z.enum(FEEDBACK_DIAGNOSTIC_KINDS),
  /** Epoch milliseconds. */
  at: z.number().int().min(0).max(FEEDBACK_DIAGNOSTICS_LIMITS.timestampMs),
  method: z.string().trim().toUpperCase().min(1).max(FEEDBACK_DIAGNOSTICS_LIMITS.method).optional(),
  route: z
    .string()
    .transform(sanitizeFeedbackPagePath)
    .pipe(z.string().min(1).max(FEEDBACK_DIAGNOSTICS_LIMITS.route))
    .optional(),
  status: z.number().int().min(0).max(999).optional(),
  requestId: z.string().trim().min(1).max(FEEDBACK_DIAGNOSTICS_LIMITS.requestId).optional(),
  // Clipped rather than rejected: a long console message is still worth its first 200 characters.
  message: z
    .string()
    .transform(value => value.slice(0, FEEDBACK_DIAGNOSTICS_LIMITS.message))
    .optional(),
});
export type FeedbackDiagnosticEntry = z.infer<typeof FeedbackDiagnosticEntrySchema>;
export type FeedbackDiagnosticEntryInput = z.input<typeof FeedbackDiagnosticEntrySchema>;

/**
 * Request-side parse of the diagnostics buffer. Keeps the newest `maxEntries` and drops an invalid
 * entry on its own, so one malformed record costs itself and never the report.
 */
export function parseFeedbackDiagnostics(input: unknown): FeedbackDiagnosticEntry[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const entries = input.slice(-FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries).flatMap(raw => {
    const parsed = FeedbackDiagnosticEntrySchema.safeParse(raw);
    return parsed.success ? [parsed.data] : [];
  });
  return entries.length > 0 ? entries : undefined;
}

export const FEEDBACK_TURN_STATE_LIMITS = { clientId: 100, finishReason: 50, errorText: 300, retryCount: 100 } as const;

/**
 * What the client knows about a reply the server has no record of: an optimistic or failed turn.
 * Untrusted and diagnostic only; it is never a key anything authorizes on.
 */
export const FeedbackTurnStateSchema = z.object({
  clientId: z.string().trim().min(1).max(FEEDBACK_TURN_STATE_LIMITS.clientId),
  finishReason: z.string().max(FEEDBACK_TURN_STATE_LIMITS.finishReason).optional(),
  errorText: z.string().max(FEEDBACK_TURN_STATE_LIMITS.errorText).optional(),
  timedOut: z.boolean().optional(),
  retryCount: z.number().int().min(0).max(FEEDBACK_TURN_STATE_LIMITS.retryCount).optional(),
});
export type FeedbackTurnState = z.infer<typeof FeedbackTurnStateSchema>;

/** Safe-parse helper: an invalid value is dropped rather than failing the report. */
export function parseFeedbackTurnState(input: unknown): FeedbackTurnState | undefined {
  const parsed = FeedbackTurnStateSchema.safeParse(input);
  return parsed.success ? parsed.data : undefined;
}

/**
 * A Bug report must say what went wrong, either with a one-tap reason or in words. Shared so the
 * modal's submit gate and any server check cannot disagree.
 */
export function hasBugReportDetail(report: { reason?: FeedbackBugReason; content: string }): boolean {
  return report.reason !== undefined || report.content.trim().length > 0;
}
