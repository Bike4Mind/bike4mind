import type { ShellCommand, ShellScan } from '../tools/shellScan';
import type { Effect } from './decide';

/**
 * Where a command the app cannot fully read is held: on the sub-command that is unread, or on the
 * call as a whole. Part of the decision prototype; imported by nothing in the live pipeline. The
 * rules, and why each shape is held where it is, are in apps/desktop/docs/approval-decision-design.md
 * section 12.
 */

/** Which of the two per-part codes stop a mode for this call. */
export interface UnreadStops {
  unfollowable: boolean;
  gitUnlisted: boolean;
}

/** Builtins that run their words in the calling shell, so what they do reaches every later sub-command. */
const RUNS_IN_SHELL: ReadonlySet<string> = new Set(['eval', 'source', '.', 'exec', 'command', 'builtin']);

const firstWord = (entry: ShellCommand): string => entry.text.trimStart().split(/\s+/, 1)[0] ?? '';

const plainName = (word: string): boolean => /^[A-Za-z_][\w.+-]*$/.test(word);

const unfollowed = (entry: ShellCommand): boolean => entry.unread === true && !entry.refsMovedOnly;

/**
 * The effect each sub-command carries for what the scan could not read, in scan order, or null when
 * the call as a whole has to hold it: there is no scan, the unread belongs to no one sub-command, the
 * script sets the environment, or an unread sub-command runs its words in the calling shell.
 */
export function placeUnread(scan: ShellScan | null, stops: UnreadStops): readonly (Effect | null)[] | null {
  if (!scan || scan.unreadScript || scan.setsEnvironment) return null;
  const held = (entry: ShellCommand): boolean =>
    (stops.unfollowable && unfollowed(entry)) || (stops.gitUnlisted && entry.gitUnlisted !== undefined);
  if (stops.unfollowable && !scan.commands.some(unfollowed)) return null;
  if (stops.gitUnlisted && !scan.commands.some(entry => entry.gitUnlisted !== undefined)) return null;
  const inShell = (entry: ShellCommand): boolean => !plainName(firstWord(entry)) || RUNS_IN_SHELL.has(firstWord(entry));
  if (scan.commands.some(entry => held(entry) && inShell(entry))) return null;

  return scan.commands.map(entry => (held(entry) ? 'unverifiable' : null));
}
