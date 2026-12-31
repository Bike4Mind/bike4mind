import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { BackgroundProcessInfo } from '@shared/chat';
import type { OutputStream } from './outputBuffer';
import { CappedOutput } from './cappedOutput';
import { guardForm, isWithin, physicalTarget, realpathNearest, resolveWithinRoots, withinGuarded } from './paths';
import { inspectReadOnlySkill } from './readOnlySkillScript';
import {
  deletesFiles,
  formsChangeState,
  inUngrantedDistro,
  scanNotFullyRead,
  scanWritesUnread,
  scanShell,
  scanUnchecked,
  SYSTEM_DISTRO,
  UNNAMED_DISTRO,
  WSL_MANAGEMENT,
  type ShellCommand,
  type ShellScan,
} from './shellScan';
import {
  expectShellRun,
  gitRunsConfiguredProgram,
  recordSessionTreeWrite,
  recordSessionWrite,
  runsComputedCode,
  sessionScriptRun,
  gitHooksFolders,
  readsArguments,
  shellCommandRan,
  type SessionScriptBody,
  type SessionScriptRun,
} from './sessionScripts';
import { gitOwnProgram, gitWritesArePlain } from './gitSessionProgram';
import { commandEnv, launchCommand, spawnFailure, spawnsDetached } from './commandLaunch';
import { resolveLoginShellVariables } from './userPath';
import { commandExit, signalCommandTree } from './commandTree';
import {
  guardSpellingsForDecision,
  protectionFor,
  secretPaths,
  workingStateConfigFolders,
  type GuardSpellings,
  type SandboxedCommand,
} from './sandbox';
import { folderReaches, namesSettingsPlace, shellReachesProtected } from '../permissions/rules';
import {
  inWorkingStateFolder,
  isClaudeFolderPath,
  isConfigFolder,
  isRealFolder,
  isCreatableWorkingState,
  fitsSandboxedConfigFolder,
  isProjectLoadedPath,
  isProjectSettingsPath,
  namesLoadedPlace,
  placeForm,
  projectRootFileNames,
  protectedPlaceAt,
  realWrites,
  splitRoots,
  treeReachesProtected,
  type ProtectedRoot,
} from '../permissions/protectedPlaces';
import type { ApprovalReasonCode, SandboxRoute } from '../permissions/approvalReasons';
import type { Effect } from '../permissions/decide';
import { effectOfCode, guardBesideEffects } from '../permissions/decideInputs';
import { refusedShellCommand, shellFloorReasons, unreadShellFloor } from '../permissions/hardFloor';
import { shellWords, unreadPartEntries, unreadShellParts } from '../permissions/shellText';
import { shellEffectReasons } from '../permissions/shellEffects';
import { commandShape, SHAPE_PLACEHOLDER } from './commandShape';
import { impliedPushBranch } from './ownRepository';
import {
  agentCliOnly,
  containsSessionCode,
  containsUnreadWrites,
  gitUnread,
  githubLoginAllowed,
  githubReadGrant,
  gitGrantFetches,
  githubLoginUse,
  hasNpmPack,
  hasPipTargetInstall,
  installCallFacts,
  namesGhAuth,
  networkNeed,
  networkReason,
  npmFamilyParts,
  programOf,
  proxyDeferral,
  rememberContentWrites,
  rememberNixDaemonCall,
  rememberProxyRoute,
  rememberSandboxPlan,
  guardOffered,
  nestingReason,
  nixDaemonCall,
  RAN_SANDBOXED_FIRST_NOTE,
  ranSandboxedFirstNote,
  requestsUnsandboxed,
  sandboxPlanFor,
  SANDBOX_DESCRIPTION,
  sandboxOffered,
  takeNixDaemonCall,
  takeProxyRoute,
  takeContentWrites,
  takeSandboxPlan,
  type ContentWrite,
  type PlanKey,
  type ProxyRoute,
  type SandboxPlan,
  UNSANDBOXED_PROPERTIES,
  UNSANDBOXED_REASON_INPUT,
  withTilde,
  type GitRemoteUrls,
} from './sandboxRouting';
import { installDecision, installLaunch, installsKeptOutside, installsRunInside } from './sandboxInstalls';
import { watchDenials, type DenialWatch } from './sandboxDenials';
import { denialWait, sandboxRunResult, type RunIdentity } from './sandboxRunNote';
import { wasDeniedRecently } from './sandboxDenialRecord';
import { mustAskAgain, preflightPull, readPullCall, rememberMustAsk } from './pullPreflight';
import type { SandboxRunReport } from './sandboxRunNote';
import {
  networkHosts as networkHostsOf,
  unlistedHosts as unlistedHostsOf,
  githubRunReport,
  proxiedRunFallback,
  redactLaunchSecrets,
  type ProxyFallbackReason,
  type SandboxNetworkAccess,
  type SandboxNetworkReport,
} from './sandboxNetwork';
import { githubUrlsRewritten, gitRemoteUrlsFor } from './sandboxRemotes';
import { shownPath, wslLocation } from '../../wsl/wslPath';
import {
  MAX_TOOL_OUTPUT_CHARS,
  capOutputMiddle,
  optionalNumber,
  requireString,
  type ApprovalPart,
  type ApprovalPrompt,
  type ToolContext,
  type ToolDefinition,
} from './types';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;

/** Below this, splitting the streams would leave each too little to read; the outer middle cut decides. */
const MIN_STREAMS_BUDGET = 2_000;

/** Grace between asking the process group to stop and killing it outright. */
export const SIGKILL_DELAY_MS = 3_000;

/** Long enough for the runner's final summary lines to land after the idle marker. */
const WATCH_GRACE_MS = 1_500;

/** A marker can straddle two chunks; this much of the previous text is rescanned. */
const WATCH_SCAN_CARRY = 256;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** What a watch-mode tool prints once it has finished its pass and is idling for edits. */
const WATCH_MARKERS: readonly RegExp[] = [
  /waiting for file changes/i,
  /press h to show help/i,
  /watch usage/i,
  /press w to show more/i,
  /watching for file changes/i,
  /waiting for changes/i,
];

const WATCH_FAILURE = /\b[1-9]\d* failed\b|\bFAIL\b|\b[1-9]\d* errors?\b|error TS\d+/;

/** What the background registry needs to take a running command over; see `moveToBackground`. */
export interface Handover {
  child: ChildProcess;
  /** The detached child's own pid, which is its process group id. */
  pgid: number | null;
  /** Everything collected so far, so nothing that scrolled past before the move is lost. */
  captured: readonly { stream: OutputStream; text: string }[];
}

export interface RunOptions {
  watchGraceMs?: number;
  /**
   * Offer this run to the user as movable while it is in flight. Returns the withdrawal, which
   * is called the moment the command settles on its own.
   */
  offerMove?(move: () => BackgroundProcessInfo | null): () => void;
  /** Perform the handover. Required alongside `offerMove`; throwing leaves the command running. */
  adopt?(handover: Handover): BackgroundProcessInfo;
}

/** Exported so backgrounding a command cannot be a way around the same refusals; the list is the hard floor's. */
export const refusalReason = refusedShellCommand;

/**
 * A leading `bash -lc`, `sh -c`, `zsh -lc` and so on - a second shell wrapped around the script.
 *
 * Anchored at the start, and only for the `-c` form, because that is the one that is a mistake:
 * the command already reaches bash as a single argv entry (see commandLaunch), so a wrapper here
 * is a layer of quoting that bash strips before the inner shell ever sees it. A model writing one
 * has to escape every inner quote as '"'"' to survive it, and on a script dense with jq filters
 * and sed expressions it gets that wrong and the command arrives mangled or empty. Elsewhere in
 * the line - `echo bash -lc`, `grep 'bash -c' src`, a pipe into `xargs bash -c` - it is data or a
 * deliberate nested shell, and neither is ours to second-guess. `env` and a long flag are allowed
 * in front because `/usr/bin/env bash -c` and `bash --login -c` are the same mistake spelled out.
 */
const SHELL_WRAPPER =
  /^\s*(?:(?:\S*\/)?env[ \t]+)?(?:\S*\/)?(bash|zsh|dash|sh)((?:[ \t]+--?[A-Za-z][\w-]*)*[ \t]+-[A-Za-z]*c[A-Za-z]*)(?=[ \t]|$)/;

/**
 * The error a double-wrapped command is refused with, or null when there is no wrapper.
 *
 * A refusal rather than an unwrap: unquoting it here means doing exactly what the shell would,
 * and getting that subtly wrong would run something other than what the approval card showed.
 * The model can resend the inner script in the same turn.
 */
export function doubleWrapRefusal(command: string): string | null {
  const match = SHELL_WRAPPER.exec(command);
  if (!match) return null;

  const wrapper = `${match[1]}${match[2]}`.replace(/[ \t]+/g, ' ');
  return [
    `Refused: this command starts with \`${wrapper}\`, which wraps the script in a second shell.`,
    'The command string is handed straight to bash; nothing re-parses it afterwards, so the outer',
    'shell only strips a layer of quoting off the script before it runs. Resend the inner script on',
    'its own, written the way you would type it at a prompt. It was not run.',
  ].join(' ');
}

interface CommandOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  watchStopped: boolean;
  /** Set instead of an exit: the user moved the command to the background and it is still running. */
  movedToBackground?: BackgroundProcessInfo;
}

function runCommand(
  launch: SandboxedCommand,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal,
  options: RunOptions = {}
): Promise<CommandOutcome> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(launch.executable, [...launch.args], {
        cwd,
        // Its own process group, so the timeout reaches the command's children too and the command
        // can be moved to the background intact (see `moveToBackground`). `spawnsDetached` says why
        // a WSL command is not detached.
        detached: spawnsDetached(launch),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      // Node throws some spawn failures (ENOTDIR) synchronously instead of emitting 'error'.
      reject(err instanceof Error ? spawnFailure(err, cwd, launch) : err);
      return;
    }

    const stdout = new CappedOutput();
    const stderr = new CappedOutput();
    let timedOut = false;
    let watchStopped = false;
    let moved = false;
    let watchTimer: NodeJS.Timeout | undefined;
    let scanTail = '';
    let killTimer: NodeJS.Timeout | undefined;
    let withdrawMove: (() => void) | undefined;

    const signalGroup = (value: NodeJS.Signals) => {
      if (child.pid !== undefined) signalCommandTree({ pid: child.pid, child, launch }, value);
    };

    const stopChild = () => {
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => signalGroup('SIGKILL'), SIGKILL_DELAY_MS);
      killTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, timeoutMs);

    const onAbort = () => stopChild();
    signal.addEventListener('abort', onAbort, { once: true });

    const finish = () => {
      clearTimeout(timer);
      if (watchTimer) clearTimeout(watchTimer);
      if (killTimer) clearTimeout(killTimer);
      signal.removeEventListener('abort', onAbort);
      withdrawMove?.();
    };

    // One decoder per stream so a split multi-byte character cannot corrupt the scan text.
    const scanDecoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    const scan = (chunk: Buffer, decoder: StringDecoder) => {
      if (watchTimer) return;
      const text = (scanTail + decoder.write(chunk)).replace(ANSI, '');
      if (WATCH_MARKERS.some(marker => marker.test(text))) {
        watchTimer = setTimeout(() => {
          watchStopped = true;
          stopChild();
        }, options.watchGraceMs ?? WATCH_GRACE_MS);
        return;
      }
      scanTail = text.slice(-WATCH_SCAN_CARRY);
    };

    const onStdout = (chunk: Buffer) => {
      stdout.push(chunk);
      scan(chunk, scanDecoders[0]);
    };
    const onStderr = (chunk: Buffer) => {
      stderr.push(chunk);
      scan(chunk, scanDecoders[1]);
    };
    const onError = (error: Error) => {
      finish();
      reject(spawnFailure(error, cwd, launch));
    };
    const onClose = (closeCode: number | null, closeSignal: NodeJS.Signals | null) => {
      finish();
      const exit = commandExit(closeCode, closeSignal, child);
      resolve({
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        exitCode: exit.code,
        signal: exit.signal,
        timedOut,
        watchStopped,
      });
    };

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.on('error', onError);
    child.on('close', onClose);

    /**
     * Hand the running child over and answer the pending call at once.
     *
     * `adopt` goes FIRST and nothing is torn down until it has returned: it enforces the
     * background process cap and throws when the cap is full, and a command refused there must
     * be left exactly as it was, still running in the foreground on its original deadline.
     *
     * Once it has, every way this runner would have stopped the command on the FOREGROUND's
     * schedule has to go: the timeout, the abort wiring and the watch-mode grace are all
     * deadlines the user has just overruled, and one left armed would kill the promoted process
     * minutes later with nothing on screen to explain it. The pipe and exit listeners go with
     * them, so the registry is the only reader of the output from here on.
     */
    const moveToBackground = (): BackgroundProcessInfo | null => {
      if (moved || !options.adopt) return null;
      const info = options.adopt({
        child,
        pgid: child.pid ?? null,
        captured: [
          { stream: 'stdout', text: stdout.toString() },
          { stream: 'stderr', text: stderr.toString() },
        ],
      });

      moved = true;
      finish();
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('error', onError);
      child.off('close', onClose);

      resolve({
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        timedOut: false,
        watchStopped: false,
        movedToBackground: info,
      });
      return info;
    };

    if (options.adopt && options.offerMove) withdrawMove = options.offerMove(moveToBackground);

    if (signal.aborted) stopChild();
  });
}

function formatOutcome(command: string, cwd: string, timeoutMs: number, outcome: CommandOutcome): string {
  const stdout = outcome.stdout.trimEnd();
  const stderr = outcome.stderr.trimEnd();
  const whole = formatSections(command, cwd, timeoutMs, outcome, stdout, stderr);
  if (whole.length <= MAX_TOOL_OUTPUT_CHARS) return whole;
  const budget = MAX_TOOL_OUTPUT_CHARS - (whole.length - stdout.length - stderr.length);
  if (budget < MIN_STREAMS_BUDGET) return whole;
  const [fitStdout, fitStderr] = fitStreams(stdout, stderr, budget);
  return formatSections(command, cwd, timeoutMs, outcome, fitStdout, fitStderr);
}

/**
 * Middle-cuts each stream to its share of `budget`, so a long stderr cannot push the end of
 * stdout (where `gh pr create` prints the URL) out of the single middle cut applied after.
 */
function fitStreams(stdout: string, stderr: string, budget: number): [string, string] {
  if (stdout.length + stderr.length <= budget) return [stdout, stderr];
  const half = Math.floor(budget / 2);
  const stdoutShare = stderr.length <= half ? budget - stderr.length : stdout.length <= half ? stdout.length : half;
  return [capOutputMiddle(stdout, stdoutShare), capOutputMiddle(stderr, budget - stdoutShare)];
}

function formatSections(
  command: string,
  cwd: string,
  timeoutMs: number,
  outcome: CommandOutcome,
  stdout: string,
  stderr: string
): string {
  const sections = [`$ ${command}`, `(in ${cwd})`];

  if (stdout.trim()) sections.push('', stdout);
  if (stderr.trim()) sections.push('', '[stderr]', stderr);

  if (outcome.watchStopped) {
    const failed = WATCH_FAILURE.test(`${outcome.stdout}\n${outcome.stderr}`.replace(ANSI, ''));
    sections.push(
      '',
      '[stopped: the command entered watch mode and was waiting for file changes. It ran once; the results are above.',
      'Run it without watch mode, e.g. `vitest run`, or drop -w/--watch.]',
      failed
        ? '[exit 1: the output before watch mode shows failures]'
        : '[exit 0: the output before watch mode shows no failures]'
    );
  } else if (outcome.timedOut) {
    sections.push('', `[timed out and was killed after ${Math.round(timeoutMs / 1000)}s]`);
  } else if (outcome.exitCode === 0) {
    sections.push('', '[exit 0]');
  } else if (outcome.exitCode !== null) {
    sections.push('', `[exit ${outcome.exitCode}]`);
  } else {
    sections.push('', `[killed by ${outcome.signal ?? 'a signal'}]`);
  }

  if (!stdout.trim() && !stderr.trim()) sections.push('[no output]');

  return sections.join('\n');
}

/**
 * Where the command runs. The model may name a directory, but only one inside a granted root:
 * the granted folders are what the session is about, and starting somewhere unrelated would
 * just be a confusing way to work.
 *
 * The default is the session's working directory when it has one. Falling back to `roots[0]`
 * for a Code session would run the command in whichever folder was granted first - for a
 * session bound to a worktree, that is the main checkout, which is exactly the confusion this
 * mode exists to remove.
 */
export async function resolveCwd(
  input: Record<string, unknown>,
  roots: readonly string[],
  workingDirectory?: string
): Promise<string> {
  const requested = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : null;
  if (requested) return resolveWithinRoots(requested, roots, workingDirectory);
  if (workingDirectory) return workingDirectory;
  if (roots.length === 0)
    throw new Error(
      'No folder has been shared, so there is nowhere to run a command. Call request_directory to ask for one.'
    );
  return roots[0];
}

/** Whether a folder the scan reaches whole holds or lies in one of `guarded`. */
function foldersReach(scan: ShellScan, guarded: readonly string[], configRoots: readonly string[] = []): boolean {
  const roots = guarded.map(path => guardForm(path));
  const configs = configRoots.map(path => placeForm(path));
  const reached = (folder: string, dotless: boolean): boolean =>
    roots.some(root => folderReaches(guardForm(folder), root, dotless)) ||
    configs.some(config => treeReachesProtected(config, placeForm(folder), dotless));
  return (
    [...(scan.globFolders ?? []), ...scan.writtenTrees].some(folder => reached(folder, false)) ||
    (scan.dotlessGlobFolders ?? []).some(folder => reached(folder, true))
  );
}

/** Programs that create folders or print, so they write only new names or their redirect targets (`scan.writes`). */
const FOLDER_SAFE_WRITERS: ReadonlySet<string> = new Set(['mkdir', 'echo', 'printf', 'cat']);

/**
 * Whether a scanned command reaches a protected location: the app's own folders, a place of the protected-places
 * table in a Claude config folder, a path the file tools refuse to write (sandbox.ts `protectionFor`), a write
 * that replaces a whole `.claude` folder, or anything the permission rules' protected floor refuses (rules.ts
 * `shellReachesProtected`). As with the file tools, a script that only reads may read project settings unasked.
 */
function reachesProtected(
  command: string,
  scan: ShellScan,
  protectedPaths: readonly string[],
  permissionRoots: readonly ProtectedRoot[],
  spellings: GuardSpellings,
  seatbeltProfile: boolean
): boolean {
  const { trees, configFolders } = splitRoots(permissionRoots);
  const guarded = [...protectedPaths, ...trees];
  const configs = configFolders.map(placeForm);
  // A missing `~/.claude/todos` reads as a new file in the config folder, and `mkdir -p` of it also names the config
  // folder, as its nearest existing parent. Neither is a reason to ask under the full Seatbelt profile, which lets a
  // working-state folder be created and keeps the config folder itself (sandbox.ts `claudeWorkingStateRules`), when
  // every writer is one that cannot remove or replace a folder it names. Redirect targets stay in `scan.writes`.
  // Seatbelt does not let `.claude` itself be created, so a missing config folder releases nothing. Bubblewrap
  // reopens only the working-state folders that already exist.
  // The config folder is released only when every path in `scan.paths` below it already has a folder or can get one.
  const onlyMakesFolders =
    seatbeltProfile &&
    scan.commands.every(entry => entry.readOnly || FOLDER_SAFE_WRITERS.has(programOf(entry.text)?.raw ?? ''));
  const opened = workingStateConfigFolders().map(placeForm);
  const releasing = onlyMakesFolders ? configs.filter(config => opened.includes(config) && isRealFolder(config)) : [];
  const forms = (scan.paths ?? []).map(placeForm);
  // A table entry that names the path still protects it, also when another config folder holds the releasing one.
  const listed = (form: string): boolean =>
    configs.some(config => {
      const place = protectedPlaceAt(config, form);
      return place !== undefined && !('otherFiles' in place.name);
    });
  const madeByMkdir = (path: string): boolean => {
    const form = placeForm(path);
    if (listed(form)) return false;
    return releasing.some(config =>
      isConfigFolder(config, form)
        ? forms.some(other => inWorkingStateFolder(config, other)) &&
          forms.every(other => fitsSandboxedConfigFolder(config, other))
        : isCreatableWorkingState(config, form) && protectedPlaceAt(config, form) !== undefined
    );
  };
  const paths = (scan.paths ?? []).filter(path => !madeByMkdir(path));
  const named = [...paths, ...scan.writes].filter(path => !scan.readOnly || !isProjectSettingsPath(path));
  const inConfigFolder = (path: string): boolean =>
    configs.some(config => protectedPlaceAt(config, placeForm(path)) !== undefined);
  // The scan names a `.claude` folder itself when a write reaches it whole (`cp x .claude`, `find . -delete`).
  const replaced = [...scan.writes, ...scan.writtenTrees, ...(scan.readOnly ? [] : paths)];
  return (
    named.some(
      path =>
        withinGuarded(guarded, [path]) ||
        inConfigFolder(path) ||
        protectionFor([path], 'write', spellings) !== undefined
    ) ||
    writesLoadedPlace(scan) ||
    replaced.some(
      path =>
        (isClaudeFolderPath(path) && !(onlyInertCommands(scan) && !/[\\/]\.claude[\\/]*$/i.test(path))) ||
        configs.some(config => isConfigFolder(config, placeForm(path)))
    ) ||
    foldersReach(scan, guarded, configFolders) ||
    shellReachesProtected({ script: command, ...scan, paths: named, followed: !scanUnfollowed(scan) }, permissionRoots)
  );
}

const PROGRAM_PREFIX = String.raw`^(?:\w+=\S*\s+)*(?:(?:command|builtin)\s+)?(?:\S*\/)?`;
/** `cp` has no option that changes its sources, so a place it names as a source is only read. */
const COPY_PROGRAM = new RegExp(`${PROGRAM_PREFIX}cp(?:\\s|$)`);
/** Programs that only read what they name; where they write, a redirect, `scan.writes` lists the destination. */
const READ_PROGRAM = new RegExp(`${PROGRAM_PREFIX}(?:cat|head|tail|wc|grep|rg|jq|diff|ls|stat|file)(?:\\s|$)`);
const GIT_PROGRAM = new RegExp(`${PROGRAM_PREFIX}git\\s+(?:-C\\s+\\S+\\s+)?([a-z-]+)`);
/** git subcommands that change no work-tree file. */
const GIT_INERT = new Set(['add', 'commit', 'status', 'push', 'fetch']);

/** The options of `cp` that leave its sources as they are and make no link to them (`-l`, `-s` do). */
const PLAIN_COPY_LETTERS = 'rRapfnvi';
const PLAIN_COPY_LONG = new Set(['recursive', 'archive', 'force', 'no-clobber', 'verbose', 'interactive']);

/** Whether every option of a `cp` command is a plain one, read after unquoting; any other option makes it active. */
function copiesPlainly(words: string): boolean {
  const args = words
    .split(/\s+/)
    .map(word => word.replace(/["'\\]/g, ''))
    .slice(1);
  for (const arg of args.slice(args.findIndex(word => /^cp$|\/cp$/.test(word)) + 1)) {
    if (arg === '--') return true;
    if (arg.startsWith('--')) {
      if (!PLAIN_COPY_LONG.has(arg.slice(2))) return false;
    } else if (/^-./.test(arg) && ![...arg.slice(1)].every(letter => PLAIN_COPY_LETTERS.includes(letter))) {
      return false;
    }
  }
  return true;
}

/** Whether a command, by its own words, cannot change a file it names. Anything not listed here can. */
function cannotChangeNamedFiles(words: string): boolean {
  if ((COPY_PROGRAM.test(words) && copiesPlainly(words)) || READ_PROGRAM.test(words)) return true;
  const sub = GIT_PROGRAM.exec(words)?.[1];
  if (sub === undefined) return false;
  return GIT_INERT.has(sub);
}

/** Whether every command of the call that is not read-only is one that cannot change a file it names. */
function onlyInertCommands(scan: ShellScan): boolean {
  const acting = scan.commands.filter(entry => !entry.readOnly);
  return acting.length > 0 && acting.every(entry => cannotChangeNamedFiles(entry.words));
}

/**
 * Whether a command that is not read-only names a project place Claude loads or runs next time, or writes one. A
 * place named in a call whose every acting command is inert (stage, commit, push, a copy, a read) does not count, so
 * committing an edited skill or `.mcp.json` stays quiet; one other command and every named place counts.
 */
function writesLoadedPlace(scan: ShellScan): boolean {
  if (realWrites(scan.writes).some(path => isProjectLoadedPath(path))) return true;
  if (scan.writtenTrees.some(path => isProjectLoadedPath(path))) return true;
  // A git form the scan does not list (`--outpu=`, `-o<file>`) is not known to only read, whatever the scan assumed;
  // it can only be judged by what its words name.
  if (scan.commands.some(entry => entry.gitUnlisted !== undefined && namesLoadedPlace(entry.words))) return true;
  // A call is never quieter than the parts of it that are not a read, an inert git form or a script run: those are
  // set aside (`remainderOf`) and the rest is judged as a call of its own.
  const rest = remainders.get(scan.commands);
  if (rest === 'none') return false;
  const judged = rest ?? scan;
  if (judged.readOnly || onlyInertCommands(judged)) return false;
  // A glob is reduced to its folder by the scan, so the words of the commands that may change files are read for it.
  const globbed = judged.commands
    .filter(entry => !entry.readOnly && !cannotChangeNamedFiles(entry.words))
    .some(entry => unquotedWords(entry.words).some(globMayNameLoadedFile));
  return globbed || [...(judged.writtenPlaces ?? []), ...(judged.paths ?? [])].some(path => isProjectLoadedPath(path));
}

/** The scan of what is left of a call once its parts that cannot change a place are set aside, or `none` for no part left. */
const remainders = new WeakMap<ShellScan['commands'], ShellScan | 'none'>();

/** Characters that make a call more than a plain chain of commands, which is all `remainderOf` can take apart. */
const NOT_A_PLAIN_CHAIN = /[|<>`$(){}\n\\"'*?[\]~!#&]|&&|\|\|/;

/**
 * The call without its parts that cannot change a place: a read, an inert git form, a script run. Only a plain chain
 * joined by `&&` or `;` is taken apart; any other call is judged whole. Null when nothing is set aside or the rest
 * cannot be scanned.
 */
async function remainderOf(
  command: string,
  startDirectory: string,
  roots: readonly string[]
): Promise<ShellScan | 'none' | null> {
  const joined = command.replace(/&&/g, ';');
  if (NOT_A_PLAIN_CHAIN.test(joined)) return null;
  const parts = joined
    .split(';')
    .map(part => part.trim())
    .filter(part => part !== '');
  const kept = parts.filter(part => !(cannotChangeNamedFiles(part) || onlyRunsScript(part)));
  if (kept.length === parts.length) return null;
  if (kept.length === 0) return 'none';
  return scanShell(kept.join(' && '), startDirectory, roots).catch(() => null);
}

const SCRIPT_RUNNER = new RegExp(`${PROGRAM_PREFIX}(?:node|bash|sh|python3?)\\s+(\\S+)(.*)$`);

/**
 * Whether a command only runs a script that is a loaded place: the place is the first word after the interpreter,
 * with no option before it, and no later word names a place. What the script writes is the sandbox profile's to deny.
 */
function onlyRunsScript(words: string): boolean {
  const match = SCRIPT_RUNNER.exec(words.replace(/["'\\]/g, ''));
  if (match === null) return false;
  const [, script = '', rest = ''] = match;
  return !script.startsWith('-') && namesLoadedPlace(script) && !namesLoadedPlace(rest);
}

/** Syntax that nests a command or changes how quotes pair inside a word: `$(`, `$[`, `$'`, `$"`, `${` beyond a plain name, `<(`, `>(`, a backtick, a backslash-newline. */
const CAN_NEST_OR_REQUOTE = /\$['"([]|\$\{(?!\w+\})|[<>]\(|`|\\\r?\n/;

/**
 * The words of a command as the shell splits them, with a glob character that is quoted or escaped made literal: a
 * quoted `.*` (a sed script, a grep pattern) is text, not a wildcard, and a run of spaces inside quotes is not a
 * word break. A command that can nest a command or change quoting inside a word is split on whitespace only (the old
 * reading), because the shell closes quotes differently there; that asks more, never less. A plain `$NAME` or
 * `${NAME}` is not one: a variable's value is never re-read for quotes.
 */
function unquotedWords(command: string): string[] {
  const whitespaceSplit = (): string[] => command.split(/\s+/).filter(word => word !== '');
  if (CAN_NEST_OR_REQUOTE.test(command)) return whitespaceSplit();
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  const flush = (): void => {
    if (word !== '') words.push(word);
    word = '';
  };
  for (let at = 0; at < command.length; at++) {
    const char = command[at] as string;
    if (quote === null && /\s/.test(char)) {
      flush();
    } else if (quote === null && (char === '"' || char === "'")) {
      quote = char;
    } else if (char === quote) {
      quote = null;
    } else if (char === '\\' && quote !== "'" && at + 1 < command.length) {
      at++;
      word += /[*?[]/.test(command[at] as string) ? 'Q' : (command[at] as string);
    } else {
      word += quote !== null && /[*?[]/.test(char) ? 'Q' : char;
    }
  }
  // A quote that never closes is read differently by the shell; ask on the plain split rather than guess.
  if (quote !== null) return whitespaceSplit();
  flush();
  return words;
}

/** Whether a glob's last segment (`.mcp.jso?`, `.mcp.j*`) can match the name of a loaded project file. */
function globMayNameLoadedFile(path: string): boolean {
  const pattern = basename(path);
  // A wildcard never matches a leading dot, so only a pattern that starts with one can name a dot file.
  if (!pattern.startsWith('.') || !/[*?[]/.test(pattern)) return false;
  const source = pattern
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  try {
    return projectRootFileNames().some(name => new RegExp(`^${source}$`, 'i').test(name));
  } catch {
    return true;
  }
}

/** Whether the scan could not read some part of the command, so what it names is not all it can reach. */
function scanUnfollowed(scan: ShellScan): boolean {
  return (
    scan.unread === true ||
    scan.unreadScript === true ||
    scan.unreadCode === true ||
    scan.commands.some(entry => entry.unread || entry.gitUnlisted)
  );
}

/** Whether a command may read what no tool reads in any mode: the app's own data or a secret store (sandbox.ts). */
function readsSecret(scan: ShellScan, protectedPaths: readonly string[], spellings: GuardSpellings): boolean {
  const named = [...(scan.paths ?? []), ...scan.writes];
  return (
    named.some(
      path => withinGuarded(protectedPaths, [path]) || protectionFor([path], 'read', spellings) !== undefined
    ) || foldersReach(scan, [...protectedPaths, ...secretPaths()])
  );
}

const SESSION_CODE_UNREAD =
  'Runs code written in this session whose contents Desktop could not read, so it asks each time.';

/** Largest session script whose contents are read for a decision; a bigger one is answered call by call. */
const SESSION_BODY_LIMIT = 256 * 1024;

/**
 * The first lines that have the kernel run the file with the system sh or bash, with at most the options -e, -u and -x,
 * none of which makes the shell read code from anywhere but the file. Any other first line is not read.
 */
const SHELL_SHEBANG = /^#!(?:\/bin\/(?:ba)?sh|\/usr\/bin\/env[ \t]+(?:ba)?sh)(?:[ \t]+-[eux]+)?[ \t]*$/;

/** A session script's contents as text bash would read, or null for a file that is too big, binary or not UTF-8. */
async function sessionBodyText(path: string): Promise<string | null> {
  // Without O_NONBLOCK (absent on Windows) opening a named pipe waits until something writes to it.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    // Another name for the same file (a hard link) can be rewritten without naming it.
    if (!info.isFile() || info.nlink > 1 || info.size > SESSION_BODY_LIMIT) return null;
    const bytes = await handle.readFile();
    if (bytes.length > SESSION_BODY_LIMIT || bytes.includes(0)) return null;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    // bash reads a byte order mark as part of the first word, which the scan would not.
    return text.includes('\uFEFF') ? null : text;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Whether `text` redirects or tees to a target that starts with a tilde. The scan places such a target with the tilde
 * already expanded, and `~+`/`~-` name the shell's current and previous folders, so its spelling cannot be checked.
 */
function writesToTilde(text: string): boolean {
  // Every redirect spelling ends in `>`, `&` or `|` (`>`, `>>`, `N>`, `>|`, `&>`, `>&`), and bash joins a line ending in a
  // backslash to the next; a false hit (`cmd | ~/bin/x`) only adds a card.
  return /[>&|](?:\\\n|[\s'"])*~|(?:^|[\s;|&(])tee(?:\s+[^\s;|&]+)*?\s+['"]?~/m.test(text);
}

/** Programs that cannot change a file's contents, apart from a redirect or the files tee names, checked as writes. */
const LEAVES_CONTENTS = new Set([
  'mkdir',
  'touch',
  'chmod',
  'cd',
  'echo',
  'printf',
  'test',
  '[',
  'true',
  ':',
  'tee',
  'wait',
]);

/** Leading words that run the rest of the command as it is, with `timeout` taking a number first. */
const PASS_THROUGH = new Set(['command', 'nohup', 'nice']);

/** The words of a typed command after any `PASS_THROUGH` ones. */
function wordsRun(words: string): string[] {
  const tokens = words.trim().replace(/\s*&$/, '').split(/\s+/);
  for (;;) {
    if (PASS_THROUGH.has(tokens[0] ?? '')) tokens.shift();
    else if (tokens[0] === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(tokens[1] ?? '')) tokens.splice(0, 2);
    else return tokens;
  }
}

/** A script's name as typed, without a leading `./`. */
const plainName = (name: string): string => name.replace(/^(\.\/)+/, '');

/** The words after the script when `tokens` run one of `names`, by name or through a shell or `source`; else null. */
function argumentsTo(tokens: readonly string[], names: ReadonlySet<string>): string[] | null {
  const [first = '', second = ''] = tokens;
  if (names.has(plainName(first))) return tokens.slice(1);
  const program = first.split(/[/\\]/).pop() ?? '';
  return ['bash', 'sh', 'source', '.'].includes(program) && names.has(plainName(second)) ? tokens.slice(2) : null;
}

/** Whether a typed command runs `file` with arguments; redirects are none. */
function passesArguments(typed: ShellScan, file: SessionScriptBody): boolean {
  const names = new Set([plainName(file.name)]);
  return typed.commands.some(entry => {
    const rest = argumentsTo(wordsRun(entry.words), names)?.join(' ') ?? '';
    return rest.replace(/(^|\s)(\d*|&)(>>|>\||>&|<&|<<<|<>|>|<)\s*("[^"]*"|'[^']*'|[^\s("'])+/g, '').trim() !== '';
  });
}

/**
 * Whether every typed command other than the runs of the listed files leaves file contents alone: read-only by the
 * scan, or on `LEAVES_CONTENTS` by its bare name. A run may follow `PASS_THROUGH` words. Any other program (`find -exec`, xargs, a script that was there before the session,
 * git with its hooks) may rewrite a listed file before it runs, whether or not the scan sees a write. A git or gh
 * command counts as a run when every listed file is a hook. With no file listed there are no contents to change.
 */
function typedLeavesCodeAlone(typed: ShellScan, files: readonly SessionScriptBody[]): boolean {
  if (files.length === 0) return true;
  const onlyHooks = files.every(file => file.hook);
  const names = new Set(files.map(file => plainName(file.name)));
  return typed.commands.every(entry => {
    const tokens = wordsRun(entry.words);
    const [first = ''] = tokens;
    const program = first.split(/[/\\]/).pop() ?? '';
    // Only a bare name finds the builtin or system program; `./bin/touch` may be anything.
    if (entry.readOnly || LEAVES_CONTENTS.has(first)) return true;
    if (argumentsTo(tokens, names) !== null) return true;
    return (program === 'git' || program === 'gh') && onlyHooks;
  });
}

/** The folders of `outside` a script may write in, delete from, or write above. */
function placesWrittenOutside(scan: ShellScan, outside: readonly string[]): string[] {
  const written = [...(scan.writtenPlaces ?? scan.paths ?? []), ...scan.writes, ...scan.writtenTrees];
  return outside.filter(directory => written.some(place => isWithin(directory, place) || isWithin(place, directory)));
}

/**
 * The floor items a script's scan gives, for a typed command and for the contents of a script it runs alike.
 * `outside`: the folders it reaches outside the shared ones.
 */
async function scanFloorReasons(
  script: string,
  scan: ShellScan,
  outside: readonly string[]
): Promise<ReturnType<typeof shellFloorReasons>> {
  const reachesOutside = (places: readonly string[]): boolean =>
    outside.some(directory => places.some(place => isWithin(directory, place) || isWithin(place, directory)));
  const writesOutside = placesWrittenOutside(scan, outside).length > 0;
  const impliedPush = await impliedPushDestination(scan);
  return shellFloorReasons({
    script,
    commands: scan.commands.map(entry => ({
      words: entry.words,
      // A deleting part the scan could not place is held whenever the script writes outside at all.
      ...((entry.deletedPlaces ? reachesOutside(entry.deletedPlaces) : entry.deletes && writesOutside)
        ? { deletesOutside: true as const }
        : {}),
      ...(entry.outbound?.target?.kind === 'push'
        ? {
            push: {
              destinations: impliedPush?.entry === entry ? [impliedPush.branch] : entry.outbound.target.destinations,
              force: entry.outbound.target.force,
            },
          }
        : {}),
    })),
    envFiles: scan.envFiles,
    outbound: scan.outbound,
    writes: scan.writes,
  });
}

/** What one session script a call runs holds, and its scan from each folder the call runs it in. */
interface ReadBody {
  file: SessionScriptBody;
  /** Null when the contents cannot be read as text. */
  body: string | null;
  scans: { directory: string; scan: ShellScan | null }[];
  /** `runsComputedCode` of the contents; null when there is no answer. */
  computed: boolean | null;
  /** A check of the contents did not finish, unlike one that finds they do not parse. */
  unfinished: boolean;
}

/** The contents of the session scripts a call runs, each read and scanned once for the reasons and the record alike. */
async function readBodies(files: readonly SessionScriptBody[], roots: readonly string[]): Promise<ReadBody[]> {
  const bodies: ReadBody[] = [];
  for (const file of files) {
    const body = await sessionBodyText(file.path);
    const scans: ReadBody['scans'] = [];
    let unfinished = false;
    for (const directory of body === null ? [] : file.directories) {
      const scan = await scanShell(body ?? '', directory, roots).catch(() => {
        unfinished = true;
        return null;
      });
      scans.push({ directory, scan });
    }
    const computed =
      body === null
        ? null
        : await runsComputedCode(body).catch(() => {
            unfinished = true;
            return null;
          });
    bodies.push({ file, body, scans, computed, unfinished });
  }
  return bodies;
}

/** What the contents write, as far as the scan can place it, also where it could not follow all of them. */
function contentWritesOf(bodies: readonly ReadBody[]): ContentWrite[] {
  return bodies.flatMap(({ scans }) =>
    scans.flatMap(({ scan }) => {
      if (scan === null) return [];
      const plain = gitWritesArePlain(scan.commands, scan);
      return [
        ...scan.writes.map(path => ({ path, kind: 'file' as const, plain })),
        ...scan.writtenTrees.map(path => ({
          path,
          kind: scan.restoredTrees?.includes(path) ? ('restored' as const) : ('tree' as const),
          plain,
        })),
      ];
    })
  );
}

/**
 * Why the session code a call runs outside the full sandbox still needs the user, with a saved OutsideSandbox rule:
 * the same scan a typed command gets, run on the contents of each session-written file the call runs as shell code.
 * Code whose contents cannot be read as one bash script (another interpreter, a folder, a git setting, a binary), a
 * script that runs further session code, and one that deletes recursively give `session-code-unchecked`, which no
 * saved rule covers (decideCall.ts `isOutsideSandboxShell`). Floor items and effects found in the contents are
 * reported under their own codes, as for the typed command. Contents are read at decision time: a background command
 * still running from an earlier call can rewrite a file after this read.
 */
async function sessionBodyReasons(
  script: SessionScriptRun | null,
  /** The contents of `script`'s files. */
  bodies: readonly ReadBody[],
  /** Code the call itself may change before it runs: a git program it supplies, or writes the scan cannot place. */
  callChangesCode: boolean,
  /** The scan of the typed call. */
  typed: ShellScan,
  /** The call's own lookup again, treating `assumed` as written in this session too. */
  lookupAgain: (assumed: readonly string[]) => Promise<SessionScriptRun | null>,
  context: ToolContext,
  protectedPaths: readonly string[],
  spellings: GuardSpellings
): Promise<ShellReason[]> {
  const reasons: ShellReason[] = [];
  // One sentence per code: the first file that gives it names it.
  const add = (reason: ShellReason): void => {
    if (!reasons.some(held => held.code === reason.code)) reasons.push(reason);
  };
  const checks = (sentence: string): void => add(shellReason('session-code-unchecked', sentence, { auto: true }));
  const unread = SESSION_CODE_UNREAD;
  if (callChangesCode || !script || script.bodies.unlisted) checks(unread);
  const files = script?.bodies.files ?? [];
  // Contents are read before the call runs, so they hold only while nothing the call runs can write before them.
  const hooksKnown = new Map<string, Promise<string[]>>();
  const runFolders = [...new Set([...context.roots, ...files.flatMap(file => file.directories)])];
  const writesRunCode = async (written: string): Promise<boolean> => {
    // bash expands a pattern, brace, tilde or variable in a write target, so its spelling says nothing about the file.
    if (/[*?[\]{}~$`]/.test(written)) return true;
    // Through any symlink, as the run files are.
    const physical = await physicalTarget(written).catch(() => written);
    if (
      [written, physical].some(
        path => files.some(file => isWithin(path, file.path)) || /(^|[/\\])(\.git|\.husky)([/\\]|$)/.test(path)
      )
    ) {
      return true;
    }
    // The name written, which may be a link in a hooks folder to a file elsewhere.
    const named = join(await physicalTarget(dirname(written)).catch(() => dirname(written)), basename(written));
    // A repository may keep its hooks anywhere (`core.hooksPath`): the one written in, or one the call works in.
    for (const place of [physical, named, ...runFolders]) {
      const folders = await gitHooksFolders(place, hooksKnown);
      if (folders.some(folder => isWithin(folder, physical) || isWithin(physical, folder) || isWithin(folder, named))) {
        return true;
      }
    }
    return false;
  };
  const anyWritesRunCode = async (paths: readonly string[]): Promise<boolean> => {
    for (const path of paths) if (await writesRunCode(path)) return true;
    return false;
  };
  if (!typedLeavesCodeAlone(typed, files) || (await anyWritesRunCode([...typed.writes, ...typed.writtenTrees]))) {
    checks(unread);
  }
  for (const { file, body, scans, computed } of bodies) {
    const firstLine = body?.split('\n', 1)[0] ?? '';
    if (body === null || (file.runs === 'direct' && firstLine.startsWith('#!') && !SHELL_SHEBANG.test(firstLine))) {
      checks(unread);
      continue;
    }
    if (refusedShellCommand(body)) {
      checks(`Runs ${file.name}, written in this session, which holds a command Desktop refuses.`);
      continue;
    }
    // A shell or interpreter the script starts on a name built at run time may run session code no one listed.
    if (writesToTilde(body) || computed !== false) {
      checks(unread);
      continue;
    }
    if (passesArguments(typed, file) && (await readsArguments(body))) checks(unread);
    for (const { directory, scan } of scans) {
      if (scan === null || scanNotFullyRead(scan) || scanWritesUnread(scan)) {
        checks(unread);
        continue;
      }
      const writes = [...scan.writes, ...scan.writtenTrees];
      // With more than one file to run, an earlier one may change a later one in ways the scan does not report
      // (git rewriting the work tree), so each must only read. A file that writes code the call runs is not read.
      if ((files.length > 1 && !scan.readOnly) || (await anyWritesRunCode(writes))) checks(unread);
      // What the contents write counts as session-written for this lookup, so a script that writes a file and runs it
      // is seen running session code. It is recorded for later calls only when the call runs (`recordContentWrites`).
      const nested = await sessionScriptRun(body, directory, context.sessionId, scan.writes, writes).catch(
        () => undefined
      );
      if (nested !== null) checks(unread);
      if (scan.commands.some(entry => entry.deletes)) {
        checks(`Runs ${file.name}, written in this session, which deletes files recursively.`);
      }
      const permissionRoots = context.uncoverablePaths ?? [];
      const writesProtected =
        !scan.readOnly &&
        reachesProtected(
          body,
          { ...scan, paths: scan.writtenPlaces ?? scan.paths },
          protectedPaths,
          permissionRoots,
          spellings,
          // The contents run outside the sandbox, so no Seatbelt profile releases a working-state folder.
          false
        );
      if (writesProtected || readsSecret(scan, protectedPaths, spellings)) {
        add(
          shellReason(
            'protected-location',
            `Runs ${file.name}, written in this session, which reaches a location Desktop protects or a file that usually holds secrets.`,
            { auto: true, full: true }
          )
        );
      } else if (scan.envFiles.length > 0) {
        // As for the typed command, only reading a .env file does not stop Full access.
        checks(`Runs ${file.name}, written in this session, which reads a file that usually holds secrets.`);
      }
      for (const [code, sentence] of await scanFloorReasons(body, scan, scan.directories)) {
        add(shellReason(code, `In ${file.name}: ${sentence}`, { auto: true, full: true }));
      }
      for (const [code, sentence] of shellEffectReasons(scan.commands)) {
        add(shellReason(code, `In ${file.name}: ${sentence}`, { auto: true }));
      }
      if (scan.outbound.length > 0) {
        add(shellReason('outbound', `In ${file.name}: Can send data off this computer (${scan.outbound.join(', ')}).`));
      }
    }
  }
  // A file the contents write that the call then runs, which was not session code before the call.
  const contentWrites = contentWritesOf(bodies);
  if (contentWrites.length > 0) {
    const again = await lookupAgain(contentWrites.map(write => write.path)).catch(() => undefined);
    const runs = (found: SessionScriptRun): string[] => [...found.names, ...found.hooks.map(([hook]) => hook)];
    const known = new Set(script ? runs(script) : []);
    if (again === undefined || (again && runs(again).some(name => !known.has(name)))) {
      checks(unread);
    }
  }
  return reasons;
}

/** Records what the contents an approved call runs write, so a later call that runs one of those files sees it. */
export async function recordContentWrites(context: ToolContext, key: PlanKey): Promise<void> {
  for (const { path, kind, plain } of takeContentWrites(key)) {
    if (kind === 'file') await recordSessionWrite(context, path, { plain });
    else await recordSessionTreeWrite(context, path, { restored: kind === 'restored', fromContents: true });
  }
}

/**
 * `scan` again with the linked read-only places as roots, when `scan` only reads and reached outside. A rescan that
 * does not finish keeps `scan` and says so.
 */
async function withLinkedRoots(
  scan: ShellScan | null,
  command: string,
  startDirectory: string,
  context: ToolContext
): Promise<{ scan: ShellScan | null; unfinished: boolean }> {
  const linked = context.linkedRoots ?? [];
  if (
    !scan ||
    !scan.readOnly ||
    linked.length === 0 ||
    (scan.directories.length === 0 && scan.ungranted.length === 0)
  ) {
    return { scan, unfinished: false };
  }
  let unfinished = false;
  const widened = await scanShell(command, startDirectory, context.roots, undefined, linked).catch(() => {
    unfinished = true;
    return null;
  });
  return { scan: widened?.readOnly ? widened : scan, unfinished };
}

async function readsCatalogedSkills(
  scan: ShellScan,
  context: ToolContext,
  spellings: GuardSpellings
): Promise<boolean> {
  // Whole-tree operands can reach files beyond the individual paths resolved by the scan.
  if (scan.globFolders?.length || scan.dotlessGlobFolders?.length || !context.skills) return false;
  const paths = scan.paths ?? [];
  if (paths.length === 0) return false;
  const skills = await context.skills.available();
  const folders = skills
    .filter(
      skill =>
        skill.source === 'global' &&
        !skill.disableModelInvocation &&
        !skill.untrusted &&
        basename(skill.filePath).toLowerCase() === 'skill.md'
    )
    .flatMap(skill => spellings(dirname(skill.filePath)));
  return (
    paths.some(path => withinGuarded(folders, [path])) &&
    paths.every(path => withinGuarded(folders, [path]) || withinGuarded(context.roots, [path]))
  );
}

async function checkedSkillHelper(
  command: string,
  context: ToolContext
): Promise<(NonNullable<ToolContext['checkedSkillHelper']> & { commands: string[] }) | undefined> {
  if (context.approvalMode !== 'auto' || !context.skills) return;
  const invocation =
    /^bash[ \t]+(\/[a-zA-Z0-9._+/-]+\.sh)(?:[ \t]+([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+))?([ \t]+2>&1)?(?:[ \t]*\|[ \t]*(head|tail)[ \t]+(-[cn])[ \t]+(\d+))?$/.exec(
      command
    );
  if (!invocation) return;
  const [, requested, repository, mergeStderr, filter, filterFlag, filterLimit] = invocation;
  const source = await realpath(requested);
  const catalog = await context.skills.available();
  const folders = await Promise.all(
    catalog
      .filter(
        skill =>
          skill.source === 'global' &&
          !skill.untrusted &&
          !skill.disableModelInvocation &&
          basename(skill.filePath).toLowerCase() === 'skill.md'
      )
      .map(skill => realpath(dirname(skill.filePath)).catch(() => null))
  );
  if (!folders.some(folder => folder && isWithin(join(folder, 'scripts'), source))) return;
  const handle = await open(source, 'r');
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size > 128 * 1024) return;
    const script = await handle.readFile('utf8');
    if (Buffer.byteLength(script) > 128 * 1024) return;
    const checked = await inspectReadOnlySkill(script);
    if (!checked) return;
    const prelude = checked.locals.length ? `unset ${checked.locals.join(' ')}\n` : '';
    const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
    // Execute the checked bytes, so later file edits cannot change the command that runs.
    return {
      command,
      commands: checked.commands,
      program: [
        '/bin/bash',
        '-p',
        '-c',
        quote(prelude + script),
        quote(source),
        ...(repository ? [quote(repository)] : []),
        ...(mergeStderr ? ['2>&1'] : []),
        ...(filter ? ['|', '/usr/bin/' + filter, filterFlag, filterLimit] : []),
      ].join(' '),
    };
  } finally {
    await handle.close();
  }
}

/** Why one part of a script needs a decision of its own, or undefined when the mode may decide it. */
function partAsk(entry: ShellScan['commands'][number]): ApprovalPart['ask'] {
  if (!entry.envFiles?.length) return undefined;
  // Only reading secrets stops 'auto' here.
  return {
    mode: 'auto',
    reason: `Reads ${entry.envFiles.join(', ')}, which usually holds secrets.`,
    kinds: ['env'],
  };
}

// Programs that may follow a push without changing which branch it sends: they only filter or print its output.
const OUTPUT_FILTERS = new Set(['tail', 'head', 'cat', 'grep', 'wc', 'echo', 'printf', 'true']);

/**
 * The branch a forced push that names none sends (`git push --force-with-lease`), read from the
 * repository so the floor can judge it like a named one. Only for a push that runs first, in a
 * script whose other parts only filter or print, so nothing can switch branches or change git's
 * push config before it runs; anything else keeps the destination unknown and the floor holds it.
 */
async function impliedPushDestination(scan: ShellScan): Promise<{ entry: ShellCommand; branch: string } | null> {
  const [entry, ...rest] = scan.commands;
  const target = entry?.outbound?.target;
  if (target?.kind !== 'push' || !target.force || target.destinations.length > 0) return null;
  if (scan.setsEnvironment || formsChangeState(scan) || scan.unreadScript) return null;
  if (!rest.every(other => !other.unread && !other.opaque && OUTPUT_FILTERS.has(other.text.split(' ')[0] ?? ''))) {
    return null;
  }
  const branch = await impliedPushBranch(target);
  return branch ? { entry, branch } : null;
}

/**
 * Whether a call's `unsandboxed: true` is honored. With the full sandbox on, a `bash_execute` leaves it only after a
 * sandboxed run of the same command (same folder, normalized text, this chat) failed with a sandbox denial
 * (sandboxDenialRecord.ts); a first try, or a run that succeeded, stays in the sandbox with no ask. Leaving the guard
 * profile alone, and `bash_background`, are asked as before.
 */
function leavesSandbox(
  input: Record<string, unknown>,
  call: {
    tool: string;
    offered: boolean;
    mode: string | undefined;
    chatId: string | undefined;
    command: string;
    cwd: string | null;
  }
): boolean {
  if (!requestsUnsandboxed(input)) return false;
  // Only Approve for me and Full access try first. Ask already shows a card that says the call leaves the sandbox,
  // and a mode that is not known keeps today's behavior.
  if (!call.offered || call.tool !== 'bash_execute' || (call.mode !== 'auto' && call.mode !== 'full')) return true;
  return call.chatId !== undefined && call.cwd !== null && wasDeniedRecently(call.chatId, call.command, call.cwd);
}

/**
 * The prompt for a shell command, shared by bash_execute and bash_background.
 *
 * The script is parsed here rather than at decision time so the card can say what "always" will
 * cover, and so one reading of the command serves both. A `cwd` outside every granted root is asked
 * about even where commands otherwise run unasked; a script that does not parse is decided by `unreadApproval`.
 */
export async function shellApproval(
  tool: 'bash_execute' | 'bash_background',
  input: Record<string, unknown>,
  context: ToolContext
): Promise<ApprovalPrompt> {
  const command = typeof input.command === 'string' ? input.command : '';
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';

  // Here as well as in run() so the user is never asked to approve a command that is going to
  // be refused anyway - a throw from approval() settles the call without a card.
  const wrapped = doubleWrapRefusal(command);
  if (wrapped) throw new Error(wrapped);

  const detail = [
    cwd ? `$ ${command}\n\nin ${cwd}` : `$ ${command}`,
    ...(tool === 'bash_background' ? ['', 'Keeps running in the background until stopped.'] : []),
  ].join('\n');
  // Keyed on both, and on the exact text, and in a namespace per tool: "always allow" must not
  // carry from `git status` to a longer command sharing that prefix, from one directory to
  // another, or from a 60-second run to leaving the same command running all afternoon. NUL
  // separates the fields because it is the one byte neither of them can contain.
  const key = `${tool}\x00${cwd}\x00${command}`;
  // Left out of the key on purpose: the same command reworded is still the same command.
  const described = typeof input.description === 'string' ? input.description.trim() : '';
  const summary = described ? { summary: described } : {};

  let startDirectory: string;
  // The folder a run records its denials under (the run resolves it the same way), for the try-first check.
  let runDirectory: string | null = null;
  const directories: string[] = [];
  const ungranted: string[] = [];
  try {
    runDirectory = await resolveCwd(input, context.roots, context.workingDirectory);
    startDirectory = await realpathNearest(runDirectory);
  } catch {
    startDirectory = context.workingDirectory ?? context.roots[0] ?? process.cwd();
    const target = resolve(startDirectory, cwd);
    (inUngrantedDistro(target, context.roots) ? ungranted : directories).push(target);
  }

  if (tool === 'bash_execute' && runDirectory && guardOffered(startDirectory)) {
    const helper = await checkedSkillHelper(command, context).catch(() => undefined);
    if (helper) {
      context.checkedSkillHelper = { command: helper.command, program: helper.program };
      return {
        detail,
        ...summary,
        key,
        effects: ['read'],
        allowOnce: true,
        always: {
          namespace: tool,
          commands: [command, ...helper.commands].map(text => ({ text, pattern: text, coverable: false })),
          directories: [],
          followed: true,
        },
      };
    }
  }
  // A scan that runs out of time or throws says nothing about what the command does, unlike one that does not parse.
  let unfinished = false;
  const scanned = await scanShell(command, startDirectory, context.roots).catch(() => {
    unfinished = true;
    return null;
  });
  // A read-only command whose only outside paths are places linked from the shared folders is inside them.
  const { scan, unfinished: rescanUnfinished } = await withLinkedRoots(scanned, command, startDirectory, context);
  if (scan) {
    const rest = await remainderOf(command, startDirectory, context.roots);
    if (rest !== null) remainders.set(scan.commands, rest);
  }
  const offered = sandboxOffered(context, startDirectory);
  const guardable = guardOffered(startDirectory);
  const planKey = { sessionId: context.sessionId, callId: context.callId, tool, cwd, command };
  if (!scan) {
    const escape =
      (offered || guardable) &&
      leavesSandbox(input, {
        tool,
        offered,
        mode: context.approvalMode,
        chatId: context.sessionId,
        command,
        cwd: runDirectory,
      });
    const sandboxed = offered && !escape;
    const plan = sandboxPlanFor({
      offered,
      guardable,
      leaves: escape,
      routedOut: false,
      nesting: false,
    });
    rememberSandboxPlan(planKey, plan);
    const unread = unreadApproval(tool, command, detail, escape ? escapeKey(key) : key, ungranted, [
      startDirectory,
      ...context.roots,
    ]);
    const escapeSentence = escape ? sandboxEscapeSentence(input) : null;
    // A command that cannot be read at all can still name a permission or hook settings file.
    // Inside the full sandbox on macOS the profile's own denies are the check, so the name alone is not a reason to ask;
    // on Linux a call it cannot read asks through `unread-write` below.
    const settingsSentence =
      !sandboxed && namesSettingsPlace(command)
        ? 'Names a permission or hook settings file in a command Desktop cannot read, so it may write there.'
        : null;
    // The hard floor does not depend on the scan: a command padded past the scan's limit, or one that does not
    // parse, still asks when a part of its text is a floor item (`git push --force origin main`, `npm publish`).
    const floorSentences = unreadShellFloor(command, { roots: context.roots, cwd: startDirectory });
    // The scan's own delete reason is lost with the scan, so a part of the text that deletes keeps it.
    const deletesByText = unreadShellParts(command).some(part => deletesFiles(shellWords(part)));
    // An unread command may write, so outside a profile that contains it every mode asks (see unreadWrite below).
    const unreadWrite = !containsUnreadWrites(plan);
    // Session code in a command the scan cannot read cannot be checked either; a failed lookup counts as found.
    const unreadSessionCode =
      !containsSessionCode(plan) &&
      (await sessionScriptRun(command, startDirectory, context.sessionId).catch(() => 'failed' as const)) !== null;
    const lead: { sentence: string; code: ApprovalReasonCode }[] = [
      ...(escapeSentence ? [{ sentence: escapeSentence, code: 'sandbox-escape' as const }] : []),
      ...(unfinished ? [{ sentence: UNFINISHED_SCAN_SENTENCE, code: 'scan-unfinished' as const }] : []),
      ...(settingsSentence ? [{ sentence: settingsSentence, code: 'settings-write-unfollowable' as const }] : []),
      ...floorSentences.map(([code, sentence]) => ({ sentence, code })),
      ...(deletesByText ? [{ sentence: DELETE_SENTENCE, code: 'recursive-delete' as const }] : []),
      ...(unreadWrite ? [{ sentence: UNREAD_WRITE_SENTENCE, code: 'unread-write' as const }] : []),
      ...(unreadSessionCode
        ? [{ sentence: 'Runs code set up in this session outside the sandbox.', code: 'session-code-outside' as const }]
        : []),
      ...(unreadSessionCode ? [{ sentence: SESSION_CODE_UNREAD, code: 'session-code-unchecked' as const }] : []),
    ];
    return {
      ...unread,
      ...summary,
      ...(lead.length > 0
        ? {
            detail: [unread.detail, ...lead.map(entry => entry.sentence)].join('\n\n'),
            reasons: [...lead.map(entry => entry.sentence), ...(unread.reasons ?? [])],
            reasonCodes: [...lead.map(entry => entry.code), ...(unread.reasonCodes ?? [])],
            effects: [
              ...(escapeSentence ? ['escape' as const] : []),
              ...(unfinished || settingsSentence ? ['protected' as const] : []),
              ...(unreadWrite ? ['unread-write' as const] : []),
              ...(unreadSessionCode ? ['session-code-outside' as const] : []),
              ...(unread.effects ?? []),
            ],
            // Nothing was checked, and the same text may act differently next time, so no chat answer settles it.
            ...(escapeSentence || unfinished ? { allowOnce: true as const } : {}),
          }
        : {}),
      ...(offered ? { sandboxed } : {}),
    };
  }
  const signingRisk = scan.gitSigningRisk === true || scan.commands.some(entry => entry.gitSigningRisk);
  // A command that plainly needs the network, or git that signs (the sandbox blocks the signing agent),
  // runs outside the sandbox, decided as it always was: signing already asks every time.
  const nesting = nestingReason(scan);
  const needsNetwork = offered && (networkReason(scan) !== null || signingRisk);
  const npmPack = needsNetwork && hasNpmPack(scan);
  const packOnlyNetwork = npmPack && !signingRisk && networkReason(scan, false) === null;
  const routedOut = (needsNetwork && !packOnlyNetwork) || nesting !== null;
  const escape =
    (offered || guardable) &&
    !routedOut &&
    leavesSandbox(input, {
      tool,
      offered,
      mode: context.approvalMode,
      chatId: context.sessionId,
      command,
      cwd: runDirectory,
    });
  const sandboxed = offered && !routedOut && !escape;
  // Recorded whether or not the sandbox setting is on, so nesting routing can be counted.
  const sandboxRoute: SandboxRoute | undefined =
    nesting !== null ? 'nesting' : needsNetwork ? (signingRisk ? 'signing' : 'network') : undefined;
  // Design 4.6 step 5. Changes no decision: approval below treats the call as routed outside, which is where it runs
  // whenever the proxy route is off, unavailable or fails.
  const remoteConfig =
    needsNetwork && !signingRisk && nesting === null && scan.commands.some(entry => entry.gitFolder !== undefined)
      ? await remoteUrlsForCall(scan, context)
      : undefined;
  const networkProxyable =
    needsNetwork && !signingRisk && nesting === null && networkNeed(scan, remoteConfig, npmPack) === 'proxyable';
  const planned = {
    offered,
    guardable,
    leaves: escape,
    routedOut: needsNetwork,
    nesting: nesting !== null,
    engineOnly: agentCliOnly(scan, command),
  };
  const nixDaemon = sandboxPlanFor(planned) === 'full' && nixDaemonCall(scan);
  rememberSandboxPlan(planKey, sandboxPlanFor(planned));
  if (nixDaemon) rememberNixDaemonCall(planKey);

  // The program-running settings the call's own words give git, and whether its config writes are git's own.
  const ownGitProgram = gitOwnProgram(scan.commands, scan);
  const plainWrites = gitWritesArePlain(scan.commands, scan);
  // Recorded before the check, so a script written and run by this same command counts.
  for (const written of scan.writes) await recordSessionWrite(context, written, { plain: plainWrites });
  for (const tree of scan.writtenTrees) {
    await recordSessionTreeWrite(context, tree, { restored: scan.restoredTrees?.includes(tree) === true });
  }
  let scriptCheckFailed = false;
  const script = await sessionScriptRun(command, startDirectory, context.sessionId, scan.writes).catch(() => {
    scriptCheckFailed = true;
    return null;
  });
  const gitProgram = gitRunsConfiguredProgram(scan.commands) ?? scan.gitProgram ?? null;
  const protectedPaths = context.protectedPaths ?? [];
  const spellings = guardSpellingsForDecision();
  const seatbeltProfile = sandboxPlanFor(planned) === 'full' && process.platform === 'darwin';
  // The preflight of a pull stopped this exact call earlier in the turn: it asks now, like any write to a place.
  const stoppedBefore = mustAskAgain(context.signal, typeof input.cwd === 'string' ? input.cwd : '', command);
  const touchesProtected =
    stoppedBefore ||
    reachesProtected(command, scan, protectedPaths, context.uncoverablePaths ?? [], spellings, seatbeltProfile);
  // Reading a protected location stops a mode only for a secret (`secret`); what a command may write there stops it.
  const writesProtected =
    stoppedBefore ||
    (touchesProtected &&
      (scan.writtenPlaces === undefined ||
        reachesProtected(
          command,
          { ...scan, paths: scan.writtenPlaces },
          protectedPaths,
          context.uncoverablePaths ?? [],
          spellings,
          seatbeltProfile
        )));
  // A call the user approves on a protected-location card is what they asked for: it runs with no profile.
  // An unlisted git form that names a loaded place is not known to only read it.
  const unlistedLoadedWrite = scan.commands.some(
    entry => entry.gitUnlisted !== undefined && namesLoadedPlace(entry.words)
  );
  const leavesForProtected = writesProtected && (!scan.readOnly || unlistedLoadedWrite || stoppedBefore);
  const sessionHooks = !!script && script.hooks.length > 0;
  // git running a hook or git setting this session set up.
  const sessionGitProgram =
    ownGitProgram !== null ||
    (!!script &&
      (script.hookWrites.length > 0 ||
        script.configWrites.length > 0 ||
        (script.stateChanged && script.hooks.length > 0)));
  // Code this session set up, of any program: a file it wrote that the call runs (including a folder PATH, HOME,
  // XDG_CONFIG_HOME or GIT_DIR is pointed at), a git program it set up, or a check that failed. Asked in Approve for
  // me outside the full sandbox, where it would run with the network and the user's logins.
  const sessionCode = (!!script && script.names.length > 0) || sessionGitProgram || scriptCheckFailed;
  // Only a foreground run can fall back to its plan when the proxy route fails, so bash_background stays outside.
  // Calls that would only fail inside and run twice keep today's route until a later step can serve them.
  const proxyCandidate = networkProxyable && tool === 'bash_execute';
  // The run falls back to the plain guard plan; an agent CLI's guard-engine plan and a protected-location write stay out.
  const routable =
    proxyCandidate &&
    sandboxPlanFor(planned) === 'guard' &&
    !leavesForProtected &&
    (await context.sandboxNetwork?.enabled()) === true;
  // gh is run for the login only for a call that could take the route, names gh or a GitHub remote, and has no other
  // reason to stay outside; without a login, a call that needs one keeps today's route, as with the preference off.
  // `gh auth` signs in, out or switches account, so a login read before it may no longer be the user's.
  if (namesGhAuth(scan)) context.sandboxNetwork?.forgetGithubLogin?.();
  // npm-family installs keep the outside route until one can finish inside (design 4.10; `installsRunInside`).
  const installParts = proxyCandidate ? npmFamilyParts(scan) : [];
  const installs = !proxyCandidate
    ? null
    : ((!installsRunInside() ? installsKeptOutside(installParts) : null) ??
      installDecision(
        command,
        installParts,
        { roots: context.roots, protectedPaths: context.protectedPaths ?? [] },
        installCallFacts(scan, startDirectory, context.roots)
      ));
  const pipTarget = routable && hasPipTargetInstall(scan);
  // The read grant first (design 4.11): a call whose gh parts only read project repositories runs inside with the
  // login kept in the app. `unsandboxed: true` asks for today's route instead, which a call the grant failed needs.
  const githubRead =
    routable &&
    !npmPack &&
    !pipTarget &&
    context.sessionId !== undefined &&
    !requestsUnsandboxed(input) &&
    // As for the login route: no grant for a call that runs code or hooks this session set up, or could not be checked.
    !sessionHooks &&
    !sessionCode &&
    githubReadGrant(
      scan,
      command,
      (await context.sandboxNetwork?.chatScope?.(context.sessionId)) ?? new Set(),
      process.platform,
      remoteConfig
    ) &&
    // The call's rewrite to the app's git server must be the one git applies (design 4.11).
    !(gitGrantFetches(scan) && (await githubUrlsRewritten(scan))) &&
    proxyDeferral(scan, context.roots, { github: true, installs }, undefined, undefined, remoteConfig) === null &&
    (await context.sandboxNetwork?.githubCredentials?.(context.roots).catch(() => false)) === true;
  const loginCandidate =
    routable && !npmPack && !pipTarget && !githubRead && githubLoginUse(scan, remoteConfig) !== 'none';
  const loginShapeAllowed = loginCandidate && githubLoginAllowed(scan, command);
  const githubLogin =
    loginShapeAllowed &&
    // No login for a call that runs code this session set up, nor for one that could not be checked.
    !sessionHooks &&
    !sessionCode &&
    proxyDeferral(scan, context.roots, { github: true, installs }, undefined, undefined, remoteConfig) === null &&
    (await context.sandboxNetwork?.githubCredentials?.(context.roots).catch(() => false)) === true;
  // Logged only: a call kept outside for its shape alone says so (`gh-call-shape`) rather than reading as a missing
  // login. gh is not run to find out: only a login the app already knows is missing keeps `gh-credentials`.
  const githubShapeRefused =
    loginCandidate &&
    !loginShapeAllowed &&
    githubLoginUse(scan, remoteConfig) === 'required' &&
    !namesGhAuth(scan) &&
    context.sandboxNetwork?.githubLoginKnownMissing?.() !== true &&
    proxyDeferral(scan, context.roots, { github: true, installs }, undefined, undefined, remoteConfig) === null;
  const proxyDeferred = proxyCandidate
    ? proxyDeferral(
        scan,
        context.roots,
        { github: githubLogin || githubRead, githubShapeRefused, installs, pipTarget },
        undefined,
        undefined,
        remoteConfig
      )
    : null;
  const proxied = routable && proxyDeferred === null;
  const sandboxOnly = proxied && (pipTarget || npmPack);
  // An approval based on containment must keep the full profile even if its proxy route is lost.
  const stayInSandbox = sandboxOnly || (packOnlyNetwork && sandboxed && !leavesForProtected);
  const launchPlan = stayInSandbox
    ? 'full'
    : sandboxPlanFor(leavesForProtected ? { ...planned, leaves: true } : planned);
  if (leavesForProtected || stayInSandbox) rememberSandboxPlan(planKey, launchPlan);
  if (proxied) {
    rememberProxyRoute(planKey, {
      github: githubLogin,
      ...(pipTarget ? { pipTarget: true } : {}),
      ...(sandboxOnly ? { sandboxOnly: true } : {}),
      // The grant requires a read-only script but for git fetches, which are safe to repeat, so a failed call runs
      // again on the planned route (design 4.11).
      ...(githubRead ? { read: true as const } : {}),
      ...(githubRead && gitGrantFetches(scan) ? { readGit: true as const } : {}),
      ...(installs?.kind === 'inside'
        ? { install: { stores: installs.stores, pnpm: installs.pnpm, sessionCode: !!script || scriptCheckFailed } }
        : {}),
    });
  }
  const unreadWrite = !scan.readOnly && scanWritesUnread(scan) && !containsUnreadWrites(launchPlan);
  const sessionCodeOutside = sessionCode && !containsSessionCode(launchPlan);
  // Read wherever the call runs: what the contents write counts as session code for a later call outside the sandbox.
  const bodies = await readBodies(script?.bodies.files ?? [], context.roots);
  rememberContentWrites(planKey, contentWritesOf(bodies));
  // The typed command's own unfinished scan returned above, with no scan to reach this point.
  const laterScanUnfinished = rescanUnfinished || bodies.some(body => body.unfinished);
  // A failed check already asks and can only be allowed once.
  const sessionBody =
    sessionCodeOutside && !scriptCheckFailed
      ? await sessionBodyReasons(
          script,
          bodies,
          ownGitProgram !== null || scanWritesUnread(scan) || writesToTilde(command),
          scan,
          assumed => sessionScriptRun(command, startDirectory, context.sessionId, scan.writes, assumed),
          context,
          protectedPaths,
          spellings
        )
      : [];
  // A call holding the Nix daemon socket can fetch through the daemon and pass the socket to child processes.
  const contained = (sandboxed || sandboxOnly) && !gitUnread(scan) && !nixDaemon;
  const secret = readsSecret(scan, protectedPaths, spellings);
  // Keep the first read confined. A denied worktree read gets one card on the unsandboxed retry.
  const sandboxedGitRead =
    sandboxed &&
    scan.readOnly &&
    !gitUnread(scan) &&
    scan.commands.some(entry => entry.gitFolder !== undefined) &&
    runDirectory !== null &&
    protectionFor([runDirectory], 'read', spellings) !== undefined &&
    [...(scan.paths ?? []), ...scan.writes].every(path => isWithin(runDirectory, path));
  const writesWhileUnresolved = (context.unresolvedProtectedPaths?.length ?? 0) > 0 && !scan.readOnly;
  const unreachable = [...new Set([...ungranted, ...scan.ungranted])];
  const named = unreachable.filter(
    place => place !== UNNAMED_DISTRO && place !== SYSTEM_DISTRO && place !== WSL_MANAGEMENT
  );
  // An `.env` read by redirect belongs to no one part.
  const partEnvFiles = new Set(scan.commands.flatMap(entry => entry.envFiles ?? []));
  const envScript = scan.envFiles.some(path => !partEnvFiles.has(path));
  // A part that can send data out says so on the card but does not stop auto mode.
  const parts = scan.commands.map(entry => partAsk(entry));
  const gitUnlisted = [...new Set(scan.commands.flatMap(entry => entry.gitUnlisted ?? []))];
  const unfollowable =
    scan.unreadScript === true ||
    (scan.unread === true && !scan.commands.some(entry => entry.refsMovedOnly)) ||
    scan.commands.some(entry => entry.unread && !entry.refsMovedOnly);
  const opaque = gitUnlisted.length > 0 || unfollowable;
  const unchecked = scanUnchecked(scan);
  // The scan cannot rule out a protected write in what it cannot follow, but the command's own words can name one.
  const unfollowed = unchecked || unfollowable || scanUnfollowed(scan);
  // A call that leaves the profile (approved on a protected-location card) is not confined, so its name still counts.
  const confined = contained && !(writesProtected && !scan.readOnly);
  const uncheckedSettingsWrite =
    unfollowed && !scan.readOnly && !confined && (namesSettingsPlace(command) || namesLoadedPlace(command));
  const runsSessionCode = !!script || scriptCheckFailed;
  const partsAsk = parts.some(ask => ask !== undefined && ask.mode !== 'ask');
  const skillRead =
    tool === 'bash_execute' &&
    scan.readOnly &&
    !scan.potentialOutbound &&
    !unchecked &&
    !secret &&
    !runsSessionCode &&
    directories.length === 0 &&
    unreachable.length === 0 &&
    (await readsCatalogedSkills(scan, context, spellings));
  // Every condition that stops a mode is a reason here, so the card, the log and the decision share
  // one source: `scriptAsks` and `scriptAsksInFull` are derived from these flags. The file tools refuse
  // the protected writes, and reads of secrets, in every mode, so 'full' stops for those too.
  const reasonList: ShellReason[] = [
    ...(laterScanUnfinished
      ? [shellReason('scan-unfinished', UNFINISHED_SCAN_SENTENCE, { auto: true, full: true })]
      : []),
    // Asks in Ask and Approve for me; Full access runs it (the `escape` effect in permissions/decide.ts).
    ...(escape ? [shellReason('sandbox-escape', sandboxEscapeSentence(input), { auto: true })] : []),
    ...(scriptCheckFailed
      ? [
          shellReason(
            'script-unchecked',
            'Could not check whether it runs code written in this session, so it can only be allowed once.'
          ),
        ]
      : []),
    ...(scan.envFiles.length > 0
      ? [
          shellReason('env-file-read', `Reads ${scan.envFiles.join(', ')}, which usually holds secrets.`, {
            auto: envScript,
            autoByPart: partsAsk,
          }),
        ]
      : []),
    ...(scan.outbound.length > 0
      ? [shellReason('outbound', `Can send data off this computer (${scan.outbound.join(', ')}).`)]
      : []),
    // Decided like any other call that can send data off this computer (the `outbound` reason above).
    ...(nixDaemon
      ? [
          shellReason(
            'outbound',
            'This nix call can reach the Nix daemon, which can fetch from the network; programs it starts can too.'
          ),
        ]
      : []),
    ...(scan.commands.some(entry => entry.deletes) ? [shellReason('recursive-delete', DELETE_SENTENCE)] : []),
    ...(script && script.names.length > 0
      ? [
          shellReason(
            'session-code',
            `Runs code from ${script.names.join(', ')}, which ${script.untracked ? 'may have been' : 'was'} written in this session.`
          ),
        ]
      : []),
    ...(sessionCodeOutside
      ? [shellReason('session-code-outside', 'Runs code set up in this session outside the sandbox.', { auto: true })]
      : []),
    ...sessionBody,
    ...(!sessionCodeOutside && sessionHooks
      ? [
          shellReason(
            'git-hooks-changed',
            'Runs git in a repository whose .git or .husky folder was changed in this session.'
          ),
        ]
      : []),
    ...(signingRisk
      ? [
          shellReason(
            'git-signing',
            'Runs git in a form that signs or verifies, which needs fresh consent each time.',
            {
              auto: true,
              full: true,
            }
          ),
        ]
      : []),
    ...(gitProgram
      ? [shellReason('git-program', `Sets ${gitProgram}, which makes git run a program.`, { auto: true })]
      : []),
    ...(scan.gitPathUnplaced
      ? [
          shellReason(
            'git-path-unplaced',
            'Puts a folder on PATH that Desktop cannot place, where git may find a program to run for a git command.',
            { auto: true }
          ),
        ]
      : []),
    ...(scan.remoteTree
      ? [
          shellReason(
            'remote-clone',
            'Clones a repository from another computer, whose files cannot be checked first.',
            { auto: true }
          ),
        ]
      : []),
    ...(!sandboxedGitRead && ((touchesProtected && !skillRead) || secret)
      ? [
          shellReason(
            'protected-location',
            'Reaches a location Desktop protects, such as its own data or permission and hook settings.',
            {
              auto: writesProtected || secret,
              full: (writesProtected && (!scan.readOnly || unlistedLoadedWrite)) || secret,
            }
          ),
        ]
      : []),
    ...(scan.unread || unfollowable
      ? [
          shellReason(
            'unfollowable',
            'Runs a program or builds a path that Desktop cannot follow, so where it acts cannot be checked.',
            // Keep unchecked parts from borrowing a broader shell allowance.
            { auto: unfollowable && !contained, full: unfollowable && !contained }
          ),
        ]
      : []),
    ...(unreadWrite ? [shellReason('unread-write', UNREAD_WRITE_SENTENCE, { auto: true, full: true })] : []),
    ...(gitUnlisted.length > 0
      ? [
          shellReason('git-unlisted', `Runs git in a form Desktop does not list as safe (${gitUnlisted.join(', ')}).`, {
            auto: true,
            full: true,
          }),
        ]
      : []),
    ...(scan.argumentsAfterRedirect
      ? [
          shellReason('redirect-arguments', 'Has arguments written after a redirect, so Desktop asks each time.', {
            auto: true,
            full: true,
          }),
        ]
      : []),
    ...(uncheckedSettingsWrite
      ? [
          shellReason(
            'settings-write-unfollowable',
            'Names a permission or hook settings file in a command Desktop cannot follow, so it may write there.',
            { auto: true, full: true }
          ),
        ]
      : []),
    ...(writesWhileUnresolved
      ? [
          shellReason(
            'protected-unresolved',
            'May write while Desktop cannot resolve a protected folder, so where it writes cannot be checked.',
            { auto: true, full: true }
          ),
        ]
      : []),
    ...(named.length > 0
      ? [
          shellReason(
            'wsl-distro-outside-project',
            `Reaches ${named.map(shownPath).join(', ')}, in a WSL distro this project has no folder in.`,
            { auto: true, full: true }
          ),
        ]
      : []),
    ...(unreachable.includes(UNNAMED_DISTRO)
      ? [
          shellReason(
            'wsl-unnamed-distro',
            'Runs wsl in a distro it does not name, which may be one this project has no folder in.',
            { auto: true, full: true }
          ),
        ]
      : []),
    ...(unreachable.includes(SYSTEM_DISTRO)
      ? [
          shellReason('wsl-system-distro', 'Runs wsl in the WSL system distro, which no project folder is in.', {
            auto: true,
            full: true,
          }),
        ]
      : []),
    ...(unreachable.includes(WSL_MANAGEMENT)
      ? [
          shellReason(
            'wsl-management',
            'Runs wsl with an option that manages WSL itself, such as --shutdown or --unregister.',
            { auto: true, full: true }
          ),
        ]
      : []),
  ];
  // A worktree session reading its own main checkout (`git -C <main> status`, `ls <main>/x`) is
  // not reaching outside the project, so it does not need that folder granted first.
  const main = scan.readOnly && context.workingDirectory ? await mainCheckoutOf(context.workingDirectory) : null;
  const outside = main ? scan.directories.filter(directory => !isWithin(main, directory)) : scan.directories;
  const writtenOutside = placesWrittenOutside(scan, outside);
  for (const [code, sentence] of await scanFloorReasons(command, scan, outside)) {
    reasonList.push(shellReason(code, sentence, { auto: true, full: true }));
  }
  // Report metadata edits for the standing rule without changing how the scan groups those commands.
  for (const [code, sentence] of shellEffectReasons(scan.commands)) {
    const auto =
      code !== 'outbound-write' ||
      shellEffectReasons(scan.commands, { includeThreadMetadata: false }).some(([reason]) => reason === code);
    reasonList.push(shellReason(code, sentence, { auto }));
  }
  const scriptAsks = reasonList.some(reason => reason.stopsAuto);
  const scriptAsksInFull = reasonList.some(reason => reason.stopsFull);
  // A part that sets a variable, or a form that changes state (see `UnlistedForm.changesState`), may change what every
  // later part runs, so none is decided alone.
  // A script unread as a whole has no part the scan can vouch for, so none is decided alone.
  const changesState = scan.setsEnvironment === true || formsChangeState(scan);
  const byPart = !scriptAsks && !scriptAsksInFull && !runsSessionCode && !changesState && scan.unreadScript !== true;
  // A part's own effects (shellEffects.ts) are the only reasons to stop auto that belong to one part alone.
  const partEffects = scan.commands.map(entry => shellEffectReasons([entry]).map(([code]) => code));
  const partEffectCodes = new Set(partEffects.flat());
  // When those are the script's only reasons to stop auto, it is still decided part by part: each part with an
  // effect, or that is not a readable read, needs an allow rule (see ApprovalPrompt.byPartWithRules).
  const byPartWithRules =
    scriptAsks &&
    !scriptAsksInFull &&
    !runsSessionCode &&
    !changesState &&
    scan.unreadScript !== true &&
    reasonList.every(reason => !reason.stopsAuto || partEffectCodes.has(reason.code));
  const reasons = reasonList.map(reason => reason.sentence);
  const codes = reasonList.map(reason => reason.code);
  const partAsks = scan.commands.map((_, index) => (byPart || byPartWithRules ? parts[index] : undefined));
  const needsRules = scan.commands.map(({ readOnly, unread, opaque, coverable }, index) => {
    // The mode never covers a part the scan cannot read, or one whose rule pattern drops what it runs.
    const modeCoverable = readOnly === true && !unread && !opaque && coverable;
    return byPartWithRules && ((partEffects[index] ?? []).length > 0 || !modeCoverable);
  });
  // A part the tool vouches for as a readable read (see ApprovalPrompt.byPartWithRules).
  const vouched = needsRules.map(needsRule => byPartWithRules && !needsRule);
  const effects = shellEffects(reasonList, scan.commands, partAsks, vouched);
  const asks = scriptAsks || parts.some(ask => ask !== undefined && ask.mode !== 'ask');
  const catalogSkillRead = skillRead && !asks && !scriptAsksInFull;
  // A shape allowance stands only for a command whose one reason to ask is that the scan cannot follow it.
  const shapeText =
    opaque &&
    !runsSessionCode &&
    !signingRisk &&
    scan.envFiles.length === 0 &&
    !gitProgram &&
    !scan.gitPathUnplaced &&
    !scan.remoteTree &&
    unreachable.length === 0 &&
    !touchesProtected &&
    !secret &&
    !uncheckedSettingsWrite &&
    !writesWhileUnresolved &&
    !scan.commands.some(entry => entry.deletes)
      ? commandShape(command)
      : null;
  // Only worth keeping when it reads a run-time word, and only in the folder it was allowed in.
  const shape = shapeText?.includes(SHAPE_PLACEHOLDER) ? `${cwd}\x00${shapeText}` : undefined;
  // An exact "always" for the run lapses when the script is written again.
  const baseKey = escape ? escapeKey(key) : key;
  const runKey = script
    ? `${baseKey}\x00${script.generation}`
    : scriptCheckFailed
      ? `${baseKey}\x00unchecked`
      : baseKey;
  if (script && context.sessionId) expectShellRun(runKey, context.sessionId, script.hooks);
  return {
    detail: [detail, ...reasons].join('\n\n'),
    ...summary,
    ...(reasons.length > 0
      ? {
          reasons,
          reasonCodes: codes,
          stopCodes: {
            auto: reasonList.filter(reason => reason.stopsAuto || reason.stopsAutoByPart).map(reason => reason.code),
            full: reasonList.filter(reason => reason.stopsFull).map(reason => reason.code),
          },
        }
      : {}),
    key: runKey,
    ...(effects.call.length > 0 ? { effects: effects.call } : {}),
    ...(catalogSkillRead ? { catalogSkillRead: true as const } : {}),
    ...(asks ? { askInAuto: true as const } : {}),
    ...(scan.readOnly ? { repeatSafe: true as const } : {}),
    // The file tools refuse these writes, and reads of secrets, in every mode, so 'full' stops for them too.
    ...(scriptAsksInFull ? { askInFull: true as const } : {}),
    ...(unchecked ? { unchecked: true as const } : {}),
    ...(scan.potentialOutbound !== false ? { outbound: true as const } : {}),
    // An answer given before signing came into play must not carry over to a call that signs.
    // Leaving the sandbox cannot use a chat allowance. It has a separate Desktop rule.
    ...(scriptCheckFailed || signingRisk || escape || laterScanUnfinished ? { allowOnce: true as const } : {}),
    ...(offered ? { sandboxed: sandboxed || sandboxOnly } : {}),
    ...(proxied ? { sandboxRoute: 'proxy' as const } : sandboxRoute && !stayInSandbox ? { sandboxRoute } : {}),
    ...(networkProxyable ? { networkProxyable: true as const } : {}),
    ...(proxyDeferred ? { proxyDeferred } : {}),
    ...(proxied && githubRead ? { githubGrant: 'read' as const } : {}),
    ...(byPart ? { byPart: true as const } : {}),
    ...(byPartWithRules ? { byPartWithRules: true as const } : {}),
    always: {
      namespace: tool,
      commands: [
        ...scan.commands.map(({ text, always, coverable, words, opaque, expanded }, index) => {
          const ask = partAsks[index];
          const codes = partEffects[index] ?? [];
          const needsRule = needsRules[index];
          const partEffectList = effects.commands[index] ?? [];
          return {
            text,
            pattern: always,
            // An exact "always" for code this session wrote lapses when it is written again (see runKey); a prefix would not.
            coverable: coverable && !runsSessionCode,
            words,
            ...(expanded ? { expanded } : {}),
            ...(opaque ? { opaque } : {}),
            ...(ask ? { ask } : {}),
            ...(needsRule ? { needsRule: { codes } } : {}),
            ...(partEffectList.length > 0 ? { effects: partEffectList } : {}),
          };
        }),
        // After the scan's own parts, since the lists above are indexed by them. Only an exact rule allows one.
        ...(scan.unlistedForms ?? [])
          .filter(form => form.changesState)
          .map(({ text }) => ({ text, pattern: text, coverable: false, words: text })),
      ],
      directories: [...new Set([...directories, ...outside])],
      ...(shape ? { shape } : {}),
      // Data sent off this computer may come from any folder, so every one counts as reached.
      writtenDirectories: [...new Set([...directories, ...(scan.outbound.length > 0 ? outside : writtenOutside)])],
      paths: scan.paths ?? [],
      ...(scan.globFolders ? { globFolders: scan.globFolders } : {}),
      ...(scan.dotlessGlobFolders ? { dotlessGlobFolders: scan.dotlessGlobFolders } : {}),
      writes: scan.writes,
      writtenTrees: scan.writtenTrees,
      ...(unfollowed ? {} : { followed: true as const }),
      ungranted: unreachable,
    },
  };
}

/** One reason a shell command asks, with the modes it stops; context-only reasons stop neither. */
type ShellReason = {
  code: ApprovalReasonCode;
  sentence: string;
  stopsAuto: boolean;
  stopsFull: boolean;
  /** Stops 'auto' only through a part's own ask, which is decided part by part rather than for the script. */
  stopsAutoByPart: boolean;
};

/**
 * The effects of a shell call, per sub-command and for the call as a whole (permissions/decide.ts).
 * A reason a sub-command's own words give is that sub-command's; a part's `.env` ask is a secret read
 * there; the rest of the reasons that stop a mode hold for the call. `effectOfCode`
 * (permissions/decideInputs.ts) gives the effect of each code.
 */
function shellEffects(
  reasonList: readonly ShellReason[],
  commands: readonly ShellCommand[],
  partAsks: readonly (ApprovalPart['ask'] | undefined)[],
  vouched: readonly boolean[]
): { commands: Effect[][]; call: Effect[] } {
  const effectOf = (code: ApprovalReasonCode): Effect | null => {
    if (code === 'outbound-write' && reasonList.some(reason => reason.code === code)) return 'remote-write';
    return effectOfCode(code, {
      auto: reasonList.some(reason => reason.code === code && (reason.stopsAuto || reason.stopsAutoByPart)),
      full: reasonList.some(reason => reason.code === code && reason.stopsFull),
    });
  };
  const placed = new Set<ApprovalReasonCode>();
  const own = commands.map((entry, index) => {
    // The words alone: a forced push and a delete outside the folders stay with the call (design section 6.1).
    const words = [
      ...shellFloorReasons({ commands: [{ words: entry.words }], envFiles: [], outbound: [], writes: [] }),
      ...shellEffectReasons([entry]),
    ]
      .map(([code]) => code)
      .filter(code => code !== 'force-push');
    const effects: Effect[] = [];
    for (const code of words) {
      const effect = effectOf(code);
      if (effect === null) continue;
      placed.add(code);
      effects.push(effect);
    }
    if (partAsks[index]) {
      effects.push('secret-read');
      placed.add('env-file-read');
    }
    return effects;
  });
  const call = [...new Set(reasonList.map(reason => reason.code))]
    .filter(code => !placed.has(code))
    .map(effectOf)
    .filter((effect): effect is Effect => effect !== null);
  return { commands: guardBesideEffects(own, vouched), call };
}

const UNFINISHED_SCAN_SENTENCE = 'Desktop could not finish checking this command, so it asks each time.';

/** The card's reason for `unread-write`. */
const UNREAD_WRITE_SENTENCE = 'Desktop cannot read everything this command runs, and it is not running in the sandbox.';

/** A run outside the sandbox is filed apart, so an "always" given to the same command sandboxed never covers it. */
function escapeKey(key: string): string {
  return `${key}\x00unsandboxed`;
}

function sandboxEscapeSentence(input: Record<string, unknown>): string {
  const given = input[UNSANDBOXED_REASON_INPUT];
  const why = typeof given === 'string' ? given.trim() : '';
  return `Asks to run outside the sandbox, with network access and writes anywhere you can write${why ? `: ${why}` : '.'}`;
}

const DELETE_SENTENCE = 'Deletes files recursively or forcefully, which cannot be undone.';

function shellReason(
  code: ApprovalReasonCode,
  sentence: string,
  stops: { auto?: boolean; autoByPart?: boolean; full?: boolean } = {}
): ShellReason {
  return {
    code,
    sentence,
    stopsAuto: stops.auto ?? false,
    stopsFull: stops.full ?? false,
    stopsAutoByPart: stops.autoByPart ?? false,
  };
}

/** What `ungranted` holds for a command the scan could not read that may reach a WSL distro. */
export const UNREAD_WSL_COMMAND = 'a WSL distro this command may reach, which the scan could not read';

/**
 * The prompt for a command the scan could not read. Every mode asks because its protected paths cannot
 * be checked. A possible WSL target additionally carries `ungranted`, so no saved grant can cover it.
 */
function unreadApproval(
  tool: string,
  command: string,
  detail: string,
  key: string,
  ungranted: readonly string[],
  places: readonly string[]
): ApprovalPrompt {
  const namesDistro = process.platform === 'win32' && /wsl|\\\\|\/\//i.test(command);
  const mayReachDistro = ungranted.length > 0 || namesDistro || places.some(place => wslLocation(place) !== null);
  // Drawn on the card only in Full access (see fullAccessStopReasons in ChatService); the card otherwise
  // shows the command itself. The reason keeps the call off quick surfaces.
  if (!mayReachDistro) {
    return {
      detail,
      key,
      askInAuto: true,
      askInFull: true,
      reasons: ['Could not read this command, so where it acts cannot be checked.'],
      reasonCodes: ['unreadable'],
      effects: ['unverifiable'],
      unchecked: true,
    };
  }
  const reason = 'Could not read this command, so it may reach a WSL distro this project has no folder in.';
  return {
    detail: [detail, reason].join('\n\n'),
    reasons: [reason],
    reasonCodes: ['unreadable-wsl'],
    effects: ['consent'],
    key,
    askInAuto: true,
    askInFull: true,
    unchecked: true,
    always: {
      namespace: tool,
      // The parts of the text are listed so an ask or deny rule naming one still applies; none can be allowed.
      commands: [{ text: command, pattern: command, coverable: false, words: command }, ...unreadPartEntries(command)],
      directories: [],
      paths: [],
      ungranted: [...ungranted, UNREAD_WSL_COMMAND],
    },
  };
}

/** The `description` input's schema text, shared with bash_background. */
export const SHELL_DESCRIPTION_HINT =
  'A few plain words on what this command does, in the active voice, for example "Lists the ' +
  'changed files". Shown to the user above the command when they are asked to approve it, so ' +
  'say what it does and do not repeat the command.';

/** Exported so tests can shrink the grace period. */
export const bashExecuteRunOptions: RunOptions = {};

/**
 * The move wiring for one call, or nothing when this build or this context cannot offer it.
 *
 * All four pieces are needed and any of them may be absent outside the chat loop - a tool run
 * from a test has no call to key an offer on, and no registry to put it in.
 */
function movableOptions(
  context: ToolContext,
  started: { command: string; cwd: string; startedAt: string; launch: SandboxedCommand },
  onAdopted?: (child: ChildProcess) => void
): RunOptions {
  const { foreground, background, sessionId, callId } = context;
  if (!foreground || !background || !sessionId || !callId) return {};

  return {
    offerMove: move => foreground.register(sessionId, callId, move),
    adopt: handover => {
      const info = background.adopt({ sessionId, ...started, ...handover, wakeOnExit: true });
      onAdopted?.(handover.child);
      return info;
    },
  };
}

function formatMoved(command: string, cwd: string, info: BackgroundProcessInfo): string {
  return [
    `$ ${command}`,
    `(in ${cwd})`,
    '',
    `[the user moved this command to the background; it is still running as [${info.id}]]`,
    `[bash_output id="${info.id}" returns everything it has printed, including what it printed`,
    'before the move. bash_kill stops it. You are told automatically when it exits, so there is',
    'no need to poll it: carry on, or end your turn if all that is left is waiting for it.]',
  ].join('\n');
}

export const bashExecute: ToolDefinition = {
  schema: {
    name: 'bash_execute',
    description: [
      'Run a bash command on the user machine and return its output.',
      '',
      'The string you pass is handed to bash as it stands and nothing re-parses it afterwards, so',
      'write it the way you would type it at a prompt. Do not put `bash -lc`, `bash -c`, `sh -c`,',
      '`zsh -c` or any other shell in front of it, and do not add an outer layer of quoting to go',
      'with one: that layer is stripped before your script runs, every inner quote then has to be',
      'escaped to survive it, and a command that starts with such a wrapper is refused rather than',
      'run. Pipes, redirects, `&&`, heredocs and multi-line scripts all work as written.',
      '',
      'Pass `cwd` to run somewhere other than the default folder rather than opening with a `cd`.',
      '',
      "Depending on the user's approval setting, they may be shown the exact command and asked to",
      'approve it before it runs, so state plainly what you are about to do and why. A denial is an answer, not an error to work around: do',
      'not rephrase the same command to get past it.',
      '',
      'The command runs as the user, with their full environment: their PATH, git credentials,',
      'gh login and keychain all work, and it can read and write anywhere they can. Only the',
      'working directory must be inside a shared folder - unless the sandbox is on:',
      '',
      SANDBOX_DESCRIPTION,
      '',
      'Use `gh` for GitHub work: PRs, issues, checks and releases. Whenever you mention a PR, issue or',
      'commit, include its URL, and return the PR URL when you open one.',
      '',
      'Use it for git, builds, tests, package managers and system inspection. It blocks until the',
      `command exits or the timeout elapses (default ${DEFAULT_TIMEOUT_MS / 1000}s, max`,
      `${MAX_TIMEOUT_MS / 1000}s), so it is the wrong tool for a dev server, a watcher or anything`,
      'else meant to keep running: start those with bash_background instead.',
      '',
      'Not for reading, searching or editing files: use file_read, grep_search, glob_files and',
      'apply_patch (or file_edit) instead. Independent calls placed in one reply run in parallel, so batch them instead of issuing one per turn.',
      'Use the skill tool by name to load an available skill, including skills stored in Claude config folders.',
      '',
      'Raise `timeout` up front for anything that loops over network calls - a script making one',
      '`gh api` or `curl` call per item will outrun the default long before it is finished.',
      '',
      'Commands must exit on their own. Never use watch flags (-w, --watch) here: use `vitest run` /',
      '`jest --watchAll=false`. pnpm passes flags after the script name to the script, so',
      '`pnpm test -w` runs the tests in watch mode, which is stopped after its first pass.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'The bash command to run, exactly as you would type it at a prompt. Pipes, redirects ' +
            'and chained commands are allowed. Never prefix it with `bash -lc` or another shell, ' +
            'and do not open it with a `cd`: pass the directory as `cwd`.',
        },
        cwd: {
          type: 'string',
          description: [
            'Absolute path to run in. Must be inside a shared folder. Defaults to the first one.',
            'This is how you run somewhere else - always prefer it to a leading `cd`, which is',
            'more likely to interrupt the user for approval.',
          ].join(' '),
        },
        timeout: {
          type: 'number',
          description: `Timeout in milliseconds. Default ${DEFAULT_TIMEOUT_MS}, maximum ${MAX_TIMEOUT_MS}.`,
        },
        description: { type: 'string', description: SHELL_DESCRIPTION_HINT },
        ...UNSANDBOXED_PROPERTIES,
      },
      required: ['command'],
      additionalProperties: false,
    },
  },

  approval(input: Record<string, unknown>, context: ToolContext): Promise<ApprovalPrompt> {
    return shellApproval('bash_execute', input, context);
  },

  async run(input, context) {
    const command = requireString(input, 'command');

    const wrapped = doubleWrapRefusal(command);
    if (wrapped) throw new Error(wrapped);

    const refused = refusalReason(command);
    if (refused) throw new Error(`Refused: this command ${refused}. It was not run.`);

    const cwd = await resolveCwd(input, context.roots, context.workingDirectory);
    shellCommandRan(context);
    const requestedTimeout = optionalNumber(input, 'timeout');
    const timeoutMs = Math.min(Math.max(requestedTimeout ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS);
    if (context.checkedSkillHelper?.command === command) {
      return runPlanned(command, cwd, timeoutMs, context, 'guard', false, false, context.checkedSkillHelper.program);
    }

    const planKey = {
      sessionId: context.sessionId,
      callId: context.callId,
      tool: 'bash_execute',
      cwd: typeof input.cwd === 'string' ? input.cwd : '',
      command,
    };
    const offered = sandboxOffered(context, cwd);
    const plan = takeSandboxPlan(planKey);
    // An agent CLI's `guard-engine` plan keeps its own state writable, which the full profile would not.
    const proxyRoute = takeProxyRoute(planKey);
    const nixDaemon = takeNixDaemonCall(planKey) && plan === 'full';
    await recordContentWrites(context, planKey);
    try {
      // CDPATH from either source of the command's environment (the login shell's and the app's own).
      const cdpath = /\b(cd|pushd)\b/.test(command)
        ? Boolean(process.env.CDPATH || (await resolveLoginShellVariables()).CDPATH)
        : false;
      const pull = plan === 'guard' || plan === 'full' ? readPullCall(command, cwd, cdpath) : null;
      if (pull !== null) {
        // The same route the call takes, so the check fetch reaches the network the way the call itself would.
        const fetchOnce = async (fetchCommand: string): Promise<string> => {
          if (proxyRoute && (plan === 'guard' || proxyRoute.sandboxOnly) && offered && context.sandboxNetwork) {
            const proxied = await runProxied(fetchCommand, cwd, timeoutMs, context, context.sandboxNetwork, proxyRoute);
            if (typeof proxied === 'string') return proxied;
          }
          return runPlanned(fetchCommand, cwd, timeoutMs, context, plan, false, false);
        };
        const verdict = await preflightPull(pull, fetchOnce);
        if (!verdict.start) {
          if (verdict.asksOnRetry) rememberMustAsk(context.signal, planKey.cwd, command);
          return verdict.message;
        }
      }
      let ranTwice = false;
      if (proxyRoute && (plan === 'guard' || proxyRoute.sandboxOnly) && offered && context.sandboxNetwork) {
        const proxied = await runProxied(command, cwd, timeoutMs, context, context.sandboxNetwork, proxyRoute);
        if (typeof proxied === 'string') return proxied;
        context.reportSandboxNetwork?.(proxied);
        if (proxyRoute.sandboxOnly)
          throw new Error(`The sandboxed command could not start with the network proxy (${proxied.fallback}).`);
        ranTwice = proxyRoute.install !== undefined && RAN_BEFORE_FALLBACK.has(proxied.fallback);
      }
      const asked = plan === 'full' && requestsUnsandboxed(input);
      let ended: SandboxRunReport | undefined;
      const watched = asked
        ? {
            ...context,
            reportSandboxRun: (report: SandboxRunReport) => {
              ended = report;
              context.reportSandboxRun?.(report);
            },
          }
        : context;
      const result = await runPlanned(command, cwd, timeoutMs, watched, plan, asked, nixDaemon);
      // Asked to leave the sandbox but not allowed to yet: the model learns why it ran inside, and what to do next.
      if (!asked) return ranTwice ? `${result}\n\n${INSTALL_RAN_TWICE_NOTE}` : result;
      const denied = context.sessionId !== undefined && wasDeniedRecently(context.sessionId, command, cwd);
      const note = ended
        ? ranSandboxedFirstNote({ exitCode: ended.exitCode, denied, unknown: ended.denialCount === null })
        : RAN_SANDBOXED_FIRST_NOTE;
      return `${result}\n\n${note}`;
    } finally {
      // Read again after a `gh auth` call ends, as at its approval; a loose match only costs one more read.
      if (GH_AUTH_WORDS.test(command)) context.sandboxNetwork?.forgetGithubLogin?.();
    }
  },
};

/**
 * Finishes the denial watch of a command moved to the background when it ends, so a refusal it hit still qualifies a
 * later `unsandboxed: true` retry. The run's report line is not written: its call has already returned.
 */
function recordMovedRun(child: ChildProcess, watch: DenialWatch, identity: RunIdentity): void {
  let done = false;
  const finish = (exitCode: number | null): void => {
    if (done) return;
    done = true;
    void sandboxRunResult({ exitCode, stdout: '', stderr: '' }, watch, identity).finally(() => watch.release());
  };
  child.once('exit', code => finish(code));
  child.once('error', () => finish(null));
}

/** Fallback reasons that come after the proxied attempt ran, rather than before it could start. */
const RAN_BEFORE_FALLBACK: ReadonlySet<ProxyFallbackReason> = new Set([
  'refused',
  'sandbox-denied',
  'no-proxy-traffic',
  'network-error',
]);

/** Told to the model after an install ran inside and then again outside (design 4.10), so it knows scripts ran twice. */
export const INSTALL_RAN_TWICE_NOTE =
  'Note: this install ran first inside the sandbox and then again outside it, so its install scripts ran twice.';

/** `gh ... auth` anywhere in a command; see `namesGhAuth` for the scan's exact reading. */
const GH_AUTH_WORDS = /(^|[\s;&|(`])gh\s(.*\s)?auth(\s|$)/;

/** A run of `bash_execute` under the plan approval recorded: the route every call took before the proxy. */
async function runPlanned(
  command: string,
  cwd: string,
  timeoutMs: number,
  context: ToolContext,
  plan: SandboxPlan,
  unsandboxedRequested = false,
  nixDaemon = false,
  program = command
): Promise<string> {
  const launch = await launchCommand(program, context.roots, context.protectedPaths ?? [], cwd, {
    sandboxed: plan === 'full',
    ...(nixDaemon ? { nixDaemon: true } : {}),
    guarded: plan === 'guard' || plan === 'guard-engine',
    ...(plan === 'guard-engine' ? { engineState: true } : {}),
  });
  const startedAt = new Date().toISOString();
  let moved = false;
  let denialWatch: DenialWatch | null = null;
  try {
    const env = await commandEnv(launch);
    denialWatch = launch.denialTag ? await watchDenials(launch.denialTag) : null;
    const began = Date.now();
    const outcome = await runCommand(launch, cwd, env, timeoutMs, context.signal, {
      ...bashExecuteRunOptions,
      ...movableOptions(context, { command, cwd, startedAt, launch }, child => {
        // The watch outlives this call: the registry owns the child now, so the run is recorded when it ends.
        const watch = denialWatch;
        if (launch.sandboxed && watch)
          recordMovedRun(child, watch, { chatId: context.sessionId, command, cwd, roots: context.roots });
        else watch?.release();
        denialWatch = null;
      }),
    });
    const durationMs = Date.now() - began;

    if (outcome.movedToBackground) {
      moved = true;
      context.report?.moved();
      return formatMoved(command, cwd, outcome.movedToBackground);
    }
    const formatted = formatOutcome(command, cwd, timeoutMs, outcome);
    const sandboxRun = launch.sandboxed
      ? await sandboxRunResult(outcome, denialWatch, { chatId: context.sessionId, command, cwd, roots: context.roots })
      : null;
    if (sandboxRun) {
      const { note: _note, ...facts } = sandboxRun;
      context.reportSandboxRun?.({ ...facts, durationMs, unsandboxedRequested });
    }
    return capOutputMiddle(sandboxRun?.note ? `${formatted}\n\n${sandboxRun.note}` : formatted);
  } finally {
    denialWatch?.release();
    // The background registry owns the launch once it has the child, and runs this cleanup
    // itself when the command finally ends.
    if (!moved) await launch.cleanup();
  }
}

/** The report's `unlistedHosts`, left out when the proxy refused no host for being off the list. */
function unlistedOf(connections: Parameters<typeof unlistedHostsOf>[0]): Pick<SandboxNetworkReport, 'unlistedHosts'> {
  const hosts = unlistedHostsOf(connections);
  return hosts.length > 0 ? { unlistedHosts: hosts } : {};
}

/**
 * A run under the full profile with network through the sandbox proxy (design 4.6 step 5). Returns the result, or,
 * when the run is not one to keep (sandboxNetwork.ts `proxiedRunFallback`), what it reached and why it falls back:
 * the caller then runs the call as planned, so the model sees that one result and no failure note or card from
 * this attempt. Its denials are not recorded for the chat, since a late denial note would invite an
 * `unsandboxed: true` retry.
 */
async function runProxied(
  command: string,
  cwd: string,
  timeoutMs: number,
  context: ToolContext,
  network: SandboxNetworkAccess,
  route: ProxyRoute
): Promise<string | (SandboxNetworkReport & { fallback: ProxyFallbackReason })> {
  const identity = { sessionId: context.sessionId, callId: context.callId, project: context.projectDirectory };
  const call = await network.open(
    identity,
    route.github
      ? { github: true, writable: context.roots }
      : route.read
        ? { grant: 'read', ...(route.readGit ? { git: true as const } : {}), writable: context.roots }
        : {}
  );
  if (!call) {
    // The login approval saw may have expired since; the call then runs as planned rather than inside without it.
    const login =
      (route.github || route.read !== undefined) &&
      (await network.githubCredentials?.(context.roots).catch(() => false)) !== true;
    return { networkHosts: [], fallback: login ? 'credentials-unavailable' : 'proxy-unavailable' };
  }
  const installContext = { roots: context.roots, protectedPaths: context.protectedPaths ?? [] };
  const install = route.install ? await installLaunch(route.install.stores, installContext, route.install.pnpm) : null;
  const installReport: Pick<SandboxNetworkReport, 'install'> = route.install
    ? {
        install: {
          proxyWrites: (install?.folders ?? route.install.stores).map(folder => withTilde(folder)),
          sessionCode: route.install.sessionCode,
        },
      }
    : {};
  if (route.install && !install) {
    call.release();
    return { networkHosts: [], fallback: 'launch-failed', ...installReport };
  }
  let launch: SandboxedCommand;
  try {
    const sandboxed = await launchCommand(command, context.roots, context.protectedPaths ?? [], cwd, {
      sandboxed: true,
      network: call.launch,
      ...(install ? { install } : {}),
    });
    launch = {
      ...sandboxed,
      cleanup: async () => {
        call.release();
        await sandboxed.cleanup();
      },
    };
  } catch {
    call.release();
    return { networkHosts: [], fallback: 'proxy-unavailable', ...installReport };
  }
  let denialWatch: DenialWatch | null = null;
  try {
    let outcome: CommandOutcome;
    try {
      const env = await commandEnv(launch, route.pipTarget ? { PIP_NO_CACHE_DIR: '1' } : undefined);
      denialWatch = launch.denialTag ? await watchDenials(launch.denialTag) : null;
      // Not movable: a run in the background could not fall back, so the planned run keeps the move offer.
      outcome = await runCommand(launch, cwd, env, timeoutMs, context.signal, bashExecuteRunOptions);
    } catch (error) {
      // Only a failure to start lands here, so running the call as planned cannot repeat anything.
      if (context.signal.aborted) throw error;
      return { networkHosts: networkHostsOf(call.finish()), fallback: 'launch-failed', ...installReport };
    }
    // An install that exits 0 is still checked for denials (sandboxNetwork.ts `proxiedRunFallback`).
    const denials =
      (outcome.exitCode === 0 && !install) || !denialWatch
        ? null
        : await denialWatch.finish(denialWait(outcome)).catch(() => null);
    const connections = call.finish();
    const requests = call.githubRequests();
    const hosts = networkHostsOf(connections);
    const unlisted = unlistedOf(connections);
    const githubReport: Pick<SandboxNetworkReport, 'github'> = route.read
      ? { github: githubRunReport('read', requests) }
      : {};
    // A stopped call is not run a second time.
    const fallback = context.signal.aborted
      ? null
      : proxiedRunFallback({ outcome, connections, denials, install: install !== null, github: requests });
    if (fallback && !route.sandboxOnly) {
      return { networkHosts: hosts, ...unlisted, fallback, ...installReport, ...githubReport };
    }
    context.reportSandboxNetwork?.({ networkHosts: hosts, ...unlisted, ...installReport, ...githubReport });
    const result = redactLaunchSecrets(formatOutcome(command, cwd, timeoutMs, outcome), call.launch);
    return capOutputMiddle(fallback ? `${result}\n\nSandbox proxy reported ${fallback}.` : result);
  } finally {
    denialWatch?.release();
    await launch.cleanup();
  }
}

/**
 * The main checkout a linked git worktree belongs to, or null when `directory` is not one. Both
 * links must agree: the worktree's `.git` file names `<main>/.git/worktrees/<name>`, and that
 * folder's `gitdir` names the worktree back. The worktree side is writable by this session, but
 * the main checkout's side is outside it, so a forged `.git` file cannot widen what reads go unasked.
 */
export async function mainCheckoutOf(directory: string): Promise<string | null> {
  // A linked worktree's `.git` is a plain file; a symlink would borrow another folder's links.
  if ((await lstat(join(directory, '.git')).catch(() => null))?.isSymbolicLink()) return null;
  const pointer = await readFile(join(directory, '.git'), 'utf8').catch(() => null);
  const gitdir = pointer === null ? undefined : /^gitdir: (.+)$/m.exec(pointer)?.[1]?.trim();
  if (!gitdir) return null;
  const linked = resolve(directory, gitdir);
  const [common, back] = await Promise.all([
    readFile(join(linked, 'commondir'), 'utf8').catch(() => null),
    readFile(join(linked, 'gitdir'), 'utf8').catch(() => null),
  ]);
  if (common === null || back === null) return null;
  const commonDirectory = await realpathNearest(resolve(linked, common.trim()));
  if (basename(commonDirectory) !== '.git') return null;
  if ((await realpathNearest(dirname(linked))) !== join(commonDirectory, 'worktrees')) return null;
  const [named, own] = await Promise.all([
    realpathNearest(resolve(linked, back.trim())),
    realpathNearest(join(directory, '.git')),
  ]);
  return named === own ? dirname(commonDirectory) : null;
}

/**
 * The URLs git will use for the remotes a call's git parts name (design 4.5); undefined when the allowlist cannot be
 * read, so those parts keep their route.
 */
async function remoteUrlsForCall(scan: ShellScan, context: ToolContext): Promise<GitRemoteUrls | undefined> {
  const allowed = await context.sandboxNetwork?.allowedHosts?.(context.projectDirectory ?? context.roots[0] ?? '');
  return allowed ? gitRemoteUrlsFor(scan, allowed) : undefined;
}
