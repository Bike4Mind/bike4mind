import { z } from 'zod';

/*
 * The approval journal: which approval cards a conversation has open, kept on disk beside it
 * (SessionStore's `.approval-journal` folder) so a host that stops while a card waits can say so
 * when it starts again. ApprovalGate writes it; the startup sweep (host/recovery/startupSweep)
 * reads what a stopped host left behind and turns it into notices.
 *
 * Append-only JSON Lines: a card opening appends one line, settling appends another, and the
 * file is deleted once the conversation has no card open. A host that stops mid-append leaves at
 * most one torn last line, which the reader counts rather than throws on.
 */

const openedLineSchema = z.strictObject({
  opened: z.string().min(1),
  /** The tool the card asked about, as the model named it. */
  tool: z.string(),
  /** A question card (ask_user and the like) rather than a permission to run something. */
  question: z.boolean(),
  at: z.string(),
});

const settledLineSchema = z.strictObject({ settled: z.string().min(1) });

const journalLineSchema = z.union([openedLineSchema, settledLineSchema]);

/** A card the journal says was open. */
export type JournaledApproval = {
  approvalId: string;
  tool: string;
  question: boolean;
  openedAt: string;
};

/** What a journal says: the cards still open, and how many lines could not be read. */
export type ApprovalJournalReading = {
  open: JournaledApproval[];
  unreadable: number;
};

export function openedLine(entry: JournaledApproval): string {
  return `${JSON.stringify({ opened: entry.approvalId, tool: entry.tool, question: entry.question, at: entry.openedAt })}\n`;
}

export function settledLine(approvalId: string): string {
  return `${JSON.stringify({ settled: approvalId })}\n`;
}

/** Never throws: a line that is not valid JSON, or not a journal line, is counted as unreadable. */
export function readApprovalJournal(text: string): ApprovalJournalReading {
  const open = new Map<string, JournaledApproval>();
  let unreadable = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      unreadable += 1;
      continue;
    }
    const entry = journalLineSchema.safeParse(parsed);
    if (!entry.success) {
      unreadable += 1;
      continue;
    }
    if ('opened' in entry.data) {
      const { opened, tool, question, at } = entry.data;
      open.set(opened, { approvalId: opened, tool, question, openedAt: at });
    } else {
      open.delete(entry.data.settled);
    }
  }
  return { open: [...open.values()], unreadable };
}

/** Where ApprovalGate keeps each conversation's journal. See SessionStore. */
export interface ApprovalJournalStore {
  appendApprovalJournal(sessionId: string, lines: string): Promise<void>;
  deleteApprovalJournal(sessionId: string): Promise<void>;
}
