import { z } from 'zod';

export const APPROVAL_LOG_EXPORT_RANGES = ['24h', '7d', '30d', 'all'] as const;
export type ApprovalLogExportRange = (typeof APPROVAL_LOG_EXPORT_RANGES)[number];

/** What the export dialog asks for; main parses it again because it arrives over IPC. */
export const approvalLogExportOptionsSchema = z.object({
  range: z.enum(APPROVAL_LOG_EXPORT_RANGES),
  /** Keep only decisions where a card was shown. */
  onlyAsked: z.boolean(),
  /** Opt-in: add the chat title and the command text to each record. */
  includeDetails: z.boolean(),
  /** Keep only this chat's decisions. Used for filtering and never exported. */
  sessionId: z.string().min(1).max(200).optional(),
  /** The instant the date range counts back from (ms since epoch); a save reuses the preview's so both cover the same entries. */
  asOf: z.number().int().nonnegative(),
});
export type ApprovalLogExportOptions = z.infer<typeof approvalLogExportOptionsSchema>;

export type ApprovalLogExportPreview =
  { ok: true; text: string; callCount: number; chatsNamed: number } | { ok: false; error: 'unreadable' | 'invalid' };

export type ApprovalLogExportSaveResult =
  { ok: true; saved: boolean } | { ok: false; error: 'unreadable' | 'invalid' | 'save-failed' };
