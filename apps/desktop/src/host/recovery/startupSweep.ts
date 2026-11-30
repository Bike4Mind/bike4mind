import { createHash } from 'node:crypto';
import { isResumableStop, type ChatMessage, type ChatSession } from '@shared/chat';
import { settleInterruptedWork, settleMarkedTurn } from '../../main/chat/interruptedWork';
import type { RecoveryScope } from '../../main/chat/SessionStore';
import { type ApprovalJournalReading, readApprovalJournal } from '../../main/chat/tools/approvalJournal';
import { readTurnMarker } from '../../main/chat/turnMarkers';

/*
 * What a host that stopped mid-work left behind, settled before anything in this run reads the
 * session folder (SessionStore runs this once per scope directory; HostRuntime wires it):
 *
 * - a turn in flight (from its turn marker, see turnMarkers; for a session with no marker, from
 *   what its transcript ends with) gets a reply marked "Interrupted: the host stopped", which
 *   offers Continue;
 * - a tool call left running or waiting fails, saying the host stopped before it finished;
 * - a worker task left running or queued is blocked as one whose turn ended without a result;
 * - each approval card left open in the journal becomes a notice naming its tool, and a journal
 *   line that cannot be read becomes one notice saying so.
 *
 * Only sessions with a turn marker or a journal, or that the summary index says have work in
 * flight, are opened.
 * A clean session is never read or written. Every notice has an id derived from what it reports,
 * so a sweep that stops partway and runs again adds nothing twice.
 */

export type StartupSweepReport = {
  /** Sessions rewritten. */
  settled: number;
  /** Notices added for approval cards the host stopped under. */
  notices: number;
  /**
   * Worker tasks blocked because the host stopped under them. Their parents never heard, since
   * the report a live run sends is held in memory; HostRuntime has ChatService.reportRecoveredAgents
   * send it once this run is serving.
   */
  blockedTasks: string[];
};

export type StartupSweepOptions = {
  logger: { warn(message: string): void };
  now?: () => Date;
};

export async function startupSweep(scope: RecoveryScope, options: StartupSweepOptions): Promise<StartupSweepReport> {
  const { logger, now = () => new Date() } = options;
  const [inFlight, journaled, markers] = await Promise.all([
    scope.sessionsWithInterruptedWork(),
    scope.sessionsWithApprovalJournal(),
    scope.turnMarkers(),
  ]);
  const journaledIds = new Set(journaled);
  const report: StartupSweepReport = { settled: 0, notices: 0, blockedTasks: [] };
  const at = now().toISOString();
  for (const id of new Set([...markers.keys(), ...inFlight, ...journaled])) {
    try {
      const outcome = await sweepSession(scope, id, journaledIds.has(id), markers.get(id), at);
      if (outcome.written) report.settled += 1;
      report.notices += outcome.notices;
      if (outcome.blockedTask) report.blockedTasks.push(id);
    } catch (error) {
      // Left as it is, journal included, and tried again on the next start.
      logger.warn(`RECOVERY: could not settle session ${id}: ${String(error)}`);
    }
  }
  if (report.settled > 0 || report.notices > 0) {
    logger.warn(
      `RECOVERY: settled ${report.settled} session(s) the host stopped under, with ${report.notices} notice(s)`
    );
  }
  return report;
}

async function sweepSession(
  scope: RecoveryScope,
  id: string,
  hasJournal: boolean,
  /** The turn marker's text; null for a marker write that never finished, undefined for none. */
  marker: string | null | undefined,
  at: string
): Promise<{ written: boolean; notices: number; blockedTask: boolean }> {
  const journal = hasJournal ? await scope.readApprovalJournal(id) : null;
  const session = await scope.read(id);
  if (!session) {
    // The conversation is gone, so there is nowhere to say anything.
    if (journal !== null) await scope.deleteApprovalJournal(id);
    if (marker !== undefined) await scope.deleteTurnMarker(id);
    return { written: false, notices: 0, blockedTask: false };
  }

  const notices =
    journal === null
      ? []
      : journalNotices(readApprovalJournal(journal), journal, at).filter(notice => !has(session, notice.id));
  const noticed: ChatSession =
    notices.length > 0 ? { ...session, messages: withNotices(session.messages, notices) } : session;
  const turn =
    marker === undefined
      ? settleInterruptedWork(noticed, at)
      : settleMarkedTurn(
          noticed,
          marker === null ? null : readTurnMarker(marker),
          unreadableMarkerReplyId(session),
          at
        );
  const settled = turn ?? (notices.length > 0 ? noticed : null);
  if (settled) await scope.write(settled);
  // Only once what they reported is stored: a stop before this leaves them for the next sweep,
  // which finds its notices and reply already there.
  if (journal !== null) await scope.deleteApprovalJournal(id);
  if (marker !== undefined) await scope.deleteTurnMarker(id);
  const blockedTask = settled !== null && settled.workerTask?.state !== session.workerTask?.state;
  return { written: settled !== null, notices: notices.length, blockedTask };
}

/**
 * A reply that offers Continue must stay last (see isResumableStop): notices go before one that
 * is already there, and settleInterruptedWork appends a new one after them.
 */
function withNotices(messages: ChatMessage[], notices: ChatMessage[]): ChatMessage[] {
  const last = messages.at(-1);
  if (last?.role === 'assistant' && isResumableStop(last.stopReason)) {
    return [...messages.slice(0, -1), ...notices, last];
  }
  return [...messages, ...notices];
}

/**
 * The id for a reply whose marker could not be read: after the message the conversation ended on,
 * as the fallback names one after the prompt, so each interrupted turn gets its own.
 */
function unreadableMarkerReplyId(session: ChatSession): string {
  return `host-stopped-${session.messages.at(-1)?.id ?? session.id}`;
}

function has(session: ChatSession, messageId: string): boolean {
  return session.messages.some(message => message.id === messageId);
}

function journalNotices(reading: ApprovalJournalReading, text: string, at: string): ChatMessage[] {
  // A torn line may be the one that settled a card, so with one present no card is known not to have run.
  const certain = reading.unreadable === 0;
  const notices = reading.open.map(({ approvalId, tool, question }) => {
    const named = tool ? `\`${tool}\`` : 'a tool';
    const display = question
      ? `The host stopped while ${named} was waiting for your answer, so ${certain ? 'it was never answered' : 'it may not have been answered'}.`
      : `The host stopped while ${named} was waiting for your approval, so ${certain ? 'it did not run' : 'it may not have run'}.`;
    const content = question
      ? `[The host stopped while ${named} was waiting for the user's answer. ${certain ? 'It was never answered' : 'It may not have been answered'}.]`
      : `[The host stopped while ${named} was waiting for the user's approval. ${certain ? 'It did not run' : 'It may not have run'}.]`;
    return notice(`host-stopped-approval-${approvalId}`, at, display, content);
  });
  if (reading.unreadable > 0) {
    // Named by the text, so the same unreadable journal yields the same notice on a second sweep.
    const digest = createHash('sha256').update(text).digest('hex').slice(0, 16);
    notices.push(
      notice(
        `host-stopped-journal-${digest}`,
        at,
        'The host stopped, and part of its record of what was waiting for your approval could not be read.',
        '[The host stopped, and part of its record of approvals waiting on the user could not be read.]'
      )
    );
  }
  return notices;
}

function notice(id: string, at: string, display: string, content: string): ChatMessage {
  return { id, role: 'user', system: true, hostStopped: true, content, display, createdAt: at };
}
