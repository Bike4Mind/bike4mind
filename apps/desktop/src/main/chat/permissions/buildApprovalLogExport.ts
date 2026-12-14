import type { ApprovalLogExportOptions, ApprovalLogExportRange } from '@shared/approvalLogExport';
import type { ChatApprovalMode } from '@shared/chat';
import { redact } from '../../../shared/redact';
import type { ApprovalReasonCode } from './approvalReasons';
import type { ApprovalLogEntry } from './ApprovalLog';

/**
 * One line of the export. Built field by field from the log entry, never by spreading it, so a
 * field that is not named here (including one added to ApprovalLogEntry later) cannot leak.
 * Never exported, on purpose: sessionId, project, mcpHints, judgeShadow, judge, sandboxRoute,
 * inputChars, inputTruncated, approval.decidedBy / askedBecause / coveredParts.
 */
export type ApprovalLogExportRecord = {
  ts: string;
  /** Absent for an entry logged before versions were stamped. */
  appVersion?: string;
  mode?: ChatApprovalMode;
  tool: string;
  reasonCodes: ApprovalReasonCode[];
  asked: boolean;
  outcome: ApprovalLogEntry['approval']['outcome'];
  patterns: string[];
  /** Opt-in only. */
  sessionTitle?: string;
  /** Opt-in only. */
  input?: string;
};

export type ApprovalLogExport = {
  records: ApprovalLogExportRecord[];
  /** The records as JSON lines, exactly what the saved file holds. */
  text: string;
  /** How many records carry a chat title; always 0 with the opt-in off. */
  chatsNamed: number;
};

const RANGE_MS: Record<Exclude<ApprovalLogExportRange, 'all'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

function withinRange(entry: ApprovalLogEntry, range: ApprovalLogExportRange, asOf: number): boolean {
  const at = Date.parse(entry.ts);
  // An unparseable time cannot be placed in a range, so it is left out rather than guessed at.
  if (!Number.isFinite(at)) return false;
  // asOf caps every range, so a save built after the preview cannot add calls the user never saw.
  if (at > asOf) return false;
  return range === 'all' || at >= asOf - RANGE_MS[range];
}

function toRecord(entry: ApprovalLogEntry, includeDetails: boolean): ApprovalLogExportRecord {
  const reasonCodes = [...new Set([...(entry.askedFor ?? []), ...(entry.reasonCodes ?? [])])];
  const record: ApprovalLogExportRecord = {
    ts: entry.ts,
    ...(entry.appVersion ? { appVersion: entry.appVersion } : {}),
    ...(entry.mode ? { mode: entry.mode } : {}),
    tool: entry.tool,
    reasonCodes,
    asked: entry.approval.asked,
    outcome: entry.approval.outcome,
    // Redacted again: the log was scrubbed at write time, but a pattern written by an older build may not have been.
    patterns: (entry.patterns ?? []).map(pattern => redact(pattern)),
  };
  if (!includeDetails) return record;
  if (entry.sessionTitle) record.sessionTitle = redact(entry.sessionTitle);
  record.input = redact(entry.input);
  return record;
}

/**
 * The export the dialog previews and the save writes: both call this, so they cannot differ.
 * Pure; `options.asOf` is the instant the date range counts back from.
 */
export function buildApprovalLogExport(
  entries: readonly ApprovalLogEntry[],
  options: ApprovalLogExportOptions
): ApprovalLogExport {
  const selected = entries
    .filter(entry => withinRange(entry, options.range, options.asOf))
    .filter(entry => !options.onlyAsked || entry.approval.asked === true)
    .filter(entry => !options.sessionId || entry.sessionId === options.sessionId);
  const records = selected.map(entry => toRecord(entry, options.includeDetails));
  // The session id only counts distinct chats here; it is never written to the export.
  const namedChats = new Set(
    options.includeDetails ? selected.filter(entry => entry.sessionTitle).map(entry => entry.sessionId) : []
  );
  return {
    records,
    text: records.map(record => `${JSON.stringify(record)}\n`).join(''),
    chatsNamed: namedChats.size,
  };
}
