import type { SandboxDenial } from './sandboxDenials';

/**
 * Per chat, which sandboxed commands the macOS sandbox really denied, from its own reports (sandboxDenials.ts),
 * and the notes owed for reports that arrived after their command's result was returned. Kept in memory only:
 * it answers "was this just denied", not "was this ever denied".
 */

/** How long a recorded denial counts as recent. */
export const RECENT_DENIAL_MS = 30 * 60_000;
/** Runs kept per chat; one run is one entry however many denials it had. */
const MAX_RUNS_PER_CHAT = 50;
const MAX_DENIALS_PER_RUN = 50;
/** A late denial joins the same command's latest run when that run was recorded this recently. */
const LATE_JOIN_MS = 60_000;
const MAX_LATE_NOTES = 10;
const MAX_CHATS = 100;

/**
 * What makes two runs "the same command": the text with line endings unified and trailing blanks dropped from the
 * whole and from each line. Nothing inside a line is touched, so a reworded or reordered command is a different one.
 */
export function normalizeCommand(command: string): string {
  return command
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .trim();
}

type Entry = { command: string; cwd: string; denials: SandboxDenial[]; at: number };
type Chat = { runs: Entry[]; lateNotes: string[] };

export class SandboxDenialRecord {
  private readonly chats = new Map<string, Chat>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records one run of `command` in `cwd` that the sandbox denied something in (one entry, however many denials). */
  record(chatId: string, command: string, cwd: string, denials: readonly SandboxDenial[]): void {
    if (denials.length === 0) return;
    const chat = this.chat(chatId);
    chat.runs.push({
      command: normalizeCommand(command),
      cwd,
      denials: denials.slice(0, MAX_DENIALS_PER_RUN),
      at: this.now(),
    });
    chat.runs.splice(0, Math.max(0, chat.runs.length - MAX_RUNS_PER_CHAT));
  }

  /**
   * Records a denial reported after `command`'s result was returned, and owes the chat a note about it. It joins the
   * latest run of the same command when that was just recorded, else it is a run of its own.
   */
  recordLate(chatId: string, command: string, cwd: string, denial: SandboxDenial): void {
    const chat = this.chat(chatId);
    const key = normalizeCommand(command);
    const now = this.now();
    const latest = chat.runs.findLast(run => run.command === key && run.cwd === cwd);
    if (latest && now - latest.at <= LATE_JOIN_MS) {
      if (latest.denials.length < MAX_DENIALS_PER_RUN) latest.denials.push(denial);
    } else {
      this.record(chatId, command, cwd, [denial]);
    }
    if (chat.lateNotes.length < MAX_LATE_NOTES) chat.lateNotes.push(lateNote(command, denial));
  }

  /** The notes owed to the chat's next tool result, or null; taking them clears them. */
  takeLateNotes(chatId: string): string | null {
    const chat = this.chats.get(chatId);
    if (!chat || chat.lateNotes.length === 0) return null;
    const notes = chat.lateNotes.splice(0);
    return notes.join('\n');
  }

  /** Whether the sandbox denied `command` in `cwd` in this chat within RECENT_DENIAL_MS. */
  wasDeniedRecently(chatId: string, command: string, cwd: string): boolean {
    const since = this.now() - RECENT_DENIAL_MS;
    const key = normalizeCommand(command);
    return (this.chats.get(chatId)?.runs ?? []).some(run => run.command === key && run.cwd === cwd && run.at >= since);
  }

  private chat(chatId: string): Chat {
    const existing = this.chats.get(chatId);
    // Re-inserted so the map's order is least recently used first.
    if (existing) this.chats.delete(chatId);
    const chat = existing ?? { runs: [], lateNotes: [] };
    this.chats.set(chatId, chat);
    if (this.chats.size > MAX_CHATS) this.chats.delete(this.chats.keys().next().value as string);
    return chat;
  }
}

/** The note stays one short line however long or multi-line the command was. */
const MAX_NOTE_COMMAND = 120;

function lateNote(command: string, denial: SandboxDenial): string {
  const oneLine = command.replace(/\s+/g, ' ').trim();
  const shown = oneLine.length > MAX_NOTE_COMMAND ? `${oneLine.slice(0, MAX_NOTE_COMMAND)}...` : oneLine;
  const what = `${denial.operation}${denial.target ? ` ${denial.target}` : ''}`;
  return `Sandbox note: the macOS sandbox also denied the earlier command \`${shown}\` (${what}), reported after its result was returned.`;
}

/** The app's one record, shared by the shell tools that write it and the chat loop that delivers its notes. */
export const sandboxDenialRecord = new SandboxDenialRecord();

export function wasDeniedRecently(chatId: string, command: string, cwd: string): boolean {
  return sandboxDenialRecord.wasDeniedRecently(chatId, command, cwd);
}

/** `text` with the chat's owed late-denial notes appended, which are then cleared. */
export function withLateDenialNotes(chatId: string, text: string): string {
  const notes = sandboxDenialRecord.takeLateNotes(chatId);
  return notes ? `${text}\n\n${notes}` : text;
}
