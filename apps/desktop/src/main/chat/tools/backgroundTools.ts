import type { BackgroundProcessInfo } from '@shared/chat';
import { shellCommandRan } from './sessionScripts';
import {
  doubleWrapRefusal,
  recordContentWrites,
  refusalReason,
  resolveCwd,
  shellApproval,
  SHELL_DESCRIPTION_HINT,
} from './shellTools';
import { takeSandboxPlan, UNSANDBOXED_PROPERTIES } from './sandboxRouting';
import {
  capOutput,
  optionalNumber,
  requireString,
  type ApprovalPrompt,
  type ToolContext,
  type ToolDefinition,
} from './types';

/**
 * How long `bash_background` waits before answering.
 *
 * Not zero: a command that dies on startup - a port already taken, a missing script - would
 * otherwise come back as a cheerful handle, and the model would only discover the failure a
 * turn later. Short enough that a server which starts fine is not being waited on.
 */
export const SETTLE_MS = 2_000;

const DEFAULT_READ_CHARS = 8_000;
/** Output shown when a wait ends early for a new message; the read cursor is left where it was. */
const EARLY_STOP_TAIL_CHARS = 2_000;
const MAX_READ_CHARS = 20_000;
/** Ceiling on `bash_output`'s wait_seconds: long enough for a cold monorepo install. */
export const MAX_WAIT_SECONDS = 600;

function requireRegistry(context: ToolContext) {
  if (!context.background) throw new Error('Background commands are not available in this build.');
  return context.background;
}

function requireSessionId(context: ToolContext): string {
  if (!context.sessionId) throw new Error('Background commands need a conversation to belong to.');
  return context.sessionId;
}

export function describeStatus(info: BackgroundProcessInfo): string {
  switch (info.status) {
    case 'running':
      return 'running';
    case 'killed':
      return 'stopped';
    case 'failed':
      return `failed to start${info.error ? `: ${info.error}` : ''}`;
    default:
      if (info.exitCode !== null && info.exitCode !== undefined) return `exited ${info.exitCode}`;
      return `killed by ${info.signal ?? 'a signal'}`;
  }
}

/**
 * Resolves once the process ends, `ms` passes, or any of `signals` aborts (the turn is stopped, or
 * a message arrived) - whichever is first.
 */
async function waitForExit(
  registry: NonNullable<ToolContext['background']>,
  id: string,
  ms: number,
  signals: readonly AbortSignal[]
): Promise<void> {
  if (signals.some(signal => signal.aborted)) return;
  let onAbort = (): void => undefined;
  const aborted = new Promise<void>(resolve => {
    onAbort = resolve;
    for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([registry.settle(id, ms), aborted]);
  } finally {
    for (const signal of signals) signal.removeEventListener('abort', onAbort);
  }
}

export function earlyStopNote(id: string): string {
  return (
    `[Stopped waiting early so a new message could reach you; ${id} is still running. ` +
    'After you have dealt with it, wait again with bash_output if you still need the result.]'
  );
}

function header(info: BackgroundProcessInfo): string {
  return `[${info.id}] $ ${info.command}\n(in ${info.cwd}) - ${describeStatus(info)}`;
}

export const bashBackground: ToolDefinition = {
  schema: {
    name: 'bash_background',
    description: [
      'Start a long-running bash command and leave it running, returning a handle immediately',
      'instead of waiting for it to finish.',
      '',
      'This is the tool for dev servers, file watchers, build --watch, log tailing - anything',
      'that is supposed to keep running. Set keeps_running for a server or watcher you are not',
      'waiting on, so the session is not shown as waiting on it once your turn ends.',
      'Use bash_execute for commands that finish on their own;',
      'backgrounding those just makes you poll for an answer you could have had directly.',
      '',
      'The command is handed to bash as it stands, exactly as with bash_execute: write it the way',
      'you would type it at a prompt, with no `bash -lc`, `sh -c` or other shell in front of it and',
      'no outer layer of quoting. A command starting with such a wrapper is refused rather than run.',
      'Pass `cwd` to start it somewhere other than the default folder rather than opening with a `cd`.',
      '',
      "Depending on the user's approval setting, they may be asked to approve the exact command,",
      'exactly as with bash_execute, and they are told it will keep running. It runs as the user with their full environment, like',
      'bash_execute.',
      '',
      `The call waits about ${SETTLE_MS / 1000}s and returns whatever the command printed in that`,
      'time, so a process that dies immediately is reported as dead rather than as a handle. Read',
      'later output with bash_output, list processes with bash_list, and stop one with bash_kill.',
      '',
      'When a background command exits on its own you are told automatically - its handle, exit',
      'code and last output arrive as a message, waking this conversation if it is idle. So to wait',
      'for a build, install or test run you started here, either end your turn and say what you are',
      'waiting for, or, when you cannot go on without its result, call bash_output once with',
      'wait_seconds. Do not sleep, or call bash_output in a loop, until it finishes: every check',
      'costs a full round trip and keeps the user waiting on your turn.',
      '',
      'Every background process is killed when the app quits. None of them survive a restart, so',
      'do not describe one as still running in a later session.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'The bash command to start, exactly as you would type it at a prompt. Do not append ' +
            '"&" - backgrounding is what this tool does - do not prefix it with another shell, and ' +
            'do not open it with a `cd`: pass the directory as `cwd`.',
        },
        cwd: {
          type: 'string',
          description: [
            'Absolute path to run in. Must be inside a shared folder. Defaults to the first one.',
            'This is how you run somewhere else - always prefer it to a leading `cd`, which is',
            'more likely to interrupt the user for approval.',
          ].join(' '),
        },
        keeps_running: {
          type: 'boolean',
          description:
            'true for a dev server, watcher or other process you are not waiting on to finish. ' +
            'Leave it unset for a build, install or test run you will come back for.',
        },
        description: { type: 'string', description: SHELL_DESCRIPTION_HINT },
        ...UNSANDBOXED_PROPERTIES,
      },
      required: ['command'],
      additionalProperties: false,
    },
  },

  approval(input: Record<string, unknown>, context: ToolContext): Promise<ApprovalPrompt> {
    return shellApproval('bash_background', input, context);
  },

  async run(input, context) {
    const registry = requireRegistry(context);
    const sessionId = requireSessionId(context);
    const command = requireString(input, 'command');

    const wrapped = doubleWrapRefusal(command);
    if (wrapped) throw new Error(wrapped);

    const refused = refusalReason(command);
    if (refused) throw new Error(`Refused: this command ${refused}. It was not run.`);

    const cwd = await resolveCwd(input, context.roots, context.workingDirectory);
    shellCommandRan(context);
    const planKey = {
      sessionId,
      callId: context.callId,
      tool: 'bash_background',
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      command,
    };
    const plan = takeSandboxPlan(planKey);
    await recordContentWrites(context, planKey);
    const started = await registry.start({
      sessionId,
      command,
      cwd,
      roots: context.roots,
      protectedPaths: context.protectedPaths ?? [],
      sandboxed: plan === 'full',
      guarded: plan === 'guard' || plan === 'guard-engine',
      ...(plan === 'guard-engine' ? { engineState: true } : {}),
      wakeOnExit: true,
      longRunning: input.keeps_running === true,
    });

    await registry.settle(started.id, SETTLE_MS);

    const read = registry.readForModel(started.id, sessionId, DEFAULT_READ_CHARS);
    const info = read?.info ?? started;
    const sections = [header(info)];

    if (read?.text.trim()) sections.push('', read.text.trimEnd());
    else if (info.status === 'running') sections.push('', '[no output yet]');

    sections.push(
      '',
      info.status === 'running'
        ? `[still running - read new output with bash_output id="${info.id}", stop it with bash_kill]`
        : '[the process has already finished; there is nothing left running]'
    );

    return capOutput(sections.join('\n'));
  },
};

export const bashOutput: ToolDefinition = {
  schema: {
    name: 'bash_output',
    description: [
      'Read output from a command started with bash_background.',
      '',
      'Returns only what has arrived since your last bash_output call for that process, so',
      'polling a watcher shows you what it just did rather than repeating its whole history.',
      'Pass from_start: true to re-read everything still buffered.',
      '',
      'Output is buffered as a bounded tail, so a process that has printed megabytes will have',
      'had its oldest output discarded; the result says so explicitly when that has happened.',
      'It also reports whether the process is still running.',
      '',
      'Do not poll this to find out when a command finishes: you are told automatically when one',
      'exits. Use it for what a still-running process has printed.',
      '',
      'To block on a process inside your turn - an install or build whose result your next step',
      `needs - pass wait_seconds (up to ${MAX_WAIT_SECONDS}). The call returns as soon as the process`,
      'exits, or when the time is up with it still running, and then reads output as usual. This is',
      'how a session that must not end its turn yet waits; one call, not a loop.',
      'If the user sends a message meanwhile, the wait can end early so it reaches you; then one more',
      'wait, once you have dealt with the message, is expected.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The handle returned by bash_background.' },
        from_start: {
          type: 'boolean',
          description: 'Re-read the whole retained buffer instead of only what is new. Default false.',
        },
        max_chars: {
          type: 'number',
          description: `Ceiling on returned characters, newest kept. Default ${DEFAULT_READ_CHARS}, max ${MAX_READ_CHARS}.`,
        },
        wait_seconds: {
          type: 'number',
          description: `Wait up to this many seconds for the process to exit before reading. Default 0, max ${MAX_WAIT_SECONDS}.`,
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },

  async run(input, context) {
    const registry = requireRegistry(context);
    const sessionId = requireSessionId(context);
    const id = requireString(input, 'id');

    const requested = optionalNumber(input, 'max_chars');
    const maxChars = Math.min(Math.max(requested ?? DEFAULT_READ_CHARS, 200), MAX_READ_CHARS);
    const waitSeconds = Math.min(Math.max(optionalNumber(input, 'wait_seconds') ?? 0, 0), MAX_WAIT_SECONDS);

    const before = registry.get(id, sessionId);
    if (!before) {
      throw new Error(
        `No background process ${id} in this conversation. Use bash_list to see what is running. ` +
          'Processes do not survive the app restarting.'
      );
    }
    const waited = waitSeconds > 0 && before.status === 'running';
    // Only for a process whose exit is still reported on its own, so ending early loses nothing.
    const arrival = waited && registry.wakesOnExit(id, sessionId) ? context.messageArrived : undefined;
    if (waited) {
      // Waiting on a process is not the agent working, so it does not spend the turn's time budget.
      const resume = context.pauseTurnClock?.();
      try {
        await waitForExit(registry, id, waitSeconds * 1000, arrival ? [context.signal, arrival] : [context.signal]);
      } finally {
        resume?.();
      }
    }

    // Decided by the process's state, not by which wait won: one that exited in the same moment
    // is read as usual. The cursor is not moved, so the read after exit is the same as without this.
    const current = registry.get(id, sessionId);
    if (arrival?.aborted && !context.signal.aborted && current?.status === 'running') {
      const tail = registry.tail(id, sessionId, Math.min(maxChars, EARLY_STOP_TAIL_CHARS))?.trimEnd();
      return capOutput(
        [header(current), '', ...(tail ? ['[latest output]', tail, ''] : []), earlyStopNote(id)].join('\n')
      );
    }

    const read = registry.readForModel(id, sessionId, maxChars, input.from_start === true);
    if (!read) throw new Error(`Background process ${id} is gone: its conversation was cleared.`);

    const sections = [header(read.info)];
    if (read.missed > 0) sections.push(`[${read.missed} earlier characters were dropped by the output cap]`);
    sections.push('', read.text.trim() ? read.text.trimEnd() : '[no new output]');
    if (waited && read.info.status === 'running') {
      sections.push('', `[still running after waiting ${waitSeconds}s]`);
    }

    return capOutput(sections.join('\n'));
  },
};

export const bashList: ToolDefinition = {
  schema: {
    name: 'bash_list',
    description: [
      'List the background commands in this conversation - running, and recently finished.',
      '',
      'Use it before starting another server to check one is not already up, and to recover a',
      'handle you no longer have. It lists nothing from before the app was last started.',
    ].join('\n'),
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },

  async run(_input, context) {
    const registry = requireRegistry(context);
    const sessionId = requireSessionId(context);

    const processes = registry.list(sessionId);
    registry.markExitsSeen(sessionId);
    if (processes.length === 0) return 'No background commands have been started in this conversation.';

    const running = processes.filter(info => info.status === 'running');
    const lines = processes.map(info => `[${info.id}] ${describeStatus(info)} - $ ${info.command}  (in ${info.cwd})`);

    return capOutput(
      [`${running.length} running, ${processes.length - running.length} finished`, '', ...lines].join('\n')
    );
  },
};

export const bashKill: ToolDefinition = {
  schema: {
    name: 'bash_kill',
    description: [
      'Stop a command started with bash_background, together with everything it spawned.',
      '',
      'It is sent SIGTERM and then SIGKILL if it does not stop. Do this as soon as a background',
      'process is no longer needed - a dev server left running holds its port.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The handle returned by bash_background.' } },
      required: ['id'],
      additionalProperties: false,
    },
  },

  // Deliberately ungated. Stopping a process the user already approved takes nothing away
  // from them, and a stop worth doing is worth doing without a second dialog.
  async run(input, context) {
    const registry = requireRegistry(context);
    const sessionId = requireSessionId(context);
    const id = requireString(input, 'id');

    const info = await registry.kill(id, sessionId);
    if (!info) throw new Error(`No background process ${id} in this conversation.`);

    const tail = registry.tail(id, sessionId, 2_000)?.trimEnd();
    return capOutput([header(info), ...(tail ? ['', '[last output]', tail] : [])].join('\n'));
  },
};
