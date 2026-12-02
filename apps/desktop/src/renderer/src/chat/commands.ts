/**
 * The slash commands the composer runs.
 *
 * A command is a CLIENT-SIDE ACTION. It is never sent to the provider, never appears as a tool
 * call, and the model cannot ask for one - and that is structural rather than a convention: this
 * registry lives in the renderer, and the tool registry lives in the main process
 * (main/chat/tools/registry.ts) behind the context bridge. There is no import that crosses from
 * one to the other, so a tool cannot reach these and a command cannot be offered as a tool
 * without someone moving a file across a process boundary and noticing why they are doing it.
 *
 * Adding a command is one entry here plus the branch that runs it (useChat's runCommand).
 * Everything else - the menu, the filtering, the keyboard, the argument - reads this list.
 */

import type { ChatSessionMode } from '@shared/chat';
import type { SessionCapabilities } from '../host/sessionCapabilities';

/** The session capability a command needs; a host without it does not offer the command. */
type CommandRequirement = keyof Pick<SessionCapabilities, 'desktopChat' | 'sessionActions' | 'loops'>;

export interface ComposerCommand {
  /** What the user types after the slash. Lower case, no spaces. */
  name: string;
  /** The line under the name in the menu. */
  description: string;
  /** Shown beside the name when the command takes an argument, in the menu's own grammar. */
  argumentHint?: string;
  /** Picking it from the menu fills in the name and waits for the argument instead of running it bare. */
  requiresArgument?: true;
  /** Offered only in Code sessions. Elsewhere `/name` is ordinary text, like any unknown slash. */
  codeOnly?: true;
  requires: CommandRequirement;
}

export const COMPOSER_COMMANDS: readonly ComposerCommand[] = [
  {
    name: 'clear',
    description: 'Start fresh. The model stops seeing what came before; nothing is deleted.',
    requires: 'sessionActions',
  },
  {
    name: 'compact',
    description: 'Summarise this conversation and carry only the summary forward.',
    argumentHint: '[what to focus on]',
    requires: 'sessionActions',
  },
  {
    name: 'pr',
    description: 'Show a pull request above the composer and keep its status current.',
    argumentHint: '<GitHub PR URL>',
    requiresArgument: true,
    codeOnly: true,
    requires: 'desktopChat',
  },
  {
    name: 'add-dir',
    description: 'Share another folder with this conversation. Bare, it opens the folder picker.',
    argumentHint: '[path]',
    requires: 'desktopChat',
  },
  {
    name: 'loop',
    description:
      'Run a prompt or /skill repeatedly. Omit the interval for model-selected pacing. /loop help for details.',
    argumentHint: '[30s-1d] <prompt> | list | stop | help',
    requiresArgument: true,
    requires: 'loops',
  },
];

/** The names of the commands a session with these capabilities can run. */
export function offeredCommandNames(capabilities: Pick<SessionCapabilities, CommandRequirement>): ReadonlySet<string> {
  return new Set(COMPOSER_COMMANDS.filter(command => capabilities[command.requires]).map(command => command.name));
}

/** `offered` narrows to what the session's host can run; left out, every command of the mode. */
function commandsFor(mode: ChatSessionMode, offered?: ReadonlySet<string>): ComposerCommand[] {
  return COMPOSER_COMMANDS.filter(
    command => (!command.codeOnly || mode === 'code') && (!offered || offered.has(command.name))
  );
}

/** The command by that exact name in a session of this mode, or undefined. Names are matched case-insensitively. */
export function findCommand(
  name: string,
  mode: ChatSessionMode,
  offered?: ReadonlySet<string>
): ComposerCommand | undefined {
  const needle = name.trim().toLowerCase();
  return commandsFor(mode, offered).find(command => command.name === needle);
}

/**
 * Commands matching `query`, best first.
 *
 * Name only, and no description fallback: there are a handful and each name is the word the
 * user would reach for. The skill menu needs that fallback because a deployment can hold thirty
 * skills whose names nobody remembers; this list is read in full at a glance.
 */
export function matchCommands(query: string, mode: ChatSessionMode, offered?: ReadonlySet<string>): ComposerCommand[] {
  const needle = query.trim().toLowerCase();
  const available = commandsFor(mode, offered);
  if (!needle) return available;
  return available.filter(command => command.name.startsWith(needle));
}

export interface CommandInvocation {
  command: ComposerCommand;
  /** Everything after the name, trimmed. Empty when the command was run bare. */
  args: string;
}

/**
 * Read `/name args...` out of a composed draft, or null when it is not one of ours.
 *
 * Null is the important answer: a draft that starts with a slash and names no command is
 * ORDINARY TEXT and must reach the send path untouched. `/etc/hosts` is a path, `/review` is a
 * skill, and `/notacommand` is a message the user meant to send - swallowing any of the three
 * would make the composer unpredictable in exactly the way a command surface must not be.
 */
export function parseCommandInvocation(
  text: string,
  mode: ChatSessionMode,
  offered?: ReadonlySet<string>
): CommandInvocation | null {
  const match = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const command = findCommand(match[1], mode, offered);
  return command ? { command, args: (match[2] ?? '').trim() } : null;
}

/**
 * The folder `/add-dir` names, or undefined for the picker. One pair of surrounding quotes is
 * dropped, so a path pasted quoted from a terminal still works; spaces need no quoting.
 */
export function addDirPath(args: string): string | undefined {
  const trimmed = args.trim();
  const unquoted = /^(["'])(.*)\1$/.exec(trimmed)?.[2] ?? trimmed;
  return unquoted.trim() || undefined;
}
