/**
 * Conversations brought in from elsewhere: Claude Code transcripts (synced from
 * `~/.claude/projects`), claude.ai chats (from the user's data export), and the signed-in
 * account's Bike4Mind web notebooks. Read-only on the source side - see main/claudeImport.
 */

export type ClaudeImportKind = 'claude-code' | 'claude-chat' | 'b4m-web';

const IMPORT_KINDS: readonly ClaudeImportKind[] = ['claude-code', 'claude-chat', 'b4m-web'];

/**
 * Where an imported session came from. Separate from ChatSessionOrigin, which is agent-spawn
 * lineage and is counted by the spawn caps.
 */
export interface ChatImportOrigin {
  kind: ClaudeImportKind;
  /** The Claude session id, subagent id, conversation uuid, or web notebook id. */
  sourceId: string;
  sourcePath?: string;
  importedAt: string;
  sourceUpdatedAt: string;
  /**
   * Set once the user continued the session here. From then on the import never writes to it
   * again, so a desktop turn can never be overwritten by a later sync.
   */
  forkedAt?: string;
  /** Claude Code only: where the session ran, kept even when that folder is not on this machine. */
  cwd?: string;
  gitBranch?: string;
  /** A subagent transcript's parent Claude session. */
  parentSourceId?: string;
  /**
   * Bike4Mind web only: when a reply in the notebook was last known to be still being written,
   * by a sync or by a desktop send that walked away from it. A lease, not a flag: see
   * isLinkedReplyRunning in webLinkedChat.ts.
   */
  runningSince?: string;
}

/**
 * Every imported message id starts with its source's prefix; one that does not was written by
 * this app, which is how a sync tells a continued session from an untouched one.
 */
export const IMPORTED_MESSAGE_PREFIX: Readonly<Record<ClaudeImportKind, string>> = {
  'claude-code': 'cc-',
  'claude-chat': 'cl-',
  'b4m-web': 'bw-',
};

/**
 * The ids a Bike4Mind web quest's prompt (`p`) and reply (`r`) take in the desktop copy. Must stay
 * in sync with mapQuests (main/claudeImport/webSessionMapper.ts): a desktop send through the web
 * session writes these same ids, so the next sync replaces its messages rather than adding to them.
 */
export function webQuestMessageId(questId: string, part: 'p' | 'r'): string {
  return `${IMPORTED_MESSAGE_PREFIX['b4m-web']}${questId}-${part}`;
}

/**
 * A message or tool step mirrored from a Bike4Mind web chat (`bw-<quest>-p|r|t<n>`). A reply Desktop
 * sent through the web session carries the same ids (webQuestMessageId).
 */
export function isWebMirroredId(id: string): boolean {
  return id.startsWith(IMPORTED_MESSAGE_PREFIX['b4m-web']);
}

/** A tool step a Bike4Mind web reply ran on the server, as the web mapper ids it (`bw-<quest>-t<n>`). */
export function isWebToolCallId(id: string): boolean {
  return id.startsWith(IMPORTED_MESSAGE_PREFIX['b4m-web']);
}

export function isImportedMessageId(id: string): boolean {
  return IMPORT_KINDS.some(kind => id.startsWith(IMPORTED_MESSAGE_PREFIX[kind]));
}

export function isImportKind(value: unknown): value is ClaudeImportKind {
  return IMPORT_KINDS.includes(value as ClaudeImportKind);
}

export function normalizeImportOrigin(value: unknown): ChatImportOrigin | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<ChatImportOrigin>;
  if (!isImportKind(raw.kind)) return null;
  if (typeof raw.sourceId !== 'string' || !raw.sourceId) return null;
  const text = (key: keyof ChatImportOrigin) => (typeof raw[key] === 'string' && raw[key] ? { [key]: raw[key] } : {});
  return {
    kind: raw.kind,
    sourceId: raw.sourceId,
    importedAt: typeof raw.importedAt === 'string' ? raw.importedAt : '',
    sourceUpdatedAt: typeof raw.sourceUpdatedAt === 'string' ? raw.sourceUpdatedAt : '',
    ...text('sourcePath'),
    ...text('forkedAt'),
    ...text('cwd'),
    ...text('gitBranch'),
    ...text('parentSourceId'),
    ...text('runningSince'),
  };
}

export interface ClaudeImportCounts {
  found: number;
  imported: number;
  skipped: number;
  failed: number;
}

export interface ClaudeCodeProject {
  /** The repository whose .claude/worktrees the sessions ran in; also the filter key. */
  cwd: string;
  name: string;
  sessions: number;
}

export interface ClaudeCodeImportSettings {
  enabled: boolean;
  /** Null means the default, `~/.claude/projects`. */
  sourceFolder: string | null;
  /** 'all', or the project cwds to import. */
  projects: 'all' | string[];
  includeSubagents: boolean;
}

export interface ClaudeChatImportSummary {
  at: string;
  fileName: string;
  counts: ClaudeImportCounts & { updated: number; unchanged: number };
  error?: string;
  /** Some failure may clear on its own (a write or attachment error), unlike an unreadable conversation. */
  retryable?: boolean;
}

/** What the user chose for web sync; null means never chosen, which is on by default. */
export type WebSyncChoice = 'on' | 'off' | null;

export interface WebSyncSettings {
  choice: WebSyncChoice;
  /** Derived from `choice` (see webSyncSettings); stored too, so an older build reads it the same way. */
  enabled: boolean;
}

export function webSyncSettings(choice: WebSyncChoice): WebSyncSettings {
  return { choice, enabled: choice !== 'off' };
}

/**
 * The sidebar's dismissible pointers to the syncs; see renderer chat/SyncHints. 'web-on' is the
 * one-time notice that web sync came on by default.
 */
export type SyncHintId = 'sidebar-empty' | 'claude-code' | 'web' | 'web-on';

const SYNC_HINT_IDS: readonly SyncHintId[] = ['sidebar-empty', 'claude-code', 'web', 'web-on'];

export function isSyncHintId(value: unknown): value is SyncHintId {
  return SYNC_HINT_IDS.includes(value as SyncHintId);
}

export interface SyncHintsState {
  /** Hints this account closed for good. */
  dismissed: SyncHintId[];
  /** Claude Code worktree sessions in the default folder, by file name alone; null until looked. */
  codeSessions: number | null;
  /** Notebooks the account has on the web; null until counted. */
  webNotebooks: number | null;
}

export interface ClaudeImportState {
  /** Imports land in the signed-in account's sessions, so nothing runs while signed out. */
  signedIn: boolean;
  hints: SyncHintsState;
  code: {
    settings: ClaudeCodeImportSettings;
    /** The folder actually read: the setting, or the default. */
    sourceFolder: string;
    running: boolean;
    lastSyncAt: string | null;
    lastSyncMs: number | null;
    counts: ClaudeImportCounts;
    forked: number;
    projects: ClaudeCodeProject[];
    error?: string;
  };
  chat: {
    watchFolder: string | null;
    running: boolean;
    lastImport: ClaudeChatImportSummary | null;
  };
  web: {
    settings: WebSyncSettings;
    running: boolean;
    /** While running: notebooks this run has to read (new or changed on the web) and how many it has read. */
    progress?: { done: number; total: number };
    lastSyncAt: string | null;
    lastSyncMs: number | null;
    /** Notebooks on the web; imported includes the ones continued here. */
    counts: ClaudeImportCounts;
    forked: number;
    error?: string;
  };
}

export type ClaudeImportResult = { ok: true; state: ClaudeImportState } | { ok: false; error: string };

export interface ClaudeRemoveResult {
  removed: number;
  /** Continued sessions hold the user's own turns, so they are left in place. */
  keptForked: number;
}

/** Where the claude.ai export lives, for the Settings link. */
export const CLAUDE_EXPORT_HELP_URL =
  'https://support.claude.com/en/articles/9450526-how-can-i-export-my-claude-ai-data';

/**
 * `<repository>/.claude/worktrees/<name>`, the worktrees Claude Code makes for its own sessions.
 * The sidebar files every session in one under its repository, and only sessions that ran in
 * one sync from Claude Code: other tools drive Claude Code from worktrees of their own
 * (and the CLI runs anywhere), and those are not the user's sessions to mirror.
 */
export function claudeWorktreeOf(cwd: string | undefined): { repository: string; worktree: string } | null {
  const match = cwd ? /^(.+?)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/.exec(cwd) : null;
  return match ? { repository: match[1], worktree: match[0] } : null;
}
