import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type {
  ClaudeChatImportSummary,
  ClaudeCodeImportSettings,
  SyncHintId,
  WebSyncChoice,
  WebSyncSettings,
} from '@shared/claudeImport';
import { isSyncHintId, webSyncSettings } from '@shared/claudeImport';
import { assertScopeKey } from '../chat/sessionScope';
import type { CodeMapState } from './claudeCodeMapper';

export interface ClaudeImportSettings {
  code: ClaudeCodeImportSettings;
  chatWatchFolder: string | null;
  /** When the folder was chosen (ms). Exports older than this were already there, in every account. */
  chatWatchSince: number;
  web: WebSyncSettings;
}

export const DEFAULT_SETTINGS: ClaudeImportSettings = {
  code: { enabled: false, sourceFolder: null, projects: 'all', includeSubagents: false },
  chatWatchFolder: null,
  chatWatchSince: 0,
  web: webSyncSettings(null),
};

/** 'pending' is indexed but not read yet; 'removed' was deleted by the user and stays gone. */
export type FileStatus = 'pending' | 'imported' | 'skipped' | 'failed' | 'forked' | 'removed';

/** Where one transcript's import stands, so the next sync reads only what was appended. */
export interface FileCursor {
  sessionId: string;
  size: number;
  mtimeMs: number;
  /** Byte offset just past the last complete line read. */
  offset: number;
  status: FileStatus;
  cwd?: string;
  /** CODE_MAP_VERSION the copy was made with; absent on cursors from before it existed. */
  mapVersion?: number;
  /** Size when the head was last read for `cwd`, so a file with none is not re-read every pass. */
  peekedSize?: number;
  state?: CodeMapState;
  error?: string;
}

/** Where one web notebook's import stands. */
export interface WebNotebookCursor {
  sessionId: string;
  /** The notebook's timestamps when last read; '' while a reply was still running, so it is read again. */
  version: string;
  status: Exclude<FileStatus, 'pending'>;
  /** Retained after a failed refresh so a local deletion still wins over a retry. */
  wasImported?: boolean;
  error?: string;
}

/** Per account: imports land in that account's sessions, so their bookkeeping does too. */
export interface ScopeImportState {
  version: 1;
  files: Record<string, FileCursor>;
  lastSyncAt: string | null;
  lastSyncMs: number | null;
  /** Conversation uuid -> the `updated_at` last imported. */
  conversations: Record<string, string>;
  lastChatImport: ClaudeChatImportSummary | null;
  /** Export zips already seen in the watched folder, path -> mtimeMs. */
  watchedSeen: Record<string, number>;
  /** Web notebook id -> its cursor. */
  webNotebooks: Record<string, WebNotebookCursor>;
  webLastSyncAt: string | null;
  webLastSyncMs: number | null;
  /**
   * The web change feed's high-water mark: the latest notebook `updatedAt` this account has read
   * through. Null until a complete full list, or against a server without the feed.
   */
  webChangeMark: string | null;
  /** When the last complete full list ran (ms), the reconciliation that also catches hard deletes. */
  webFullListAt: number | null;
  /** Sidebar sync hints this account closed; they never come back. */
  dismissedHints: SyncHintId[];
}

function emptyScopeState(): ScopeImportState {
  return {
    version: 1,
    files: {},
    lastSyncAt: null,
    lastSyncMs: null,
    conversations: {},
    lastChatImport: null,
    watchedSeen: {},
    webNotebooks: {},
    webLastSyncAt: null,
    webLastSyncMs: null,
    webChangeMark: null,
    webFullListAt: null,
    dismissedHints: [],
  };
}

function absoluteOrNull(value: unknown): string | null {
  return typeof value === 'string' && isAbsolute(value) ? value : null;
}

/** The stored choice, or undefined for a file from before it existed (only `enabled` was stored). */
export function storedWebChoice(raw: unknown): WebSyncChoice | undefined {
  const web = raw && typeof raw === 'object' ? (raw as { web?: unknown }).web : undefined;
  if (!web || typeof web !== 'object' || !('choice' in web)) return undefined;
  const { choice } = web as { choice: unknown };
  return choice === 'on' || choice === 'off' ? choice : null;
}

/**
 * A file from before the choice stored `enabled: false` both for "never chose" and "turned it
 * off". It counts as turned off when web sync ever ran on this device, in any account.
 */
export function legacyWebChoice(raw: unknown, syncedBefore: boolean): WebSyncChoice {
  const web = raw && typeof raw === 'object' ? (raw as { web?: unknown }).web : undefined;
  if (web && typeof web === 'object' && (web as { enabled?: unknown }).enabled === true) return 'on';
  return syncedBefore ? 'off' : null;
}

function scopeSyncedWeb(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const { webNotebooks, webLastSyncAt } = raw as Partial<ScopeImportState>;
  const hasCursor = !!webNotebooks && typeof webNotebooks === 'object' && Object.keys(webNotebooks).length > 0;
  return hasCursor || typeof webLastSyncAt === 'string';
}

export function sanitizeSettings(raw: unknown): ClaudeImportSettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Partial<ClaudeImportSettings>;
  const code = (value.code && typeof value.code === 'object' ? value.code : {}) as Partial<ClaudeCodeImportSettings>;
  return {
    code: {
      enabled: code.enabled === true,
      sourceFolder: absoluteOrNull(code.sourceFolder),
      projects: Array.isArray(code.projects)
        ? code.projects.filter((entry): entry is string => typeof entry === 'string' && isAbsolute(entry))
        : 'all',
      includeSubagents: code.includeSubagents === true,
    },
    chatWatchFolder: absoluteOrNull(value.chatWatchFolder),
    chatWatchSince:
      typeof value.chatWatchSince === 'number' && Number.isFinite(value.chatWatchSince) ? value.chatWatchSince : 0,
    web: webSyncSettings(storedWebChoice(value) ?? null),
  };
}

async function atomicWrite(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, contents, 'utf8');
  await rename(`${path}.tmp`, path);
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

export class ImportStateStore {
  private settings: ClaudeImportSettings | null = null;
  private settingsLoading: Promise<ClaudeImportSettings> | null = null;
  /** Promises, not values: two first reads racing must share one object, or one's writes are lost. */
  private readonly scopes = new Map<string, Promise<ScopeImportState>>();
  private readonly loaded = new Map<string, ScopeImportState>();
  private writing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly settingsPath: string,
    private readonly stateDirectory: string
  ) {}

  async readSettings(): Promise<ClaudeImportSettings> {
    if (this.settings) return this.settings;
    this.settingsLoading ??= this.loadSettings();
    const loaded = await this.settingsLoading;
    // A write that landed while the file was being read is newer than what was read.
    this.settings ??= loaded;
    return this.settings;
  }

  /**
   * Migrates a file from before the web choice and writes the answer back at once: after the first
   * default-on sync the scope state would read as "synced before" and flip the answer to off.
   */
  private async loadSettings(): Promise<ClaudeImportSettings> {
    const raw = await readJson(this.settingsPath);
    const settings = sanitizeSettings(raw);
    if (raw === null || storedWebChoice(raw) !== undefined) return settings;
    const migrated = { ...settings, web: webSyncSettings(legacyWebChoice(raw, await this.anyScopeSyncedWeb())) };
    if (!this.settings) {
      // A failed write-back still answers this launch; the next launch migrates again.
      await this.queue(() => atomicWrite(this.settingsPath, JSON.stringify(migrated, null, 2))).catch(() => undefined);
    }
    return migrated;
  }

  private async anyScopeSyncedWeb(): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(this.stateDirectory);
    } catch {
      return false; // No state directory: nothing ever synced on this device.
    }
    const scopes = await Promise.all(
      names.filter(name => name.endsWith('.json')).map(name => readJson(join(this.stateDirectory, name)))
    );
    return scopes.some(scopeSyncedWeb);
  }

  async writeSettings(next: ClaudeImportSettings): Promise<ClaudeImportSettings> {
    this.settings = sanitizeSettings(next);
    const snapshot = JSON.stringify(this.settings, null, 2);
    await this.queue(() => atomicWrite(this.settingsPath, snapshot));
    return this.settings;
  }

  scope(scopeKey: string): Promise<ScopeImportState> {
    let loading = this.scopes.get(scopeKey);
    if (!loading) {
      loading = readJson(this.scopePath(scopeKey)).then(raw => {
        const parsed = raw as Partial<ScopeImportState> | null;
        const state = parsed?.version === 1 ? { ...emptyScopeState(), ...parsed } : emptyScopeState();
        state.dismissedHints = Array.isArray(state.dismissedHints) ? state.dismissedHints.filter(isSyncHintId) : [];
        // A mark the server would reject only costs one full list to replace.
        if (typeof state.webChangeMark !== 'string' || Number.isNaN(Date.parse(state.webChangeMark))) {
          state.webChangeMark = null;
        }
        if (typeof state.webFullListAt !== 'number' || !Number.isFinite(state.webFullListAt)) {
          state.webFullListAt = null;
        }
        this.loaded.set(scopeKey, state);
        return state;
      });
      this.scopes.set(scopeKey, loading);
    }
    return loading;
  }

  async saveScope(scopeKey: string): Promise<void> {
    const state = this.loaded.get(scopeKey);
    if (!state) return;
    const snapshot = JSON.stringify(state);
    await this.queue(() => atomicWrite(this.scopePath(scopeKey), snapshot));
  }

  async dismissHint(scopeKey: string, id: SyncHintId): Promise<void> {
    const state = await this.scope(scopeKey);
    if (state.dismissedHints.includes(id)) return;
    state.dismissedHints.push(id);
    await this.saveScope(scopeKey);
  }

  private scopePath(scopeKey: string): string {
    return join(this.stateDirectory, `${assertScopeKey(scopeKey)}.json`);
  }

  private queue(work: () => Promise<void>): Promise<void> {
    const next = this.writing.then(work);
    this.writing = next.catch(() => undefined);
    return next;
  }
}
