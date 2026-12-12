import { sandboxDenialRecord, normalizeCommand } from './sandboxDenialRecord';
import type { DenialWatch, FinishOptions, SandboxDenial } from './sandboxDenials';
import { createHash } from 'node:crypto';
import { dirname, relative } from 'node:path';
import {
  isHarmlessDenial,
  looksLikeSandboxFailure,
  sandboxExitedZeroNote,
  sandboxFailureNote,
  UNKNOWN_DENIALS_NOTE,
  withTilde,
} from './sandboxRouting';

/**
 * Used only when no marker can be sent (see sandboxDenials.ts): reports normally arrive before the exit does, and
 * output that reads like a denial waits longer for one.
 */
const DENIAL_SETTLE_MS = 25;
const DENIAL_EXPECTED_MS = 250;

export type RunIdentity = {
  chatId: string | undefined;
  command: string;
  cwd: string;
  /** The shared folders, so logged paths inside them are relative. */
  roots?: readonly string[];
};

/** A successful run does not wait; a failed one waits for the marker that says its reports are in. */
export function denialWait(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  onLate?: (denial: SandboxDenial) => void
): FinishOptions {
  // A run that worked does not wait, but a refusal reported after it (a swallowed failure) is still recorded.
  if (outcome.exitCode === 0) return { waitMs: 0, onLate };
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
  /** Of `denialCount`, the writes to tool state or cache files, which do not stop a command. */
  harmlessDenialCount: number | null;
  /** Folders holding the denied paths, home as `~`, at most MAX_LOGGED_FOLDERS. */
  denialFolders: string[];
  /** Milliseconds from start to exit, before waiting for the sandbox's reports. */
  durationMs: number;
  /** The call carried `unsandboxed: true` and it was ignored, because no earlier run of it was refused. */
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

/** The refusal Desktop records for a run whose denials it could not observe, so the next flagged retry is honored. */
const UNOBSERVED: SandboxDenial = { operation: 'unobserved', target: '' };

/**
 * Where a denial landed, for the log: home as `~`, a path in a shared folder relative to it (`./sub`), anything else
 * only its first two path segments. Denials without a path name none.
 */
export function denialFolders(
  denials: readonly SandboxDenial[],
  home?: string,
  roots: readonly string[] = []
): string[] {
  const folders = denials.flatMap(({ target }) => {
    if (!target.startsWith('/')) return [];
    const folder = dirname(target);
    const root = roots.find(candidate => folder === candidate || folder.startsWith(`${candidate}/`));
    if (root) return [relative(root, folder) ? `./${relative(root, folder)}` : '.'];
    const tilded = withTilde(folder, home);
    if (tilded.startsWith('~')) return [tilded];
    return [`/${folder.split('/').filter(Boolean).slice(0, 2).join('/')}`];
  });
  return [...new Set(folders)].slice(0, MAX_LOGGED_FOLDERS);
}

/**
 * A run is recorded for the chat (the try-first check reads it) when the sandbox really denied something in it, at any
 * exit status, or when its denials could not be observed; a refusal of only tool state or cache files is not. One
 * reported after the result is recorded too and goes into the chat's next tool result. The result's note counts and
 * names the refusals, and says what to do next.
 */
export async function sandboxRunResult(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  watch: DenialWatch | null,
  { chatId, command, cwd, roots }: RunIdentity
): Promise<SandboxRunResult> {
  const onLate =
    chatId === undefined
      ? undefined
      : (denial: SandboxDenial) => {
          if (!isHarmlessDenial(denial)) sandboxDenialRecord.recordLate(chatId, command, cwd, denial);
        };
  const denials = watch ? await watch.finish(denialWait(outcome, onLate)) : null;
  const blocking = denials ? denials.filter(denial => !isHarmlessDenial(denial)) : null;
  if (chatId !== undefined) {
    // Any exit status: a command that swallows a refused write still exits 0. A run whose denials cannot be observed
    // counts too, since without the signal there is nothing else to decide a retry on.
    if (blocking === null) sandboxDenialRecord.record(chatId, command, cwd, [UNOBSERVED]);
    else sandboxDenialRecord.record(chatId, command, cwd, blocking);
  }
  const unknownNote =
    denials === null && outcome.exitCode !== 0 && !looksLikeSandboxFailure(outcome) ? UNKNOWN_DENIALS_NOTE : null;
  return {
    note: sandboxExitedZeroNote(outcome, denials) ?? sandboxFailureNote(outcome, denials) ?? unknownNote,
    exitCode: outcome.exitCode,
    denialCount: denials ? denials.length : null,
    blockingDenialCount: blocking ? blocking.length : null,
    harmlessDenialCount: denials && blocking ? denials.length - blocking.length : null,
    denialFolders: denials ? denialFolders(denials, undefined, roots) : [],
    keyHash: tryFirstKeyHash(command, cwd),
  };
}

export async function sandboxRunNote(
  outcome: { exitCode: number | null; stdout: string; stderr: string },
  watch: DenialWatch | null,
  identity: RunIdentity
): Promise<string | null> {
  return (await sandboxRunResult(outcome, watch, identity)).note;
}
