import type { FeedbackBugReason, FeedbackType } from '@bike4mind/common';

export type FeedbackSubmitResult = { ok: true; warning?: string } | { ok: false; error: string };

/** Where an error was shown. A fixed list, so the label can never carry a chat title. */
export const REPORTED_ERROR_SOURCES = [
  'add folder',
  'delete chat',
  'new session',
  'open chat',
  'send',
  'side chat',
  'sign-in',
  'spawn',
  'update',
] as const;
export type ReportedErrorSource = (typeof REPORTED_ERROR_SOURCES)[number];

/** An error the user was shown. `message` is that text without any chat title around it. */
export interface ReportedError {
  kind: 'app_error';
  message: string;
  source: ReportedErrorSource;
}

/** What the diagnostics of one report are about. */
export interface DiagnosticsRequest {
  sessionId?: string;
  /** The open chat's model, used only when main does not list the chat itself (one on another host). */
  model?: string;
  reportedError?: ReportedError;
}

/** The report types the account menu offers; a thumb needs a reply to rate. */
export type DesktopFeedbackType = FeedbackType.BUG | FeedbackType.FEEDBACK;

export interface FeedbackSubmission extends DiagnosticsRequest {
  content: string;
  type: DesktopFeedbackType;
  bugReason?: FeedbackBugReason;
  /** Main attaches the entries it last previewed for this window; they never come from the renderer. */
  includeDiagnostics: boolean;
}
