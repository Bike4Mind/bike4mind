import { sandboxDenialRecord, normalizeCommand } from './sandboxDenialRecord';
import type { DenialWatch, FinishOptions, SandboxDenial } from './sandboxDenials';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import {
  isHarmlessDenial,
  looksLikeSandboxFailure,
  sandboxExitedZeroNote,
  sandboxFailureNote,
  withTilde,
} from './sandboxRouting';

/**
 * Used only when no marker can be sent (see sandboxDenials.ts): reports normally arrive before the exit does, and
 * output that reads like a denial waits longer for one.
 */
const DENIAL_SETTLE_MS = 25;
const DENIAL_EXPECTED_MS = 250;

export type RunIdentity = { chatId: string | undefined; command: string; cwd: string };

/** A successful run does not wait; a failed one waits for the marker that says its reports are in. */
export function denialWait(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  onLate?: (denial: SandboxDenial) => void
): FinishOptions {
  if (outcome.exitCode === 0) return { waitMs: 0 };
  const fallback = looksLikeSandboxFailure(outcome)
    ? { waitMs: DENIAL_EXPECTED_MS, untilDenial: true }
    : { waitMs: DENIAL_SETTLE_MS };
  return { ...fallback, untilMarker: true, onLate };
}

/** The facts the approval log keeps about a sandboxed run. */
export type SandboxRunReport = {
  /** Null when the process had no exit code (killed by a signal or timed out). */
  exitCode: number | null;
  /** Null when the denials are unknown (the stream stopped, or no watch). */
  denialCount: number | null;
  /** Of `denialCount`, the ones that are not writes to tool state or cache files (the ones a retry may be honored for). */
  blockingDenialCount: number | null;
  /** Folders holding the denied paths, home as `~`, at most MAX_LOGGED_FOLDERS. */
  denialFolders: string[];
  /** Milliseconds from start to exit, before waiting for the sandbox's reports. */
  durationMs: number;
  /** The call carried `unsandboxed: true` and ran here anyway, because no earlier run of it was refused. */
  unsandboxedRequested: boolean;
  /** Hash of the try-first key (folder and normalized command), so a retry can be matched with no more command text. */
  keyHash: string;
};

/** The first 16 hex digits of a SHA-256 of the try-first key; stable across runs and chats. */
export function tryFirstKeyHash(command: string, cwd: string): string {
  return createHash('sha256')
    .update(`${cwd}\0${normalizeCommand(command)}`)
    .digest('hex')
    .slice(0, 16);
}

/** What a sandboxed run came to: the note for its result, and its report. */
export type SandboxRunResult = Omit<SandboxRunReport, 'durationMs' | 'unsandboxedRequested'> & { note: string | null };

const MAX_LOGGED_FOLDERS = 5;

/** The folder a denial names: its path's parent, with home as `~`; denials without a path name none. */
export function denialFolders(denials: readonly SandboxDenial[], home?: string): string[] {
  const folders = denials.flatMap(({ target }) => (target.startsWith('/') ? [withTilde(dirname(target), home)] : []));
  return [...new Set(folders)].slice(0, MAX_LOGGED_FOLDERS);
}

/**
 * Real denials of a failed run are recorded for the chat (the try-first check reads them); one reported after the
 * result goes into the chat's next tool result. A run that exited 0 is not recorded, since a command that worked
 * gives no reason to leave the sandbox, but its refusals are counted and named in the result.
 */
export async function sandboxRunResult(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  watch: DenialWatch | null,
  { chatId, command, cwd }: RunIdentity
): Promise<SandboxRunResult> {
  const onLate =
    chatId === undefined
      ? undefined
      : (denial: SandboxDenial) => {
          if (!isHarmlessDenial(denial)) sandboxDenialRecord.recordLate(chatId, command, cwd, denial);
        };
  const denials = watch ? await watch.finish(denialWait(outcome, onLate)) : null;
  if (chatId !== undefined && denials && outcome.exitCode !== 0) {
    sandboxDenialRecord.record(
      chatId,
      command,
      cwd,
      denials.filter(denial => !isHarmlessDenial(denial))
    );
  }
  return {
    note: sandboxExitedZeroNote(outcome, denials) ?? sandboxFailureNote(outcome, denials),
    exitCode: outcome.exitCode,
    denialCount: denials ? denials.length : null,
    blockingDenialCount: denials ? denials.filter(denial => !isHarmlessDenial(denial)).length : null,
    keyHash: tryFirstKeyHash(command, cwd),
    denialFolders: denials ? denialFolders(denials) : [],
  };
}

export async function sandboxRunNote(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  watch: DenialWatch | null,
  identity: RunIdentity
): Promise<string | null> {
  return (await sandboxRunResult(outcome, watch, identity)).note;
}
