import {
  inheritancePolicy,
  MAX_RESOLVED_DECISIONS,
  MAX_TASK_ATTEMPTS,
  rolePolicySchema,
  rootPolicySchema,
  modelSelectionSchema,
  workerTaskSchema,
  type RolePolicy,
  type RootPolicy,
  type WorkerTask,
  type ModelSelection,
} from '@shared/orchestration';
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { newSessionDefaultsSchema, type NewSessionDefaults } from '@shared/sessionDefaults';
import type {
  ChatApprovalMode,
  ChatMessage,
  ChatProject,
  ChatSession,
  ChatSessionMode,
  ChatSessionOrigin,
  ChatSessionSummary,
  ChatSpawnSuggestion,
  ChatWebParts,
  OrchestratorLabel,
  ReasoningEffortSetting,
} from '@shared/chat';
import { SESSION_TITLE_MAX_LENGTH } from '@shared/chat';
import type { WorkspaceOwner } from '@shared/worktreeRemoval';
import { summarizeSession } from '@shared/agentOutcome';
import { isImportedMessageId, normalizeImportOrigin } from '@shared/claudeImport';
import { normalizeGeneration, type GenerationSettings } from '@shared/generation';
import { storedReasoningEffortSetting } from './reasoningEffort';
import { isPromptCacheTtl, type PromptCacheTtl } from '@bike4mind/common';
import type { ApprovalJournalStore } from './tools/approvalJournal';
import type { TurnMarkerStore } from './turnMarkers';
import type { ChatAllowanceStore, StoredChatAllowances } from './tools/chatAllowances';
import { hasInterruptedWork } from './interruptedWork';
import type { SessionWritesStore, StoredSessionWrites } from './tools/sessionScripts';
import type { LocalUsageScope } from '@shared/usage';
import {
  assertScopeKey,
  DEVICE_LOCAL_SCOPE_KEY,
  migrateLegacySessions,
  sessionScopeKey,
  type SessionScope,
} from './sessionScope';
import { isLocalUsageBucket, sessionUsageBuckets, type LocalUsageBucket } from '../usage/localUsage';
import { STUDIO_BINDINGS_DIRECTORY, StudioFamilyStore } from './studio/StudioFamilyStore';
import { studioIdSchema, type StudioWorkspaceIdentity } from '@shared/studio';

/** Session ids are generated here, but arrive back from the renderer over IPC - see `filePath`. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const UNTITLED = 'New chat';

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_PATTERN.test(id);
}

export type AgentRenameOutcome =
  { ok: true; summary: ChatSessionSummary } | { ok: false; reason: 'user-title' | 'missing' };

/**
 * Whether an agent may replace this session's title. Unlocked and agent-set titles are fair game.
 * A hand rename ('user') never is. A locked title with no recorded source is read by where it
 * came from: on a spawned session it was the spawning agent's choice at creation; on any other
 * it predates `titleSource` and only a hand rename could have locked it, so it is the user's.
 */
export function agentMayRetitle(session: Pick<ChatSession, 'titleLocked' | 'titleSource' | 'origin'>): boolean {
  if (!session.titleLocked || session.titleSource === 'agent') return true;
  if (session.titleSource === 'user') return false;
  return session.origin !== undefined;
}

/**
 * Derive a session title from its first user message, the way the sidebar wants to read:
 * one line, trimmed, ellipsized. Falls back to the placeholder for an empty or blank prompt.
 */
export function deriveTitle(prompt: string): string {
  const oneLine = prompt.replace(/\s+/g, ' ').trim();
  if (!oneLine) return UNTITLED;
  if (oneLine.length <= SESSION_TITLE_MAX_LENGTH) return oneLine;
  return `${oneLine.slice(0, SESSION_TITLE_MAX_LENGTH - 3).trimEnd()}...`;
}

/**
 * A session file as it is stored, which carries a field the rest of the app never sees.
 *
 * `approvalModeLaunch` stamps a 'full' approval mode with the run of the app that chose it.
 * A file written by an earlier run reads back as 'ask' - see `normalizeApprovalMode`.
 * `orchestrate` is not stamped: it stays on across relaunches until the user turns it off. Older
 * files may still carry an `orchestrateLaunch` stamp, which is ignored and dropped on the next write.
 */
type StoredSession = ChatSession & { approvalModeLaunch?: string; loopRunLaunch?: string };

/**
 * The approval mode a stored session actually gets, which is not always the one on disk.
 *
 * 'ask' and 'auto' persist: re-choosing them after every relaunch is exactly the friction this
 * task exists to remove, and both still stop for anything the classifier cannot prove.
 *
 * 'full' does not. It is the mode where nothing stands between a crafted prompt and a read of
 * any file on the machine, and the user's reason for choosing it is almost always a particular
 * piece of work they are sitting and watching. A 'full' that quietly outlived the app it was
 * set in is a different thing from the one they chose, so it reads back as 'ask' - the safest
 * landing, not the next one down. The pill says so on screen the moment they reopen the thread.
 */
function normalizeApprovalMode(value: unknown, stamp: unknown, launchId: string): ChatApprovalMode {
  if (value === 'full') return stamp === launchId ? 'full' : 'ask';
  return value === 'auto' ? 'auto' : 'ask';
}

/**
 * The approval mode a stored session reads back as, and the loop run mode still marked on it. A mode a loop run
 * set is the run's: one written by an earlier launch belongs to a run that died with that launch, so the session
 * reads back as 'ask'. The marker is dropped once the mode no longer matches it (the user changed it).
 */
function restoredLoopRunApproval(
  parsed: StoredSession,
  launchId: string
): { approvalMode: ChatApprovalMode; loopRunApprovalMode?: ChatApprovalMode } {
  const approvalMode = normalizeApprovalMode(parsed.approvalMode, parsed.approvalModeLaunch, launchId);
  const marked = parsed.loopRunApprovalMode;
  if ((marked !== 'auto' && marked !== 'full') || marked !== approvalMode) return { approvalMode };
  if (parsed.loopRunLaunch !== launchId) return { approvalMode: 'ask' };
  return { approvalMode, loopRunApprovalMode: marked };
}

/** Everything about a new session other than its model. */
export interface CreateOptions {
  orchestrationPolicy?: RootPolicy;
  workerSelection?: ModelSelection;
  workerTask?: WorkerTask;
  /**
   * Fixed at creation rather than settable later for a Chat session, because the working
   * directory it names is what the tools have been running in. A Code session CAN arrive
   * without one and be bound afterwards - that is the one direction `mode` and `project`
   * disagree in, and the chip row is what resolves it.
   */
  project?: ChatProject;
  mode?: ChatSessionMode;
  /**
   * Marks a session the agent spawned. Write-once: the spawn caps are counted off it, so a
   * session that could be re-parented could be walked out of them.
   */
  origin?: ChatSessionOrigin;
  /**
   * What a spawned session inherits from its parent, already clamped by the caller. Absent
   * means the mode the user last picked for themselves - see ApprovalModePreference.
   */
  approvalMode?: ChatApprovalMode;
  /** A spawned session's copy of its parent's session-scoped grants; see ChatSession.grantedDirectories. */
  grantedDirectories?: string[];
  /** A name chosen up front, locked exactly as `rename` locks one. */
  title?: string;
  /** A thread to start from: a local copy of a synced web chat (ChatService.continueAsLocalCopy). */
  messages?: readonly ChatMessage[];
  /** Marks a directed session; see ChatSession.productionId. */
  productionId?: string;
  /** A Chat session that is deleted once the user leaves it; see ChatSession.temporary. */
  temporary?: boolean;
}

/** A production id as the compositions routes take it; anything else read back from a file is dropped. */
export function normalizeProductionId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{24}$/.test(value) ? value : undefined;
}

/**
 * Sidebar summaries keyed by each file's size and mtime, kept beside the sessions so listing
 * does not re-read and re-parse every transcript on every refresh. Not a `.json` name, so
 * `list` never mistakes it for a session.
 */
const SUMMARY_INDEX = '.summary-index';
// Bump whenever summarizeSession derives a field differently, or cached summaries keep the old value.
const SUMMARY_INDEX_VERSION = 9;
/** Per-session write records (see tools/sessionScripts), in a folder `list` skips as it is not a `.json` name. */
const SESSION_WRITES = '.session-writes';
/** Per-session "Allow in this chat" records (see tools/chatAllowances), likewise skipped by `list`. */
const CHAT_ALLOWANCES = '.chat-allowances';
/** Per-session approval journals (see tools/approvalJournal), `<id>.jsonl`, likewise skipped by `list`. */
const APPROVAL_JOURNAL = '.approval-journal';
/** One marker per session with a reply in flight (see turnMarkers), `<id>.json`, likewise skipped by `list`. */
const TURN_MARKERS = '.turns';
const LIST_READ_CONCURRENCY = 16;

interface IndexedSummary {
  size: number;
  mtimeMs: number;
  summary: ChatSessionSummary;
  /**
   * hasInterruptedWork for this content, so the sweep reads only the transcripts it flags rather
   * than every one at each start. Turn markers cannot answer this: a queued worker task has no
   * turn, and a session with no marker is left to the last-message fallback. Absent on entries
   * indexed before it was recorded.
   */
  inFlight?: boolean;
}

/**
 * One scope directory as the startup sweep sees it, before anything else in this run reads or
 * writes there. Its reads and writes go straight to that directory: the store's own operations
 * are all waiting on the sweep, so routing these through them would deadlock.
 */
export interface RecoveryScope {
  /**
   * Sessions whose stored transcript shows work in flight (see hasInterruptedWork), from the
   * summary index: only transcripts changed since they were last indexed are read.
   */
  sessionsWithInterruptedWork(): Promise<string[]>;
  /** Sessions with an approval journal left behind. */
  sessionsWithApprovalJournal(): Promise<string[]>;
  /** The journal's text, or null when there is none. */
  readApprovalJournal(id: string): Promise<string | null>;
  deleteApprovalJournal(id: string): Promise<void>;
  /**
   * Each session with a turn marker, mapped to the marker's text, or to null when only a marker
   * write that never finished is there (the turn had not stored anything yet).
   */
  turnMarkers(): Promise<Map<string, string | null>>;
  /** Removes the marker and any unfinished write of one. */
  deleteTurnMarker(id: string): Promise<void>;
  /** Null when the file is missing; throws when it does not parse. */
  read(id: string): Promise<ChatSession | null>;
  write(session: ChatSession): Promise<void>;
}

/** Run once per scope directory and run, before the store first uses it; see RecoveryScope. */
export type ScopeRecovery = (scope: RecoveryScope) => Promise<void>;

interface SummaryIndexFile {
  version: number;
  /** The launch defaults baked into every summary; a change invalidates them all. */
  defaults: string;
  entries: Record<string, IndexedSummary>;
}

/**
 * Each session's local-model usage buckets, keyed and invalidated like SUMMARY_INDEX, so the
 * profile screen re-reads only the transcripts that changed since it last asked.
 */
const LOCAL_USAGE_INDEX = '.local-usage-index';
// Bump whenever sessionUsageBuckets output changes; cached buckets are reused while a file's size and mtime hold.
const LOCAL_USAGE_INDEX_VERSION = 2;

interface IndexedLocalUsage {
  size: number;
  mtimeMs: number;
  buckets: LocalUsageBucket[];
}

export interface LocalUsageScan {
  scope: LocalUsageScope;
  /** `<environment url>\n<account id>` the folder belongs to, for an account scope. */
  account?: string;
  buckets: LocalUsageBucket[];
}

interface LocalUsageIndexFile {
  version: number;
  /** The session model a file without one falls back to; see SummaryIndexFile.defaults. */
  defaults: string;
  entries: Record<string, IndexedLocalUsage>;
}

/** Whether an import wrote its copy, preserved a continuation, or respected conversation/workspace deletion. */
export type PutImportedOutcome = 'written' | 'forked' | 'removed';

/** The guarded removal result, decided while holding the session's write lock. */
export type DeleteImportedOutcome = 'removed' | 'forked' | 'missing';

/** An import ran into an account switch: what it holds belongs to the account it started in. */
export class ImportScopeChangedError extends Error {
  constructor() {
    super('the signed-in account changed during the import');
  }
}

/** True once anything other than the importer has written a message into an imported session. */
export function isForkedImport(session: ChatSession): boolean {
  if (!session.importOrigin) return false;
  return !!session.importOrigin.forkedAt || session.messages.some(message => !isImportedMessageId(message.id));
}

/** Whether a binding's repository and checkout are both still directories; other errors surface. */
async function projectOnDisk(project: ChatProject): Promise<boolean> {
  for (const path of new Set([project.directory, project.workingDirectory])) {
    try {
      if (!(await stat(path)).isDirectory()) return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
  }
  return true;
}

/**
 * Started suggestions kept so a later session_suggestion_update on one can name the child it
 * became; older ones are dropped on the next write.
 */
const MAX_SETTLED_SUGGESTIONS = 20;

function normalizeSuggestions(value: unknown): ChatSpawnSuggestion[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is ChatSpawnSuggestion =>
      !!entry &&
      typeof entry === 'object' &&
      typeof entry.id === 'string' &&
      typeof entry.prompt === 'string' &&
      typeof entry.title === 'string' &&
      (entry.status === 'pending' || entry.status === 'started' || entry.status === 'dismissed')
  );
}

/** What a suggestion list still needs to hold once its outcomes are reported. */
function pruneSuggestions(suggestions: readonly ChatSpawnSuggestion[]): ChatSpawnSuggestion[] {
  const kept = suggestions.filter(entry => entry.status !== 'dismissed' || entry.unreported);
  const settled = kept.filter(entry => entry.status !== 'pending');
  const excess = settled.length - MAX_SETTLED_SUGGESTIONS;
  if (excess <= 0) return kept;
  const dropped = new Set(settled.filter(entry => !entry.unreported).slice(0, excess));
  return kept.filter(entry => !dropped.has(entry));
}

/**
 * A stored project binding, or null when it is not one the tools could be pointed at.
 *
 * `workingDirectory` and `directory` are both required because they are what the tools root
 * themselves at; a partial binding is dropped and the session reads back unbound, which is the
 * safe direction - it loses where it runs, not the conversation.
 */
function normalizeProject(value: unknown): ChatProject | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<ChatProject>;
  if (typeof raw.directory !== 'string' || !raw.directory) return null;
  if (typeof raw.workingDirectory !== 'string' || !raw.workingDirectory) return null;
  return {
    directory: raw.directory,
    name: typeof raw.name === 'string' && raw.name ? raw.name : basename(raw.directory),
    branch: typeof raw.branch === 'string' ? raw.branch : '',
    workspace: raw.workspace === true,
    ...(typeof raw.workspaceBranch === 'string' && raw.workspaceBranch ? { workspaceBranch: raw.workspaceBranch } : {}),
    workingDirectory: raw.workingDirectory,
    contextDirectories: Array.isArray(raw.contextDirectories)
      ? raw.contextDirectories.filter((entry): entry is string => typeof entry === 'string')
      : [],
  };
}

/**
 * A stored spawn lineage, or null when the file does not carry a usable one.
 *
 * A partial record reads back as absent, which makes the session look user-created. That is the
 * safe direction for the caps: it can only ever under-count depth for one session, where the
 * alternative - trusting a half-written record - lets a malformed file claim depth 0 forever
 * and turns the nesting cap off.
 */
function normalizeOrigin(value: unknown): ChatSessionOrigin | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<ChatSessionOrigin>;
  if (typeof raw.parentSessionId !== 'string' || !raw.parentSessionId) return null;
  if (typeof raw.depth !== 'number' || !Number.isFinite(raw.depth) || raw.depth < 1) return null;
  return {
    parentSessionId: raw.parentSessionId,
    depth: Math.floor(raw.depth),
    seedPrompt: typeof raw.seedPrompt === 'string' ? raw.seedPrompt : '',
    ...(raw.kind === 'side-chat' ? { kind: raw.kind } : {}),
  };
}

/** Where the store reads the environment-and-account pair it is currently storing under. */
export type SessionScopeProvider = () => SessionScope | null;

/** The per-session settings `configure` writes together; each field as its own setter takes it. */
export type SessionSettingsChange = {
  model?: string;
  reasoningEffort?: ReasoningEffortSetting;
  promptCacheTtl?: PromptCacheTtl;
  generation?: GenerationSettings;
  approvalMode?: ChatApprovalMode;
};

/**
 * The fields of `settings` that would change `session`. A patch that echoes a current value is a
 * no-op, so a worker's unchanged model queues no new attempt and is not checked as a new pick.
 */
export function unchangedSettingsDropped(session: ChatSession, settings: SessionSettingsChange): SessionSettingsChange {
  const { model, reasoningEffort, promptCacheTtl, generation, approvalMode } = settings;
  const sameGeneration =
    generation !== undefined &&
    JSON.stringify(session.generation ?? null) === JSON.stringify(normalizeGeneration(generation) ?? null);
  return {
    ...(model !== undefined && model !== session.model ? { model } : {}),
    ...(reasoningEffort !== undefined && reasoningEffort !== session.reasoningEffort ? { reasoningEffort } : {}),
    ...(promptCacheTtl !== undefined && promptCacheTtl !== session.promptCacheTtl ? { promptCacheTtl } : {}),
    ...(generation !== undefined && !sameGeneration ? { generation } : {}),
    ...(approvalMode !== undefined && approvalMode !== session.approvalMode ? { approvalMode } : {}),
  };
}

/*
 * One field's change each, shared by its setter and by `configure`. Each edits the session in
 * place and says whether anything changed, which is what decides the write.
 */

function changeModel(session: ChatSession, model: string): boolean {
  if (session.model === model) return false;
  session.model = model;
  session.updatedAt = new Date().toISOString();
  return true;
}

function changeEngine(session: ChatSession, engine: string | undefined): boolean {
  if (session.engine === engine) return false;
  if (engine) session.engine = engine;
  else delete session.engine;
  return true;
}

/** For a session with a worker selection; throws for a canceled task, which cannot restart. */
function changeWorkerModel(session: ChatSession, model: string): boolean {
  if (!session.workerSelection) throw new Error('This session has no worker selection.');
  if (session.workerTask?.state.status === 'canceled') {
    throw new Error('Canceled tasks cannot restart. Create a new task.');
  }
  session.model = model;
  session.workerSelection = { ...session.workerSelection, effectiveModel: model, source: 'escalation' };
  if (session.workerTask) {
    const task = session.workerTask;
    session.workerTask = workerTaskSchema.parse({
      ...task,
      attentionViewed: undefined,
      state: { status: 'queued' },
      attempts: [
        ...task.attempts,
        { id: randomUUID(), model, startedAt: new Date().toISOString(), trigger: 'user-upgrade' },
      ],
    });
  }
  return true;
}

function changeReasoningEffort(session: ChatSession, effort: ReasoningEffortSetting): boolean {
  if (session.reasoningEffort === effort) return false;
  session.reasoningEffort = effort;
  session.updatedAt = new Date().toISOString();
  return true;
}

function changeGeneration(session: ChatSession, generation: GenerationSettings): boolean {
  const next = normalizeGeneration(generation);
  if (JSON.stringify(session.generation ?? null) === JSON.stringify(next ?? null)) return false;
  if (next) session.generation = next;
  else delete session.generation;
  return true;
}

function changePromptCacheTtl(session: ChatSession, ttl: PromptCacheTtl): boolean {
  if (session.promptCacheTtl === ttl) return false;
  session.promptCacheTtl = ttl;
  return true;
}

function changeApprovalMode(session: ChatSession, approvalMode: ChatApprovalMode): boolean {
  session.approvalMode = approvalMode;
  delete session.loopRunApprovalMode;
  return true;
}

/**
 * Where the mode a new conversation starts in is read from and written back to.
 *
 * An interface rather than the class itself so a store can be built without one, which is what
 * a test that does not care about the preference wants: it then starts every session at 'auto'
 * and remembers nothing. See ApprovalModePreference for the live implementation.
 */
export interface ApprovalModeMemory {
  read(): Promise<ChatApprovalMode>;
  record(mode: ChatApprovalMode): Promise<void>;
}

/** The same for the prompt-cache lifetime; see PromptCacheTtlPreference. */
export interface PromptCacheTtlMemory {
  read(): Promise<PromptCacheTtl>;
  record(ttl: PromptCacheTtl): Promise<void>;
}

/** Told after every session file write and removal; see MessageIndexer. Must not throw. */
export type SessionWriteObserver = {
  written(session: ChatSession, scopeKey: string): void;
  removed(id: string, scopeKey: string): void;
};

/**
 * Conversations as one JSON file per session, mirroring the CLI's `~/.bike4mind/sessions`.
 *
 * Local because the completion endpoint this client uses is stateless; see @shared/chat.
 *
 * Local is not the same as unscoped, though: one machine reaches several backends and can be
 * signed in to a different account on each. Given a `scope`, the files therefore live one
 * directory down, per environment-and-account pair - see ./sessionScope. Without one they sit
 * directly in `baseDirectory`, which is what a test that does not care builds and what every
 * install before this looked like on disk.
 */
export class SessionStore implements SessionWritesStore, ChatAllowanceStore, ApprovalJournalStore, TurnMarkerStore {
  private readonly studioFamilies = new StudioFamilyStore();

  /** One preparation - the mkdir, and the legacy migration - per scope directory, not per call. */
  private readonly prepared = new Map<string, Promise<string>>();

  /** Temporary sessions created in this run and the folder each one lives in. */
  private readonly createdTemporary = new Map<string, string>();

  /** The scope directory last resolved, for id-addressed operations only. See `directoryFor`. */
  private lastDirectory: string | null = null;

  /**
   * The tail of each session's read-change-write chain. Every write is a whole-file rewrite, so
   * two overlapping ones lose whichever finished first - and a user starting a suggestion while
   * the reply is still appending is exactly that overlap.
   */
  private readonly writes = new Map<string, Promise<unknown>>();

  /** Import bindings and service cleanup share a lease, always outside the per-session lock. */
  private workspaceBindings: Promise<void> = Promise.resolve();

  withWorkspaceBindings<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.workspaceBindings.then(operation);
    this.workspaceBindings = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /** Per scope directory; see SUMMARY_INDEX. */
  private readonly summaryIndexes = new Map<string, Promise<Map<string, IndexedSummary>>>();
  /** Per scope directory; see LOCAL_USAGE_INDEX. */
  private readonly localUsageIndexes = new Map<string, Promise<Map<string, IndexedLocalUsage>>>();
  private writeObserver: SessionWriteObserver | null = null;
  /** The scan running per scope directory; see localUsage. */
  private readonly localUsageScans = new Map<string, Promise<LocalUsageBucket[]>>();

  /**
   * Told which temporary sessions an earlier run left behind, once per scope folder and run. Not
   * awaited by the store: deleting them goes through the store itself, which is still preparing.
   */
  onTemporaryLeftover?: (ids: string[]) => void;
  private readonly pendingTemporaryDeletion = new Set<string>();

  constructor(
    private readonly baseDirectory: string,
    private readonly defaultModel: string,
    /**
     * Identifies this run of the app. Only 'full' is scoped to it; a test simulates a relaunch
     * by building a second store over the same directory with a different id.
     */
    private readonly launchId: string = randomUUID(),
    /**
     * Read fresh on every operation rather than captured once, so switching environment or
     * account takes effect on the next call - there is nothing to keep in step, and no window
     * in which the sidebar and the files disagree.
     */
    private readonly scope?: SessionScopeProvider,
    /** Absent means no preference is kept and every new conversation starts at 'auto'. */
    private readonly approvalModes?: ApprovalModeMemory,
    /**
     * The effort a session gets when it has chosen none, which is both a new conversation and
     * every conversation written before the setting existed. Read once per launch from the
     * environment, so a benchmark can move every untouched session without a rebuild.
     */
    private readonly defaultReasoningEffort: ReasoningEffortSetting = 'default',
    /** Absent means new conversations start at '5m' and a pick is not remembered. */
    private readonly promptCacheTtls?: PromptCacheTtlMemory,
    /** Absent means nothing is swept: what a stopped host left in flight stays as it was. */
    private readonly recovery?: ScopeRecovery
  ) {}

  /**
   * The directory this call works in, preparing it the first time it is named.
   *
   * With no scope provider this is the base directory and nothing else happens, which is the
   * shape the store had before scoping existed.
   *
   * With one and no current scope, `enumerating` decides. A `list` fails closed and returns
   * nothing: enumeration is the surface that would show one account another's conversations,
   * and "everything in the current scope" has no answer when there is no current scope. An
   * id-addressed call falls back to the scope last resolved, because the only way to be
   * holding a session id is to have listed it while properly scoped, and the call that
   * actually lands here is the tail of a turn still finishing when the user switched
   * environment - that write belongs in the folder its conversation started in, and refusing
   * it would truncate a transcript to protect nothing.
   */
  private async directoryFor(enumerating: boolean): Promise<string | null> {
    if (!this.scope) return this.baseDirectory;

    const scope = this.scope();
    if (!scope) return enumerating ? null : this.lastDirectory;

    // Validated here rather than only where it was derived, for the reason a session id is:
    // this is the sink, and an account id and a URL are both outside input.
    const directory = join(this.baseDirectory, assertScopeKey(sessionScopeKey(scope)));
    const within = relative(resolve(this.baseDirectory), resolve(directory));
    if (!within || within.startsWith('..') || within.includes(sep)) {
      throw new Error('session scope escaped the sessions directory');
    }

    let preparing = this.prepared.get(directory);
    if (!preparing) {
      preparing = this.prepare(directory, !scope.local);
      this.prepared.set(directory, preparing);
    }
    this.lastDirectory = await preparing;
    return this.lastDirectory;
  }

  /**
   * Make a scope's directory and adopt whatever was written before scoping existed.
   *
   * The migration is self-limiting: it moves every loose file out of the base directory, so
   * the scope prepared after this one finds none. Nothing marks it as done, because an empty
   * base directory IS done - a marker could only ever come to disagree with the files.
   */
  private async prepare(directory: string, adoptLegacy: boolean): Promise<string> {
    await mkdir(directory, { recursive: true });
    if (adoptLegacy) await migrateLegacySessions(this.baseDirectory, directory);
    if (this.recovery) {
      try {
        await this.recovery(this.recoveryScope(directory));
      } catch (error) {
        // A sweep that fails must not keep the user out of their conversations.
        console.warn(`SESSIONS: the startup sweep failed for a session folder: ${String(error)}`);
      }
    }
    const leftover = this.onTemporaryLeftover;
    if (leftover) {
      void this.indexedSummaries(directory)
        .then(summaries => {
          // One created in this run is open now, not left behind by an earlier one.
          const ids = summaries
            .filter(summary => summary.temporary && !this.createdTemporary.has(summary.id))
            .map(summary => summary.id);
          if (ids.length > 0) leftover(ids);
        })
        .catch(error => console.warn(`SESSIONS: could not look for leftover temporary chats: ${String(error)}`));
    }
    return directory;
  }

  private recoveryScope(directory: string): RecoveryScope {
    return {
      sessionsWithInterruptedWork: () => this.sessionsWithInterruptedWork(directory),
      sessionsWithApprovalJournal: async () => {
        try {
          const names = await readdir(join(directory, APPROVAL_JOURNAL));
          return names
            .filter(name => name.endsWith('.jsonl'))
            .map(name => name.slice(0, -'.jsonl'.length))
            .filter(isValidSessionId);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw err;
        }
      },
      readApprovalJournal: async id => {
        try {
          return await readFile(this.approvalJournalPath(directory, id), 'utf8');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw err;
        }
      },
      deleteApprovalJournal: id => rm(this.approvalJournalPath(directory, id), { force: true }),
      turnMarkers: () => this.readTurnMarkers(directory),
      deleteTurnMarker: id => this.removeTurnMarker(directory, id),
      read: id => this.read(directory, id),
      write: session => this.write(directory, session),
    };
  }

  private async sessionsWithInterruptedWork(directory: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const index = await this.summaryIndex(directory);
    const ids = entries.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length));
    const found: string[] = [];
    let changed = false;
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        try {
          const indexed = await this.indexEntry(directory, id, index, true);
          if (!indexed) continue;
          changed ||= indexed.changed;
          if (indexed.entry.inFlight) found.push(id);
        } catch {
          // Unreadable here is unreadable to `list` too: the sweep has nothing it could settle in it.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LIST_READ_CONCURRENCY, ids.length) }, worker));
    if (changed) await this.saveSummaryIndex(directory, index);
    return found;
  }

  /**
   * One file's index entry: the cached one while the file's size and mtime still match (and it
   * records `inFlight` when `needInFlight`), otherwise read fresh and put in `index`, with
   * `changed` set so the caller saves it. Null when the file is gone.
   */
  private async indexEntry(
    directory: string,
    id: string,
    index: Map<string, IndexedSummary>,
    needInFlight: boolean
  ): Promise<{ entry: IndexedSummary; changed: boolean } | null> {
    const info = await stat(this.filePath(directory, id));
    const cached = index.get(id);
    if (
      cached &&
      cached.size === info.size &&
      cached.mtimeMs === info.mtimeMs &&
      (!needInFlight || cached.inFlight !== undefined)
    ) {
      return { entry: cached, changed: false };
    }
    const session = await this.read(directory, id);
    if (!session) return null;
    const entry: IndexedSummary = {
      size: info.size,
      mtimeMs: info.mtimeMs,
      summary: summarizeSession(session),
      inFlight: hasInterruptedWork(session),
    };
    index.set(id, entry);
    return { entry, changed: true };
  }

  /**
   * A session id becomes a filesystem path component here, so it is validated at the sink
   * rather than only where it enters: ids round-trip through the renderer, and a caller
   * reaching this with `../auth-vault` would otherwise escape the sessions directory.
   */
  private filePath(directory: string, id: string): string {
    if (!isValidSessionId(id)) throw new Error(`invalid session id: ${id}`);
    return join(directory, `${id}.json`);
  }

  /** Read effective defaults without creating a conversation or recording a preference. */
  async defaultsForNewSession(model?: string, approvalOverride?: ChatApprovalMode): Promise<NewSessionDefaults> {
    const approvalMode = approvalOverride ?? (await this.approvalModes?.read()) ?? 'auto';
    const promptCacheTtl = await this.promptCacheTtls?.read();
    return newSessionDefaultsSchema.parse({
      model: model || this.defaultModel,
      approvalMode,
      reasoningEffort: this.defaultReasoningEffort,
      ...(promptCacheTtl ? { promptCacheTtl } : {}),
    });
  }

  /**
   * `model` is what the caller resolved against the server's catalog; omitting it falls back to
   * the build's preferred model, which is the right answer only until that catalog is readable.
   *
   * The rest arrive as named options rather than as three more positionals, because two of
   * them are independently optional and `create(model, undefined, undefined, origin)` is not a
   * call anyone can read.
   */
  async create(model?: string, options: CreateOptions = {}): Promise<ChatSessionSummary> {
    const directory = await this.directoryFor(false);
    // The one operation with nowhere to fall back to: a new conversation has no scope it
    // already belongs to, so there is no folder to put it in until an account is identified.
    if (!directory) throw new Error('cannot start a conversation while no account is signed in');

    const { project, origin, mode = project ? 'code' : 'chat' } = options;
    // A mode the caller named is a child inheriting its parent's, and is neither read from nor
    // recorded into the preference. Only a conversation the user started themselves reads it.
    const defaults = await this.defaultsForNewSession(model, options.approvalMode);
    const now = new Date().toISOString();
    const session: ChatSession = {
      id: randomUUID(),
      // Left untitled even for a Code session: the project name is already the group header it
      // sits under, so the row itself is still best named after the first thing asked.
      title: options.title ? deriveTitle(options.title) : UNTITLED,
      ...(options.title ? { titleLocked: true } : {}),
      model: defaults.model,
      createdAt: now,
      updatedAt: now,
      mode,
      approvalMode: defaults.approvalMode,
      reasoningEffort: defaults.reasoningEffort,
      ...(defaults.promptCacheTtl ? { promptCacheTtl: defaults.promptCacheTtl } : {}),
      ...(project && mode === 'code' ? { project } : {}),
      ...(options.grantedDirectories?.length ? { grantedDirectories: [...options.grantedDirectories] } : {}),
      ...(origin ? { origin } : {}),
      ...(options.orchestrationPolicy
        ? { orchestrationPolicy: rootPolicySchema.parse(options.orchestrationPolicy) }
        : {}),
      ...(options.workerSelection ? { workerSelection: modelSelectionSchema.parse(options.workerSelection) } : {}),
      ...(options.workerTask ? { workerTask: workerTaskSchema.parse(options.workerTask) } : {}),
      ...(normalizeProductionId(options.productionId) ? { productionId: options.productionId } : {}),
      ...(options.temporary && mode === 'chat' && !options.messages ? { temporary: true as const } : {}),
      messages: options.messages ? structuredClone([...options.messages]) : [],
    };
    const family =
      origin && studioIdSchema.safeParse(origin.parentSessionId).success
        ? await this.studioFamilies.resolve(directory, origin.parentSessionId, id => this.read(directory, id), false)
        : null;
    session.studioWorkspaceId = family?.workspaceId ?? session.id;
    session.studioRootSessionId = family?.rootSessionId ?? session.id;
    // Recorded before the write so the launch scan can never see this file without knowing it is open.
    if (session.temporary) this.createdTemporary.set(session.id, directory);
    try {
      await this.write(directory, session);
    } catch (error) {
      this.createdTemporary.delete(session.id);
      throw error;
    }
    return summarizeSession(session);
  }

  setWriteObserver(observer: SessionWriteObserver | null): void {
    this.writeObserver = observer;
  }

  /** The scope key a scope directory belongs to: its folder name, as directoryFor derives it. */
  private directoryScopeKey(directory: string): string {
    return this.scope ? basename(directory) : 'default';
  }

  private notifyObserver(notify: (observer: SessionWriteObserver) => void): void {
    if (!this.writeObserver) return;
    try {
      notify(this.writeObserver);
    } catch (error) {
      console.warn(`CHAT: a session write observer failed: ${String(error)}`);
    }
  }

  /** Capture identity before an asynchronous operation that must not cross accounts. */
  scopeKey(): string | null {
    if (!this.scope) return 'default';
    const scope = this.scope();
    return scope ? sessionScopeKey(scope) : null;
  }

  async getRolePolicy(): Promise<RolePolicy> {
    const directory = await this.directoryFor(true);
    if (!directory) throw new Error('Choose an account or device-local environment first.');
    try {
      return rolePolicySchema.parse(JSON.parse(await readFile(join(directory, '.role-policy'), 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return inheritancePolicy();
      if (error instanceof SyntaxError || error instanceof z.ZodError) {
        console.warn('Ignoring unreadable role policy; using inheritance defaults.');
        return inheritancePolicy();
      }
      throw error;
    }
  }

  async setRolePolicy(value: RolePolicy): Promise<RolePolicy> {
    const policy = rolePolicySchema.parse(value);
    const scope = this.scopeKey();
    const directory = await this.directoryFor(true);
    if (!directory || this.scopeKey() !== scope) throw new Error('Account changed. Reopen orchestration settings.');
    const temporary = join(directory, `.role-policy-${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(policy), 'utf8');
    await rename(temporary, join(directory, '.role-policy'));
    return policy;
  }

  setOrchestrationPolicy(
    id: string,
    policy: RootPolicy | undefined,
    expectedScope?: string | null
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        if (policy) session.orchestrationPolicy = rootPolicySchema.parse(policy);
        else delete session.orchestrationPolicy;
        return true;
      },
      expectedScope
    );
  }

  /**
   * Record the server's run id on a session's orchestration policy. A no-op unless the policy
   * still belongs to `rootRunId`, so an id minted for a run the user has since turned off and on
   * again never lands on its successor.
   */
  setServerRunId(
    id: string,
    rootRunId: string,
    serverRunId: string,
    expectedScope?: string | null,
    organizationId: string | null = null
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        const policy = session.orchestrationPolicy;
        if (policy?.rootRunId !== rootRunId) return null;
        if (policy.serverRunId === serverRunId && (policy.serverRunOrganizationId ?? null) === organizationId) {
          return null;
        }
        const { serverRunOrganizationId: _previous, ...rest } = policy;
        session.orchestrationPolicy = rootPolicySchema.parse({
          ...rest,
          serverRunId,
          ...(organizationId ? { serverRunOrganizationId: organizationId } : {}),
        });
        return true;
      },
      expectedScope
    );
  }

  /**
   * Forget a server run id the server refused. A no-op unless the policy still holds exactly
   * `refusedRunId`: a refusal that lands after a newer id was minted must not wipe the newer one.
   */
  clearServerRunId(
    id: string,
    rootRunId: string,
    refusedRunId: string,
    expectedScope?: string | null
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        const policy = session.orchestrationPolicy;
        if (policy?.rootRunId !== rootRunId || policy.serverRunId !== refusedRunId) return null;
        const { serverRunId: _refused, serverRunOrganizationId: _payer, ...rest } = policy;
        session.orchestrationPolicy = rootPolicySchema.parse(rest);
        return true;
      },
      expectedScope
    );
  }

  /**
   * Update a run's budget fields on a session's orchestration policy. `undefined` in `patch` clears
   * that field. A no-op unless the policy still belongs to `rootRunId`, as for setServerRunId, and,
   * when `expectedBudget` is given, unless the budget is still that one.
   */
  setRunBudget(
    id: string,
    rootRunId: string,
    patch: Partial<Pick<RootPolicy, 'budgetCredits' | 'budgetPaused' | 'budgetWarnedAt'>>,
    expectedScope?: string | null,
    expectedBudget?: number
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        const policy = session.orchestrationPolicy;
        if (policy?.rootRunId !== rootRunId) return null;
        if (expectedBudget !== undefined && policy.budgetCredits !== expectedBudget) return null;
        const next: Record<string, unknown> = { ...policy, ...patch };
        for (const key of Object.keys(patch) as (keyof typeof patch)[]) {
          if (patch[key] === undefined) delete next[key];
        }
        session.orchestrationPolicy = rootPolicySchema.parse(next);
        return true;
      },
      expectedScope
    );
  }

  setWorkerModel(id: string, model: string, expectedScope: string | null): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => (session.workerSelection ? changeWorkerModel(session, model) : null),
      expectedScope
    );
  }

  updateWorkerTask(
    id: string,
    change: (task: WorkerTask) => WorkerTask,
    expectedScope?: string | null,
    model?: string
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        if (!session.workerTask) return null;
        const previous = session.workerTask;
        const changed = change(previous);
        const attempts =
          changed.attempts.length > MAX_TASK_ATTEMPTS
            ? [changed.attempts[0], ...changed.attempts.slice(1 - MAX_TASK_ATTEMPTS)]
            : changed.attempts;
        const resolvedDecisions = changed.resolvedDecisions.slice(-MAX_RESOLVED_DECISIONS);
        session.workerTask = workerTaskSchema.parse({
          ...changed,
          ...(changed.state !== previous.state ? { attentionViewed: undefined } : {}),
          attempts,
          resolvedDecisions,
        });
        if (model && session.workerSelection) {
          session.model = model;
          session.workerSelection = { ...session.workerSelection, effectiveModel: model, source: 'escalation' };
        }
        return true;
      },
      expectedScope
    );
  }

  async get(id: string): Promise<ChatSession | null> {
    const directory = await this.directoryFor(false);
    return directory ? this.read(directory, id) : null;
  }

  /** `get`, ordered after the writes already queued for the session. */
  getAfterWrites(id: string): Promise<ChatSession | null> {
    return this.serialize(id, () => this.get(id));
  }

  async resolveStudioWorkspace(id: string, expectedScope = this.scopeKey()): Promise<StudioWorkspaceIdentity | null> {
    if (!expectedScope || this.scopeKey() !== expectedScope) return null;
    const directory = await this.directoryFor(true);
    if (!directory || this.scopeKey() !== expectedScope) return null;
    const identity = await this.studioFamilies.resolve(directory, id, ancestor => this.read(directory, ancestor));
    return this.scopeKey() === expectedScope ? identity : null;
  }

  async withStudioSession<T>(id: string, expectedScope: string | null, operation: () => Promise<T>): Promise<T | null> {
    return this.serialize(id, async () => {
      if (!expectedScope || this.scopeKey() !== expectedScope) return null;
      const directory = await this.directoryFor(true);
      if (!directory || this.scopeKey() !== expectedScope) return null;
      try {
        await stat(this.filePath(directory, id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      return operation();
    });
  }

  /**
   * The directory an import started under `scopeKey` may use: that account's, and only while it
   * is still the one signed in. Unlike a turn's tail, an import has no claim on the folder last
   * resolved; it would file one account's history under another.
   */
  private async importDirectory(scopeKey: string | undefined): Promise<string> {
    if (this.scope && scopeKey !== undefined) {
      const current = this.scope();
      if (!current || sessionScopeKey(current) !== scopeKey) throw new ImportScopeChangedError();
    }
    const directory = await this.directoryFor(false);
    if (!directory) throw new Error('cannot import while no account is signed in');
    return directory;
  }

  /** `get` for the importer; see importDirectory. */
  async getImported(id: string, scopeKey?: string): Promise<ChatSession | null> {
    return this.read(await this.importDirectory(scopeKey), id);
  }

  /**
   * Newest first. A file that no longer parses is skipped, not fatal - one bad file must not hide the rest.
   *
   * Only files whose size or mtime changed since the last listing are read; see SUMMARY_INDEX.
   */
  async list(): Promise<ChatSessionSummary[]> {
    const directory = await this.directoryFor(true);
    if (!directory) return [];
    return (await this.indexedSummaries(directory)).filter(summary => !summary.temporary);
  }

  /** Every session in the folder, temporary ones included, newest first; `list` is what the sidebar shows. */
  private async indexedSummaries(directory: string): Promise<ChatSessionSummary[]> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    const index = await this.summaryIndex(directory);
    const ids = entries.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length));
    let changed = false;
    const sessions: (ChatSessionSummary | null)[] = new Array(ids.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const position = next++;
        const id = ids[position];
        try {
          const indexed = await this.indexEntry(directory, id, index, false);
          if (!indexed) continue;
          changed ||= indexed.changed;
          sessions[position] = indexed.entry.summary;
        } catch {
          sessions[position] = null;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LIST_READ_CONCURRENCY, ids.length) }, worker));

    const present = new Set(ids);
    for (const id of index.keys()) {
      if (!present.has(id)) {
        index.delete(id);
        changed = true;
      }
    }
    if (changed) await this.saveSummaryIndex(directory, index);

    return sessions
      .filter((session): session is ChatSessionSummary => session !== null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Temporary sessions currently on disk for the signed-in scope. */
  async temporaryIds(): Promise<string[]> {
    const directory = await this.directoryFor(true);
    if (!directory) return [];
    return (await this.indexedSummaries(directory)).filter(summary => summary.temporary).map(summary => summary.id);
  }

  /**
   * Deletes this run's temporary chats that live in another account's folder than the signed-in one.
   * `deleteSession` refuses another account's scope, so only the files are removed here; a temporary
   * chat has no history entry to clear.
   */
  async removeTemporaryInOtherScopes(): Promise<void> {
    const current = await this.directoryFor(true).catch(() => null);
    for (const [id, directory] of [...this.createdTemporary]) {
      this.createdTemporary.delete(id);
      if (directory === current) continue;
      await rm(this.filePath(directory, id), { force: true });
      await rm(this.sessionWritesPath(directory, id), { force: true });
    }
  }

  /**
   * Marks a temporary session as left. The file stays until `commitTemporaryDeletion`, so Undo can
   * still bring it back. False for any session that is not a temporary one.
   */
  async markTemporaryForDeletion(id: string): Promise<boolean> {
    const session = await this.get(id);
    if (!session?.temporary) return false;
    this.pendingTemporaryDeletion.add(id);
    return true;
  }

  /** Clears the mark; true when the session was still marked. */
  restoreTemporary(id: string): boolean {
    return this.pendingTemporaryDeletion.delete(id);
  }

  /** Whether the session is marked and so due for deletion; a restored one is not. */
  isPendingTemporaryDeletion(id: string): boolean {
    return this.pendingTemporaryDeletion.has(id);
  }

  /** Forgets the mark once the session is gone. */
  clearTemporaryMark(id: string): void {
    this.pendingTemporaryDeletion.delete(id);
  }

  /** Only workspace bindings cross account scopes; conversation contents stay private. */
  async workspaceProjectsExcept(sessionIds: string | readonly string[]): Promise<ChatProject[]> {
    return (await this.workspaceOwnersExcept(sessionIds)).flatMap(owner => (owner.project ? [owner.project] : []));
  }

  /** Folder references cross scopes for preservation; titles stay within the current scope. */
  async workspaceOwnersExcept(sessionIds: string | readonly string[]): Promise<WorkspaceOwner[]> {
    const skipped = new Set((typeof sessionIds === 'string' ? [sessionIds] : sessionIds).map(id => `${id}.json`));
    const currentDirectory = await this.directoryFor(false);
    if (!currentDirectory) throw new Error('No conversation scope is available');
    const entries = await readdir(this.baseDirectory, { withFileTypes: true });
    if (entries.some(entry => entry.isSymbolicLink())) throw new Error('Cannot verify linked conversation storage');
    const directories = [
      this.baseDirectory,
      ...entries
        .filter(entry => entry.isDirectory() && entry.name !== STUDIO_BINDINGS_DIRECTORY)
        .map(entry => join(this.baseDirectory, assertScopeKey(entry.name))),
    ];
    const owners: WorkspaceOwner[] = [];
    const directorySchema = z.string().min(1).refine(isAbsolute);
    const schema = z.object({
      project: z
        .object({ contextDirectories: z.array(directorySchema).optional() })
        .passthrough()
        .nullish(),
      grantedDirectories: z.array(directorySchema).optional(),
      title: z.unknown().optional(),
    });
    for (const directory of directories) {
      for (const name of await readdir(directory)) {
        if (!name.endsWith('.json')) continue;
        if (directory === currentDirectory && skipped.has(name)) continue;
        const record = schema.parse(JSON.parse(await readFile(join(directory, name), 'utf8')));
        const project = record.project == null ? undefined : normalizeProject(record.project);
        if (project === null) throw new Error('Cannot verify all conversation workspaces');
        const directories = [
          ...(project ? [project.directory, project.workingDirectory, ...project.contextDirectories] : []),
          ...(record.grantedDirectories ?? []),
        ];
        if (directories.length === 0) continue;
        owners.push({
          ...(project ? { project } : {}),
          directories: [...new Set(directories)],
          title:
            directory === currentDirectory
              ? (typeof record.title === 'string' && record.title.trim()) || UNTITLED
              : 'Another conversation',
        });
      }
    }
    return owners;
  }

  private summaryIndex(directory: string): Promise<Map<string, IndexedSummary>> {
    let loading = this.summaryIndexes.get(directory);
    if (!loading) {
      loading = this.loadSummaryIndex(directory);
      this.summaryIndexes.set(directory, loading);
    }
    return loading;
  }

  private summaryDefaults(): string {
    return JSON.stringify([this.defaultModel, this.defaultReasoningEffort]);
  }

  private async loadSummaryIndex(directory: string): Promise<Map<string, IndexedSummary>> {
    const index = new Map<string, IndexedSummary>();
    try {
      const parsed = JSON.parse(await readFile(join(directory, SUMMARY_INDEX), 'utf8')) as Partial<SummaryIndexFile>;
      if (parsed.version !== SUMMARY_INDEX_VERSION || parsed.defaults !== this.summaryDefaults()) return index;
      for (const [id, entry] of Object.entries(parsed.entries ?? {})) {
        if (!isValidSessionId(id) || !entry?.summary || typeof entry.size !== 'number') continue;
        // 'full' is scoped to the launch that chose it (see StoredSession), so a summary carrying
        // it from an earlier run is stale by definition.
        if (entry.summary.approvalMode === 'full') continue;
        index.set(id, entry);
      }
    } catch {
      // Missing or unreadable: every file is read once and the index is rebuilt.
    }
    return index;
  }

  private async saveSummaryIndex(directory: string, index: Map<string, IndexedSummary>): Promise<void> {
    const file: SummaryIndexFile = {
      version: SUMMARY_INDEX_VERSION,
      defaults: this.summaryDefaults(),
      entries: Object.fromEntries(index),
    };
    const path = join(directory, SUMMARY_INDEX);
    // Two listings can save at once; a shared temp name would let one rename the other's half-write.
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(file), 'utf8');
      await rename(temporary, path);
    } catch {
      // A cache: failing to save it costs the next listing a re-read, nothing more.
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Usage buckets for every session in the current scope, and its kind. Only transcripts whose size
   * or mtime moved are parsed, each reduced to buckets at once so a first build stays small.
   */
  async localUsage(fresh = false): Promise<LocalUsageScan> {
    const current = this.scope?.();
    const account = current && !current.local ? `${current.environmentUrl}\n${current.accountId}` : undefined;
    const directory = await this.directoryFor(true);
    if (!directory) return { scope: 'none', buckets: [] };
    const scope = this.scope && basename(directory) === DEVICE_LOCAL_SCOPE_KEY ? 'device' : 'account';

    // One scan per folder at a time: two overlapping ones would each prune what the other just indexed.
    let scanning = this.localUsageScans.get(directory);
    if (fresh && scanning) {
      // A running scan may already have passed files saved since; wait it out, then join whatever started after.
      await scanning.catch(() => undefined);
      scanning = this.localUsageScans.get(directory);
    }
    if (!scanning) {
      scanning = this.scanLocalUsage(directory).finally(() => this.localUsageScans.delete(directory));
      this.localUsageScans.set(directory, scanning);
    }
    return { scope, ...(scope === 'account' && account ? { account } : {}), buckets: await scanning };
  }

  private async scanLocalUsage(directory: string): Promise<LocalUsageBucket[]> {
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    const index = await this.localUsageIndex(directory);
    const ids = entries.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length));
    let changed = false;
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const id = ids[next++];
        try {
          const info = await stat(this.filePath(directory, id));
          const cached = index.get(id);
          if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) continue;
          const session = await this.read(directory, id);
          if (session) index.set(id, { size: info.size, mtimeMs: info.mtimeMs, buckets: sessionUsageBuckets(session) });
          else index.delete(id);
          changed = true;
        } catch {
          // Unreadable now: dropped, so a file that recovers is read again rather than trusted.
          if (index.delete(id)) changed = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LIST_READ_CONCURRENCY, ids.length) }, worker));

    const present = new Set(ids);
    for (const id of index.keys()) {
      if (!present.has(id)) {
        index.delete(id);
        changed = true;
      }
    }
    if (changed) await this.saveLocalUsageIndex(directory, index);

    return [...index.values()].flatMap(entry => entry.buckets);
  }

  private localUsageIndex(directory: string): Promise<Map<string, IndexedLocalUsage>> {
    let loading = this.localUsageIndexes.get(directory);
    if (!loading) {
      loading = this.loadLocalUsageIndex(directory);
      this.localUsageIndexes.set(directory, loading);
    }
    return loading;
  }

  private async loadLocalUsageIndex(directory: string): Promise<Map<string, IndexedLocalUsage>> {
    const index = new Map<string, IndexedLocalUsage>();
    try {
      const parsed = JSON.parse(
        await readFile(join(directory, LOCAL_USAGE_INDEX), 'utf8')
      ) as Partial<LocalUsageIndexFile>;
      if (parsed.version !== LOCAL_USAGE_INDEX_VERSION || parsed.defaults !== this.defaultModel) return index;
      for (const [id, entry] of Object.entries(parsed.entries ?? {})) {
        if (!isValidSessionId(id) || typeof entry?.size !== 'number' || typeof entry.mtimeMs !== 'number') continue;
        if (!Array.isArray(entry.buckets) || !entry.buckets.every(isLocalUsageBucket)) continue;
        index.set(id, entry);
      }
    } catch {
      // Missing or unreadable: every file is read once and the index is rebuilt.
    }
    return index;
  }

  private async saveLocalUsageIndex(directory: string, index: Map<string, IndexedLocalUsage>): Promise<void> {
    const file: LocalUsageIndexFile = {
      version: LOCAL_USAGE_INDEX_VERSION,
      defaults: this.defaultModel,
      entries: Object.fromEntries(index),
    };
    const path = join(directory, LOCAL_USAGE_INDEX);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(file), 'utf8');
      await rename(temporary, path);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Name a conversation deliberately, and mark the name as chosen.
   *
   * `titleLocked` is what stops a generated title landing on top of it later - see
   * `applyGeneratedTitle`. It is set here and nowhere else, because this is the only path a
   * name arrives on that somebody meant.
   */
  async rename(id: string, title: string): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      session.title = deriveTitle(title);
      session.titleLocked = true;
      session.titleSource = 'user';
      session.updatedAt = new Date().toISOString();
      return true;
    });
  }

  /**
   * Name a conversation on an agent's behalf (session_rename). Locks the title exactly as `rename`
   * does, so the generator stops too, but refuses one the user chose - see agentMayRetitle.
   * Checked inside the serialized write, so a hand rename that lands first always wins.
   */
  async renameByAgent(id: string, title: string): Promise<AgentRenameOutcome> {
    let refused = false;
    const summary = await this.mutate(id, session => {
      if (!agentMayRetitle(session)) {
        refused = true;
        return null;
      }
      session.title = deriveTitle(title);
      session.titleLocked = true;
      session.titleSource = 'agent';
      session.updatedAt = new Date().toISOString();
      return true;
    });
    if (refused) return { ok: false, reason: 'user-title' };
    return summary ? { ok: true, summary } : { ok: false, reason: 'missing' };
  }

  /**
   * Replace the provisional truncation with a generated name, if the session still wants one.
   *
   * The whole race lives here. Generation runs alongside the turn, so the user can rename the
   * row while the request is in flight, and `titleLocked` is read at the moment of the write
   * rather than when the request went out - a chosen name wins however late this arrives.
   * Returns null when it declined, which the caller treats as "nothing to tell the sidebar".
   *
   * Leaves `updatedAt` alone, as pinning does: this says nothing about when the conversation
   * was last talked to, and bumping it would reorder the sidebar behind the user's back.
   */
  async applyGeneratedTitle(id: string, title: string): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (session.titleLocked || session.title === title) return null;
      session.title = title;
      return true;
    });
  }

  /**
   * Pin a conversation to a model. Stored per session rather than as one app-wide setting so
   * reopening a thread resumes the model it was held on - switching model for a new question
   * must not silently rewrite what an old conversation was answered with.
   */
  async setModel(id: string, model: string): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => changeModel(session, model));
  }

  /** Records the engine the session's turn runs on; undefined clears it. Leaves `updatedAt` alone. */
  async setEngine(id: string, engine: string | undefined): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => changeEngine(session, engine));
  }

  async setHistoryEnabled(
    id: string,
    enabled: boolean,
    expectedScope = this.scopeKey(),
    isCurrentOperation: () => boolean = () => true
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        // A temporary chat is never copied into the local index.
        if (enabled && session.temporary) return null;
        if (enabled) session.historyEnabled = true;
        else delete session.historyEnabled;
        return true;
      },
      expectedScope,
      isCurrentOperation
    );
  }

  /**
   * How hard this conversation's model should think, stored beside the model for the same
   * reason: the two are chosen together, and a thread reopened later resumes the pair it was
   * held on rather than whatever the last conversation was set to.
   *
   * Stored even for a model that cannot take one, so switching back to a model that can
   * restores the choice instead of quietly dropping it.
   */
  async setReasoningEffort(id: string, effort: ReasoningEffortSetting): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => changeReasoningEffort(session, effort));
  }

  /**
   * This conversation's sampling and output overrides, replaced whole. Kept as given across model
   * switches: each turn sends only what its model's controls list (see requestGeneration). Leaves
   * `updatedAt` alone, as setApprovalMode does.
   */
  async setGeneration(id: string, generation: GenerationSettings): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => changeGeneration(session, generation));
  }

  /**
   * How long this conversation's prompt cache lives, remembered as the lifetime of the next new
   * conversation. Leaves `updatedAt` alone, as setApprovalMode does.
   */
  async setPromptCacheTtl(id: string, ttl: PromptCacheTtl): Promise<ChatSessionSummary | null> {
    const updated = await this.mutate(id, session => changePromptCacheTtl(session, ttl));
    if (updated) await this.promptCacheTtls?.record(ttl);
    return updated;
  }

  /**
   * How much this conversation may do without asking.
   *
   * The ONLY user-facing writer of this field (the loop runner uses setLoopRunApprovalMode), and it
   * is reached from exactly one place: the IPC channel the composer pill calls. No tool, no MCP server and no model output has a path to it -
   * ToolContext carries no mode and HostContext has no setter - because a tool that could
   * raise its own mode would let one crafted prompt grant itself the rest of the disk.
   *
   * Leaves `updatedAt` alone, as pinning does: this says nothing about when the conversation
   * was last talked to, and bumping it would reorder the sidebar behind the user's back.
   */
  async setApprovalMode(id: string, approvalMode: ChatApprovalMode): Promise<ChatSessionSummary | null> {
    const updated = await this.mutate(id, session => changeApprovalMode(session, approvalMode));
    // Remembered only for a session that actually took the mode, so a stale id cannot move the
    // preference. Existing conversations keep whatever they were given; this is about the next
    // one. The clamp on 'full' lives in the preference itself.
    if (updated) await this.approvalModes?.record(approvalMode);
    return updated;
  }

  /**
   * A loop run's mode, set by the runner rather than picked by the user, so it is not remembered for the next
   * conversation. With `onlyIf`, it is left alone when the session's mode is no longer that one.
   */
  async setLoopRunApprovalMode(
    id: string,
    approvalMode: ChatApprovalMode,
    onlyIf?: ChatApprovalMode
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (onlyIf !== undefined && (session.approvalMode ?? 'ask') !== onlyIf) return false;
      session.approvalMode = approvalMode;
      if (approvalMode === 'ask') delete session.loopRunApprovalMode;
      else session.loopRunApprovalMode = approvalMode;
      return true;
    });
  }

  /**
   * Several of the settings above in one write: each field changes as its own setter would
   * change it, and either all of them land or, when one throws, none does. A field equal to the
   * current value is skipped (see unchangedSettingsDropped). A worker session's model changes as
   * setWorkerModel changes it. The preferences of the fields that changed are remembered afterwards.
   */
  async configure(
    id: string,
    settings: SessionSettingsChange,
    expectedScope: string | null
  ): Promise<ChatSessionSummary | null> {
    let applied: SessionSettingsChange = {};
    const updated = await this.mutate(
      id,
      session => {
        applied = unchangedSettingsDropped(session, settings);
        const { model, reasoningEffort, promptCacheTtl, generation, approvalMode } = applied;
        const changes = [
          model !== undefined &&
            (session.workerSelection ? changeWorkerModel(session, model) : changeModel(session, model)),
          reasoningEffort !== undefined && changeReasoningEffort(session, reasoningEffort),
          promptCacheTtl !== undefined && changePromptCacheTtl(session, promptCacheTtl),
          generation !== undefined && changeGeneration(session, generation),
          approvalMode !== undefined && changeApprovalMode(session, approvalMode),
        ];
        return changes.some(Boolean);
      },
      expectedScope
    );
    if (!updated) return null;
    const { promptCacheTtl, approvalMode } = applied;
    if (promptCacheTtl !== undefined) await this.promptCacheTtls?.record(promptCacheTtl);
    if (approvalMode !== undefined) await this.approvalModes?.record(approvalMode);
    return updated;
  }

  /**
   * Read just the mode, for the gate.
   *
   * Read fresh at each gated call rather than captured when the turn started, so lowering the
   * mode mid-turn takes effect on the very next tool rather than after the reply finishes.
   * A session that has gone reads as 'ask', which fails closed.
   */
  async approvalMode(id: string): Promise<ChatApprovalMode> {
    try {
      return (await this.get(id))?.approvalMode ?? 'ask';
    } catch {
      return 'ask';
    }
  }

  /**
   * Pin or unpin a conversation.
   *
   * Leaves `updatedAt` alone: pinning is about where a row sits, and bumping the timestamp
   * would also reorder it within its section, which is not what the user asked for.
   */
  async setPinned(id: string, pinned: boolean): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (pinned) session.pinned = true;
      else delete session.pinned;
      return true;
    });
  }

  /** Turn Orchestrate on or off. Leaves `updatedAt` alone, as pinning does. */
  async setOrchestrate(id: string, orchestrate: boolean): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (orchestrate) {
        session.orchestrate = true;
        session.orchestrator = true;
      } else {
        delete session.orchestrate;
        delete session.orchestrator;
      }
      return true;
    });
  }

  /**
   * Override the sidebar's orchestrator label, or hand it back to the automatic rule with 'auto'.
   * Display only, so it leaves Orchestrate and `updatedAt` alone, as pinning does.
   */
  async setOrchestratorLabel(id: string, label: OrchestratorLabel): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (label === 'auto') delete session.orchestratorLabel;
      else session.orchestratorLabel = label;
      return true;
    });
  }

  /**
   * Archive or restore a conversation.
   *
   * Leaves `updatedAt` alone, as pinning does: this moves a row between sidebar sections and
   * says nothing about when the conversation was last talked to.
   */
  async setArchived(
    id: string,
    archived: boolean,
    canChange: (session: ChatSession) => boolean = () => true
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (!canChange(session)) return null;
      if (archived) {
        session.archived = true;
        // Nobody is looking at an archived conversation to start one.
        const kept = (session.spawnSuggestions ?? []).filter(entry => entry.status !== 'pending');
        if (kept.length > 0) session.spawnSuggestions = kept;
        else delete session.spawnSuggestions;
      } else delete session.archived;
      return true;
    });
  }

  async spawnSuggestions(id: string): Promise<ChatSpawnSuggestion[]> {
    return (await this.get(id))?.spawnSuggestions ?? [];
  }

  /**
   * Replace a session's suggestions with what `change` returns, or leave them when it returns
   * null. Resolves to the stored list, or null when nothing was written.
   *
   * Leaves `updatedAt` alone: a card changing says nothing about when the conversation was last
   * talked to.
   */
  async changeSpawnSuggestions(
    id: string,
    change: (current: readonly ChatSpawnSuggestion[]) => ChatSpawnSuggestion[] | null
  ): Promise<ChatSpawnSuggestion[] | null> {
    let stored: ChatSpawnSuggestion[] | null = null;
    await this.mutate(id, session => {
      const next = change(session.spawnSuggestions ?? []);
      if (!next) return null;
      stored = pruneSuggestions(next);
      if (stored.length > 0) session.spawnSuggestions = stored;
      else delete session.spawnSuggestions;
      return true;
    });
    return stored;
  }

  /**
   * Hand every unreported suggestion outcome to the model, once: each is rendered by `describe`
   * onto `messageId`'s `notes`, and marked reported in the same write.
   *
   * Null when there was nothing to report or no such message, and then nothing is written.
   */
  async reportSpawnSuggestions(
    id: string,
    messageId: string,
    describe: (suggestion: ChatSpawnSuggestion) => string
  ): Promise<{ notes: string[]; suggestions: ChatSpawnSuggestion[] } | null> {
    let reported: { notes: string[]; suggestions: ChatSpawnSuggestion[] } | null = null;
    await this.mutate(id, session => {
      const current = session.spawnSuggestions ?? [];
      const unreported = current.filter(entry => entry.unreported);
      const target = session.messages.find(message => message.id === messageId);
      if (unreported.length === 0 || !target) return null;
      const notes = unreported.map(describe);
      target.notes = [...(target.notes ?? []), ...notes];
      const suggestions = pruneSuggestions(
        current.map(entry => {
          if (!entry.unreported) return entry;
          const { unreported: _reported, ...rest } = entry;
          return rest;
        })
      );
      if (suggestions.length > 0) session.spawnSuggestions = suggestions;
      else delete session.spawnSuggestions;
      reported = { notes, suggestions };
      return true;
    });
    return reported;
  }

  /**
   * Ground a Code session. The caller has already resolved `workingDirectory` - this only
   * records the decision, so a worktree that could not be prepared never reaches disk.
   *
   * Keyed on the MODE rather than on an existing project, because the first binding of an
   * unbound Code session comes through here too.
   *
   * Leaves `updatedAt` alone: changing where a conversation is rooted says nothing about when
   * it was last talked to, and bumping it would reorder the sidebar behind the user's back.
   */
  async setProject(id: string, project: ChatProject): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (session.mode !== 'code') return null;
      session.project = project;
      return true;
    });
  }

  /**
   * Change only where a Code session runs, inside the per-session lock. Unlike `setProject`, it
   * keeps the context folders as stored now, so a folder shared while a worktree was being cut
   * is not overwritten by the project snapshot the cut started from.
   */
  async updateProjectWorkspace(
    id: string,
    workspace: Pick<ChatProject, 'workingDirectory'> & Partial<Pick<ChatProject, 'workspaceBranch'>>
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(id, session => {
      if (session.mode !== 'code' || !session.project) return null;
      session.project = { ...session.project, ...workspace };
      return true;
    });
  }

  /** Grant one more folder to a Code session alone. No-op for a Chat session, which has no project. */
  async addContextDirectory(
    id: string,
    directory: string,
    expectedScope = this.scopeKey()
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        if (!session.project) return null;
        if (session.project.contextDirectories.includes(directory)) return false;
        session.project.contextDirectories.push(directory);
        return true;
      },
      expectedScope
    );
  }

  /**
   * Grant a folder to this conversation alone, for a session with no project to hold it as a
   * context directory. Reached only from a folder the user shared: a `request_directory` card they clicked, the picker, or `/add-dir`.
   */
  async addGrantedDirectory(
    id: string,
    directory: string,
    expectedScope = this.scopeKey()
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        const granted = session.grantedDirectories ?? [];
        if (granted.includes(directory)) return false;
        session.grantedDirectories = [...granted, directory];
        return true;
      },
      expectedScope
    );
  }

  /**
   * Take a folder back from this conversation, whichever list it was granted into: a session's
   * chips draw both, and one remove control must revoke either.
   */
  async removeContextDirectory(
    id: string,
    directory: string,
    expectedScope = this.scopeKey()
  ): Promise<ChatSessionSummary | null> {
    return this.mutate(
      id,
      session => {
        const granted = session.grantedDirectories ?? [];
        if (!granted.includes(directory) && !session.project?.contextDirectories.includes(directory)) return null;
        if (session.project) {
          session.project.contextDirectories = session.project.contextDirectories.filter(entry => entry !== directory);
        }
        const kept = granted.filter(entry => entry !== directory);
        if (kept.length > 0) session.grantedDirectories = kept;
        else delete session.grantedDirectories;
        return true;
      },
      expectedScope
    );
  }

  /**
   * Create or replace a session the Claude importer built, unless the user has continued it
   * here - then it is left exactly as it is and marked forked, so a later sync can never
   * overwrite a desktop turn. Workspace deletion also wins over a binding derived before it.
   */
  async putImported(
    session: ChatSession,
    scopeKey?: string,
    options: { mustExist?: boolean } = {}
  ): Promise<PutImportedOutcome> {
    return this.withWorkspaceBindings(() =>
      this.serialize(session.id, async () => {
        const directory = await this.importDirectory(scopeKey);
        const existing = await this.read(directory, session.id);
        // A deletion while the importer was reading wins over its stale snapshot.
        if (options.mustExist && !existing) return 'removed';
        if (existing && (!existing.importOrigin || isForkedImport(existing))) {
          if (existing.importOrigin && !existing.importOrigin.forkedAt) {
            existing.importOrigin = { ...existing.importOrigin, forkedAt: new Date().toISOString() };
            await this.write(directory, existing);
          }
          return 'forked';
        }
        // The user's own choices on the row outlive a re-sync of its content: anything the import
        // does not set (granted folders, a remote link) rides along, and these it does set lose.
        const kept: Partial<ChatSession> = existing
          ? {
              ...(existing.titleLocked
                ? {
                    title: existing.title,
                    titleLocked: true,
                    ...(existing.titleSource ? { titleSource: existing.titleSource } : {}),
                  }
                : {}),
              // Same repository only: a project the importer now derives differently is not the user's.
              ...(existing.project && existing.project.directory === session.project?.directory
                ? { project: existing.project }
                : {}),
              model: existing.model,
              approvalMode: existing.approvalMode,
              reasoningEffort: existing.reasoningEffort,
              ...(existing.promptCacheTtl ? { promptCacheTtl: existing.promptCacheTtl } : {}),
              ...(existing.generation ? { generation: existing.generation } : {}),
            }
          : {};
        const imported = { ...existing, ...session, ...kept };
        if (existing && session.importOrigin?.kind === 'b4m-web') {
          imported.messages = keepDesktopMessageDetails(session.messages, existing.messages);
        }
        // A carried-over binding whose checkout has since been removed (the normal end of a
        // worktree) yields to the importer's fresh one, which projectFor already checked.
        // Answering 'removed' here would freeze the copy for good: callers read it as deleted.
        if (imported.project && imported.project !== session.project && !(await projectOnDisk(imported.project))) {
          if (session.project) imported.project = session.project;
          else delete imported.project;
        }
        // Only a fresh binding gone under the lease means workspace cleanup won the race.
        if (imported.project && !(await projectOnDisk(imported.project))) return 'removed';
        await this.write(directory, imported);
        return 'written';
      })
    );
  }

  /** Recheck ownership and continuation at the delete sink, in the captured account directory. */
  async deleteImported(id: string, scopeKey: string): Promise<DeleteImportedOutcome> {
    return this.serialize(id, async () => {
      const directory = await this.importDirectory(scopeKey);
      const session = await this.read(directory, id);
      if (!session || !session.importOrigin) return 'missing';
      if (isForkedImport(session)) return 'forked';
      await rm(this.filePath(directory, id), { force: true });
      this.notifyObserver(observer => observer.removed(id, this.directoryScopeKey(directory)));
      return 'removed';
    });
  }

  /**
   * Forget the conversation. Deliberately does NOT touch the project directory or its worktree:
   * a worktree can hold uncommitted work, and deleting a chat must never be a way to lose code.
   * Removing one stays a git operation the user performs themselves (`rmworktree <branch>`).
   */
  async delete(id: string, expectedScope = this.scopeKey()): Promise<void> {
    await this.serialize(id, async () => {
      if (this.scopeKey() !== expectedScope) throw new Error('Account changed.');
      const directory = await this.directoryFor(false);
      if (this.scopeKey() !== expectedScope) throw new Error('Account changed.');
      if (!directory) return;
      await rm(this.filePath(directory, id), { force: true });
      this.notifyObserver(observer => observer.removed(id, this.directoryScopeKey(directory)));
    });
  }

  async loadSessionWrites(id: string): Promise<unknown> {
    const directory = await this.directoryFor(false);
    if (!directory) return null;
    try {
      return JSON.parse(await readFile(this.sessionWritesPath(directory, id), 'utf8')) as unknown;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async saveSessionWrites(id: string, writes: StoredSessionWrites): Promise<void> {
    const directory = await this.directoryFor(false);
    if (!directory) return;
    const path = this.sessionWritesPath(directory, id);
    await mkdir(join(directory, SESSION_WRITES), { recursive: true });
    const temporary = `${path}.tmp`;
    await writeFile(temporary, JSON.stringify(writes), 'utf8');
    await rename(temporary, path);
  }

  async deleteSessionWrites(id: string): Promise<void> {
    const directory = await this.directoryFor(false);
    if (directory) await rm(this.sessionWritesPath(directory, id), { force: true });
  }

  private sessionWritesPath(directory: string, id: string): string {
    return join(directory, SESSION_WRITES, basename(this.filePath(directory, id)));
  }

  async loadChatAllowances(id: string): Promise<unknown> {
    const directory = await this.directoryFor(false);
    if (!directory) return null;
    try {
      return JSON.parse(await readFile(this.chatAllowancesPath(directory, id), 'utf8')) as unknown;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async saveChatAllowances(id: string, allowances: StoredChatAllowances): Promise<void> {
    const directory = await this.directoryFor(false);
    if (!directory) return;
    const path = this.chatAllowancesPath(directory, id);
    await mkdir(join(directory, CHAT_ALLOWANCES), { recursive: true });
    const temporary = `${path}.tmp`;
    await writeFile(temporary, JSON.stringify(allowances), 'utf8');
    await rename(temporary, path);
  }

  async deleteChatAllowances(id: string): Promise<void> {
    const directory = await this.directoryFor(false);
    if (directory) await rm(this.chatAllowancesPath(directory, id), { force: true });
  }

  private chatAllowancesPath(directory: string, id: string): string {
    return join(directory, CHAT_ALLOWANCES, basename(this.filePath(directory, id)));
  }

  /**
   * The folder each session's journal was opened in, so the lines that settle it land in the
   * same file even if the scope changed meanwhile; see ApprovalJournalStore.
   */
  private readonly journalDirectories = new Map<string, string>();

  /** Appended, not rewritten: see approvalJournal for why a torn last line is harmless. */
  async appendApprovalJournal(id: string, lines: string): Promise<void> {
    const directory = this.journalDirectories.get(id) ?? (await this.directoryFor(false));
    if (!directory) return;
    this.journalDirectories.set(id, directory);
    await mkdir(join(directory, APPROVAL_JOURNAL), { recursive: true });
    await appendFile(this.approvalJournalPath(directory, id), lines, 'utf8');
  }

  async deleteApprovalJournal(id: string): Promise<void> {
    const directory = this.journalDirectories.get(id) ?? (await this.directoryFor(false));
    this.journalDirectories.delete(id);
    if (directory) await rm(this.approvalJournalPath(directory, id), { force: true });
  }

  /** The folder each session's turn marker was written in, so its removal finds it after a scope change. */
  private readonly turnMarkerDirectories = new Map<string, string>();

  /**
   * Written whole and renamed into place, so a marker is never half there. Not fsynced: a crashed
   * process still leaves the file, and the sweep's last-message fallback covers a machine crash.
   */
  async writeTurnMarker(id: string, text: string): Promise<void> {
    const directory = this.turnMarkerDirectories.get(id) ?? (await this.directoryFor(false));
    if (!directory) return;
    this.turnMarkerDirectories.set(id, directory);
    const path = this.turnMarkerPath(directory, id);
    await mkdir(join(directory, TURN_MARKERS), { recursive: true });
    await writeFile(`${path}.tmp`, text, 'utf8');
    await rename(`${path}.tmp`, path);
  }

  async deleteTurnMarker(id: string): Promise<void> {
    const directory = this.turnMarkerDirectories.get(id) ?? (await this.directoryFor(false));
    this.turnMarkerDirectories.delete(id);
    if (directory) await rm(this.turnMarkerPath(directory, id), { force: true });
  }

  private async readTurnMarkers(directory: string): Promise<Map<string, string | null>> {
    const markers = new Map<string, string | null>();
    let names: string[];
    try {
      names = await readdir(join(directory, TURN_MARKERS));
    } catch (err) {
      // No folder is the normal clean case: no turn was in flight when the last host stopped.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return markers;
      throw err;
    }
    for (const name of names) {
      const unfinished = name.endsWith('.json.tmp');
      const id = name.slice(0, -(unfinished ? '.json.tmp' : '.json').length);
      if ((!unfinished && !name.endsWith('.json')) || !isValidSessionId(id)) continue;
      if (unfinished) {
        if (!markers.has(id)) markers.set(id, null);
        continue;
      }
      try {
        markers.set(id, await readFile(join(directory, TURN_MARKERS, name), 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') markers.set(id, '');
      }
    }
    return markers;
  }

  private async removeTurnMarker(directory: string, id: string): Promise<void> {
    const path = this.turnMarkerPath(directory, id);
    await Promise.all([rm(path, { force: true }), rm(`${path}.tmp`, { force: true })]);
  }

  private turnMarkerPath(directory: string, id: string): string {
    return join(directory, TURN_MARKERS, basename(this.filePath(directory, id)));
  }

  private approvalJournalPath(directory: string, id: string): string {
    return join(directory, APPROVAL_JOURNAL, `${basename(this.filePath(directory, id), '.json')}.jsonl`);
  }

  /**
   * Append a message, titling the session from the first user prompt so the sidebar stops
   * saying "New chat" as soon as there is something to call it.
   */
  async appendMessage(id: string, message: ChatMessage): Promise<ChatSession | null> {
    return this.serialize(id, async () => (await this.appendNow(id, message)) || null);
  }

  /**
   * Write a message of a turn the web session ran (ChatService.sendLinkedTurn), under the id the
   * importer gives that quest: replaced in place when a sync already brought it in, appended
   * otherwise. The ids are imported ones, so the session stays synced. `running` sets or clears
   * the import's running mark (left as is when absent): cleared once the turn is known to have
   * ended, which the next sync would otherwise only do on its own schedule, and set when the
   * server may still be writing it, until a sync sees the quest settle.
   */
  async putLinkedMessage(
    id: string,
    message: ChatMessage,
    options: { running?: boolean } = {}
  ): Promise<ChatSession | null> {
    if (!isImportedMessageId(message.id)) throw new Error(`Not an imported message id: ${message.id}`);
    return this.serialize(id, async () => {
      const directory = await this.directoryFor(false);
      if (!directory) return null;
      const session = await this.read(directory, id);
      if (!session) return null;
      const at = session.messages.findIndex(existing => existing.id === message.id);
      if (at >= 0) session.messages[at] = message;
      else session.messages.push(message);
      session.updatedAt = new Date().toISOString();
      if (options.running !== undefined) markLinkedRunning(session, options.running, session.updatedAt);
      await this.write(directory, session);
      return session;
    });
  }

  /**
   * Record what viewing a mirrored web message resolved (main/claudeImport/webParts.ts). Leaves
   * `updatedAt` alone: opening an old chat is not a change to it and must not reorder the list.
   */
  async putWebParts(id: string, messageId: string, web: ChatWebParts): Promise<ChatSession | null> {
    return this.serialize(id, async () => {
      const directory = await this.directoryFor(false);
      if (!directory) return null;
      const session = await this.read(directory, id);
      const target = session?.messages.find(message => message.id === messageId);
      if (!session || !target?.web || target.web.questId !== web.questId) return null;
      // Merged by id, not replaced: a live write may have added items while the resolve ran.
      const files = new Map((web.files ?? []).map(file => [file.id, file]));
      const media = new Map((web.media ?? []).map(entry => [entry.key, entry]));
      const stored = target.web;
      target.web = {
        ...stored,
        ...(stored.files ? { files: stored.files.map(file => files.get(file.id) ?? file) } : {}),
        ...(stored.media ? { media: stored.media.map(entry => media.get(entry.key) ?? entry) } : {}),
      };
      await this.write(directory, session);
      return session;
    });
  }

  /**
   * Set the running mark of a synced web chat with no message to write: a send stopped before the
   * server named its turn, which may still exist and run there. See putLinkedMessage.
   */
  async setLinkedRunning(id: string): Promise<void> {
    await this.serialize(id, async () => {
      const directory = await this.directoryFor(false);
      if (!directory) return;
      const session = await this.read(directory, id);
      if (!session?.importOrigin) return;
      markLinkedRunning(session, true, new Date().toISOString());
      await this.write(directory, session);
    });
  }

  /** appendMessage, but `false` and nothing written when `admit` rejects the session as stored. */
  async appendMessageIf(
    id: string,
    message: ChatMessage,
    admit: (session: ChatSession) => boolean
  ): Promise<ChatSession | null | false> {
    return this.serialize(id, () => this.appendNow(id, message, admit));
  }

  private async appendNow(
    id: string,
    message: ChatMessage,
    admit?: (session: ChatSession) => boolean
  ): Promise<ChatSession | null | false> {
    const directory = await this.directoryFor(false);
    if (!directory) return null;
    const session = await this.read(directory, id);
    if (!session) return null;
    if (admit && !admit(session)) return false;

    // `system` excluded on both sides: a spawned session reporting back is not a prompt, so it
    // neither names the conversation nor counts as the first thing asked in it.
    const isFirstPrompt =
      message.role === 'user' && !message.system && !session.messages.some(m => m.role === 'user' && !m.system);
    // A turn can be an attachment with no words ("look at this" is the screenshot), so the
    // filenames are the only thing left to name the conversation after.
    if (isFirstPrompt && session.title === UNTITLED) {
      const attachmentNames = (message.attachments ?? []).map(attachment => attachment.name).join(', ');
      // A skill turn is named after the INVOCATION. `content` is the expanded body, which is
      // somebody else's instructions - naming the conversation after a sentence from the middle
      // of a SKILL.md tells the user nothing about what they asked for.
      const invocation = message.skill && `/${message.skill.name}${message.skill.args ? ` ${message.skill.args}` : ''}`;
      session.title = deriveTitle(invocation || message.content || attachmentNames);
    }

    session.messages.push(message);
    if (message.role === 'assistant' && session.workerTask) {
      session.workerTask = { ...session.workerTask, attentionViewed: false };
    }
    session.updatedAt = new Date().toISOString();
    if (session.importOrigin && !session.importOrigin.forkedAt && !isImportedMessageId(message.id)) {
      session.importOrigin = { ...session.importOrigin, forkedAt: session.updatedAt };
    }
    await this.write(directory, session);
    return session;
  }

  /**
   * Drop `messageId` and every message after it, in one write: what editing a sent prompt and
   * regenerating a reply rewind. Everything a turn carries (tool calls, rounds, artifacts, stats,
   * attachment refs, a /compact marker) lives on its message and goes with it; the callers prune
   * attachment files nothing references any more.
   *
   * `null` when there is no such session, `false` (nothing written) when the message is not in
   * the thread or `admit` rejects it as stored.
   */
  async truncateFrom(
    id: string,
    messageId: string,
    admit: (message: ChatMessage, session: ChatSession) => boolean = () => true
  ): Promise<ChatSession | null | false> {
    return this.serialize(id, async () => {
      const directory = await this.directoryFor(false);
      if (!directory) return null;
      const session = await this.read(directory, id);
      if (!session) return null;
      const at = session.messages.findIndex(message => message.id === messageId);
      if (at < 0 || !admit(session.messages[at], session)) return false;

      session.messages = session.messages.slice(0, at);
      session.updatedAt = new Date().toISOString();
      // The thread no longer matches its source, so a re-import must not overwrite it.
      if (session.importOrigin && !session.importOrigin.forkedAt) {
        session.importOrigin = { ...session.importOrigin, forkedAt: session.updatedAt };
      }
      await this.write(directory, session);
      return session;
    });
  }

  /** Replace an already-appended message, for settling a streamed reply into its final text. */
  async updateMessage(id: string, messageId: string, changes: Partial<ChatMessage>): Promise<ChatSession | null> {
    return this.serialize(id, () => this.updateNow(id, messageId, changes));
  }

  private async updateNow(id: string, messageId: string, changes: Partial<ChatMessage>): Promise<ChatSession | null> {
    const directory = await this.directoryFor(false);
    if (!directory) return null;
    const session = await this.read(directory, id);
    if (!session) return null;

    const target = session.messages.find(m => m.id === messageId);
    if (!target) return session;

    Object.assign(target, changes);
    if (target.role === 'assistant' && session.workerTask) {
      session.workerTask = { ...session.workerTask, attentionViewed: false };
    }
    session.updatedAt = new Date().toISOString();
    await this.write(directory, session);
    return session;
  }

  /**
   * Read-change-write against ONE directory, which is the point of it existing.
   *
   * The scope is resolved once and the read and the write both use it, so an environment
   * switch landing between the two cannot file the session it just read into the folder of the
   * account that is now signed in. `change` returns true to write, false to leave the file
   * alone but still answer with a summary, and null when the session was not one this call
   * applies to at all.
   */
  private async mutate(
    id: string,
    change: (session: ChatSession) => boolean | null,
    expectedScope?: string | null,
    isCurrentOperation: () => boolean = () => true
  ): Promise<ChatSessionSummary | null> {
    return this.serialize(id, async () => {
      if (!isCurrentOperation() || (expectedScope !== undefined && this.scopeKey() !== expectedScope)) return null;
      const directory = await this.directoryFor(false);
      if (!directory) return null;
      const session = await this.read(directory, id);
      if (!session) return null;

      if (!isCurrentOperation() || (expectedScope !== undefined && this.scopeKey() !== expectedScope)) return null;
      const outcome = change(session);
      if (outcome === null) return null;
      if (outcome) await this.write(directory, session);
      return summarizeSession(session);
    });
  }

  private serialize<T>(id: string, work: () => Promise<T>): Promise<T> {
    const result = (this.writes.get(id) ?? Promise.resolve()).then(work);
    const tail = result.catch(() => undefined);
    this.writes.set(id, tail);
    void tail.then(() => {
      if (this.writes.get(id) === tail) this.writes.delete(id);
    });
    return result;
  }

  private async read(directory: string, id: string): Promise<ChatSession | null> {
    let contents: string;
    try {
      contents = await readFile(this.filePath(directory, id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    return this.parse(contents, id);
  }

  private parse(contents: string, id: string): ChatSession {
    const parsed = JSON.parse(contents) as Partial<ChatSession>;
    const now = new Date().toISOString();
    // Tolerant rather than schema-validated: these are this app's own files, and a field added
    // in a later version must not make an existing conversation unreadable.
    const project = normalizeProject(parsed.project);
    const origin = normalizeOrigin(parsed.origin);
    const importOrigin = normalizeImportOrigin(parsed.importOrigin);
    const suggestions = normalizeSuggestions(parsed.spawnSuggestions);
    const generation = normalizeGeneration(parsed.generation);
    const orchestrationPolicy = rootPolicySchema.safeParse(parsed.orchestrationPolicy);
    const workerSelection = modelSelectionSchema.safeParse(parsed.workerSelection);
    const workerTask = workerTaskSchema.safeParse(parsed.workerTask);
    const productionId = normalizeProductionId(parsed.productionId);
    for (const [field, result] of [
      ['orchestrationPolicy', orchestrationPolicy],
      ['workerSelection', workerSelection],
      ['workerTask', workerTask],
    ] as const) {
      if (!result.success && parsed[field] !== undefined)
        console.warn(`Dropping unreadable ${field} from session ${parsed.id ?? id}.`);
    }
    // Absolute only: a relative entry would resolve against wherever the app was launched from.
    const grantedDirectories = Array.isArray(parsed.grantedDirectories)
      ? parsed.grantedDirectories.filter((entry): entry is string => typeof entry === 'string' && isAbsolute(entry))
      : [];
    const loopRunApproval = restoredLoopRunApproval(parsed as StoredSession, this.launchId);
    return {
      id: parsed.id ?? id,
      title: parsed.title || UNTITLED,
      model: parsed.model || this.defaultModel,
      createdAt: parsed.createdAt ?? now,
      updatedAt: parsed.updatedAt ?? parsed.createdAt ?? now,
      // Every session written before modes existed is a Chat session, which is why 'chat' is
      // the fallback and not merely the default for new ones. A file claiming 'code' whose
      // project did not survive normalizeProject reads back as an UNBOUND Code session rather
      // than being downgraded: it keeps the chips that can re-point it, and it is safe only
      // because such a session is granted no roots at all - see ChatService.resolveToolScope.
      mode: parsed.mode === 'code' || parsed.mode === 'studio' ? parsed.mode : 'chat',
      ...loopRunApproval,
      // A file with no stored effort keeps behaving the way it did before the picker existed:
      // it takes the launch default, which is the environment variable or nothing at all.
      reasoningEffort: storedReasoningEffortSetting(parsed.reasoningEffort) ?? this.defaultReasoningEffort,
      ...(isPromptCacheTtl(parsed.promptCacheTtl) ? { promptCacheTtl: parsed.promptCacheTtl } : {}),
      ...(generation ? { generation } : {}),
      ...(parsed.mode === 'code' && project ? { project } : {}),
      ...(grantedDirectories.length > 0 ? { grantedDirectories } : {}),
      ...(parsed.titleLocked ? { titleLocked: true } : {}),
      ...(parsed.titleLocked && (parsed.titleSource === 'user' || parsed.titleSource === 'agent')
        ? { titleSource: parsed.titleSource }
        : {}),
      ...(typeof parsed.engine === 'string' && parsed.engine ? { engine: parsed.engine } : {}),
      ...(parsed.pinned ? { pinned: true } : {}),
      ...(parsed.orchestrate === true ? { orchestrate: true } : {}),
      // A file from before `orchestrator` existed still says it was orchestrating when it was last written.
      ...(parsed.orchestrator === true || parsed.orchestrate === true ? { orchestrator: true } : {}),
      ...(parsed.orchestratorLabel === 'on' || parsed.orchestratorLabel === 'off'
        ? { orchestratorLabel: parsed.orchestratorLabel }
        : {}),
      ...(parsed.archived ? { archived: true } : {}),
      ...(parsed.historyEnabled ? { historyEnabled: true } : {}),
      ...(parsed.temporary === true && parsed.mode !== 'code' ? { temporary: true as const } : {}),
      ...(productionId ? { productionId } : {}),
      ...(orchestrationPolicy.success ? { orchestrationPolicy: orchestrationPolicy.data } : {}),
      ...(workerSelection.success ? { workerSelection: workerSelection.data } : {}),
      ...(workerTask.success ? { workerTask: workerTask.data } : {}),
      ...(origin ? { origin } : {}),
      ...(importOrigin ? { importOrigin } : {}),
      ...(studioIdSchema.safeParse(parsed.studioWorkspaceId).success &&
      studioIdSchema.safeParse(parsed.studioRootSessionId).success
        ? { studioWorkspaceId: parsed.studioWorkspaceId, studioRootSessionId: parsed.studioRootSessionId }
        : {}),
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      ...(suggestions.length > 0 ? { spawnSuggestions: suggestions } : {}),
    };
  }

  private async write(directory: string, session: ChatSession): Promise<void> {
    const path = this.filePath(directory, session.id);
    // Stamped on the way out rather than carried on ChatSession: a 'full' in hand is always
    // one THIS run put there, because a stamp from an earlier run never parses back as 'full'.
    // Any other mode omits the field, so the stamp cannot outlive the choice it describes.
    const record: StoredSession = {
      ...session,
      ...(session.approvalMode === 'full' ? { approvalModeLaunch: this.launchId } : {}),
      ...(session.loopRunApprovalMode ? { loopRunLaunch: this.launchId } : {}),
    };
    await mkdir(directory, { recursive: true });
    // Write-then-rename, as the auth vault does: a crash mid-write would otherwise truncate a
    // conversation into unparseable JSON and lose the whole thread rather than one turn.
    const temporary = `${path}.tmp`;
    await writeFile(temporary, JSON.stringify(record, null, 2), 'utf8');
    await rename(temporary, path);
    this.notifyObserver(observer => observer.written(session, this.directoryScopeKey(directory)));
  }
}

/**
 * Web sync replaces message text. Keep the local files that attachment pruning tracks and the
 * shell cards recorded here for the same web turn.
 */
function keepDesktopMessageDetails(incoming: ChatMessage[], existing: readonly ChatMessage[]): ChatMessage[] {
  const held = new Map(
    existing
      .filter(message => message.attachments?.length || message.toolCalls?.length)
      .map(message => [message.id, message])
  );
  if (held.size === 0) return incoming;
  return incoming.map(message => {
    const kept = held.get(message.id);
    if (!kept) return message;
    return {
      ...message,
      ...(!message.attachments?.length && kept.attachments?.length ? { attachments: kept.attachments } : {}),
      ...(!message.toolCalls?.length && kept.toolCalls?.length ? { toolCalls: kept.toolCalls } : {}),
    };
  });
}

/** Stamp or drop a synced web chat's running mark, a lease that isLinkedReplyRunning reads. */
function markLinkedRunning(session: ChatSession, running: boolean, at: string): void {
  if (!session.importOrigin) return;
  if (running) {
    session.importOrigin = { ...session.importOrigin, runningSince: at };
  } else if (session.importOrigin.runningSince) {
    const { runningSince: _runningSince, ...origin } = session.importOrigin;
    session.importOrigin = origin;
  }
}
