import type { ChatSession, ChatSessionSummary } from '@shared/chat';
import type { LocalMessageSearchResult } from '@shared/history';
import { resolveMessageSearch } from '@shared/messageSearch';
import type { LocalHistory } from './LocalHistory';
import type { MessageSearchPreference } from './messageSearchPreference';

const COALESCE_MS = 1000;
const BATCH_SIZE = 25;

export type IndexingProgress = { done: number; total: number };

export type MessageSearchState = { enabled: boolean; explicit: boolean; nudgeDismissed: boolean };

export type MessageSearchPatch = { enabled?: boolean; nudgeDismissed?: true };

export type MessageSearchResults = { messages: LocalMessageSearchResult[]; pages: LocalMessageSearchResult[] };

/** What the host protocol serves; the runtime holds one only when the history index opened. */
export type MessageSearchControl = {
  state(): MessageSearchState;
  set(patch: MessageSearchPatch): Promise<MessageSearchState>;
  search(query: string, mode: string, limit?: number): MessageSearchResults;
};

export type MessageIndexerDeps = {
  history: Pick<
    LocalHistory,
    | 'scopeKey'
    | 'revision'
    | 'captureMany'
    | 'staleSessionIds'
    | 'removeKind'
    | 'removeSession'
    | 'searchMessages'
    | 'hasKind'
    | 'syncPages'
  >;
  store: { list(): Promise<ChatSessionSummary[]>; get(id: string): Promise<ChatSession | null> };
  preference: Pick<MessageSearchPreference, 'current' | 'update'>;
  progress(progress: IndexingProgress): void;
  stateChanged(state: MessageSearchState): void;
  warn(message: string): void;
};

/**
 * Keeps chat messages in the local index while "search message text" is on: every session write
 * the store reports (SessionStore.setWriteObserver), coalesced per chat, plus a newest-first
 * backfill of chats written before. No Electron here, so a headless host indexes the same way.
 */
export class MessageIndexer implements MessageSearchControl {
  private readonly pending = new Map<string, { session: ChatSession; scope: string }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private rerun = false;
  /** Total of the last progress reported below done, closed once when the passes end. */
  private openTotal = 0;
  /** The history revision each scope was last backfilled at; a clear or delete since makes it stale. */
  private readonly backfilledScopes = new Map<string, number>();
  /** Chats the store wrote while a backfill batch was being read; see runBackfill. */
  private writtenDuringRead: Set<string> | null = null;

  constructor(private readonly deps: MessageIndexerDeps) {}

  enabled(): boolean {
    return resolveMessageSearch(this.deps.preference.current().messageSearch);
  }

  state(): MessageSearchState {
    const value = this.deps.preference.current();
    return {
      enabled: resolveMessageSearch(value.messageSearch),
      explicit: value.messageSearch !== undefined,
      nudgeDismissed: value.nudgeDismissed === true,
    };
  }

  /** Turning message search off forgets every indexed message; turning it on starts a backfill. */
  async set(patch: MessageSearchPatch): Promise<MessageSearchState> {
    const before = this.enabled();
    await this.deps.preference.update({
      ...(patch.enabled !== undefined ? { messageSearch: patch.enabled } : {}),
      ...(patch.nudgeDismissed ? { nudgeDismissed: true } : {}),
    });
    const after = this.enabled();
    if (after !== before) this.enabledChanged(after);
    const state = this.state();
    this.deps.stateChanged(state);
    return state;
  }

  /** Message hits only while the preference is on; page hits follow each chat's own switch. */
  search(query: string, mode: string, limit?: number): MessageSearchResults {
    const { history } = this.deps;
    const enabled = this.enabled();
    if (enabled) this.ensureBackfilled();
    return {
      messages: enabled ? history.searchMessages(query, { mode, kinds: ['session'], limit }) : [],
      pages: history.searchMessages(query, { mode, kinds: ['page'], limit }),
    };
  }

  written(session: ChatSession, scope: string | null): void {
    // A temporary chat is deleted once left, so it never enters the search index. Queued whether
    // or not message search is on: flush() still needs to sync the chat's mode/archived onto pages.
    if (session.temporary || !scope || scope !== this.deps.history.scopeKey()) return;
    this.writtenDuringRead?.add(session.id);
    this.pending.set(session.id, { session, scope });
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), COALESCE_MS);
  }

  removed(sessionId: string, scope: string | null): void {
    this.pending.delete(sessionId);
    if (!scope) return;
    try {
      this.deps.history.removeSession(sessionId, scope);
    } catch (error) {
      this.deps.warn(`CHAT: could not remove a chat from local history: ${String(error)}`);
    }
  }

  /**
   * A search in a scope not backfilled since the history last changed starts one, so chats removed
   * by "Clear local history" come back; later writes arrive through `written`.
   */
  ensureBackfilled(): void {
    const { history } = this.deps;
    const scope = history.scopeKey();
    if (scope && this.backfilledScopes.get(scope) !== history.revision()) void this.backfill();
  }

  /** A call during a run queues one more pass, since the run may already be ending on a stale revision. */
  backfill(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.rerun = false;
        await this.runBackfill();
      } while (this.rerun && this.enabled());
    })().finally(() => {
      this.running = null;
      this.rerun = false;
      const total = this.openTotal;
      this.openTotal = 0;
      if (total > 0) this.deps.progress({ done: total, total });
    });
    return this.running;
  }

  /** Runs the normal backfill when the preference is on; otherwise finishes a purge missed at quit. */
  async start(): Promise<void> {
    if (this.enabled()) return this.backfill();
    try {
      if (this.deps.history.hasKind('session')) this.purgeMessages();
    } catch (error) {
      this.deps.warn(`CHAT: could not remove indexed messages: ${String(error)}`);
    }
  }

  /** Writes what is still pending, so an archive made in the last second before quitting is not lost. */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.flush();
  }

  private enabledChanged(enabled: boolean): void {
    if (enabled) {
      void this.backfill();
      return;
    }
    this.backfilledScopes.clear();
    this.purgeMessages();
  }

  private purgeMessages(): void {
    try {
      this.deps.history.removeKind('session');
    } catch (error) {
      this.deps.warn(`CHAT: could not remove indexed messages: ${String(error)}`);
    }
  }

  private flush(): void {
    this.timer = null;
    if (!this.pending.size) return;
    const scope = this.deps.history.scopeKey();
    const sessions = [...this.pending.values()].filter(entry => entry.scope === scope).map(entry => entry.session);
    this.pending.clear();
    if (!sessions.length) return;
    try {
      if (this.enabled()) this.deps.history.captureMany(sessions, scope, this.deps.history.revision());
      else this.deps.history.syncPages(sessions, scope);
    } catch (error) {
      this.deps.warn(`CHAT: could not index conversation history: ${String(error)}`);
    }
  }

  private async runBackfill(): Promise<void> {
    const { history } = this.deps;
    let done = 0;
    try {
      const scope = history.scopeKey();
      const revision = history.revision();
      if (!scope || !this.enabled()) return;
      // An account switch or the preference going off ends the run; a clear or a chat delete
      // (a revision bump) ends this pass and queues another over the same scope.
      const current = () => {
        if (history.scopeKey() === scope && history.revision() === revision && this.enabled()) return true;
        if (history.scopeKey() === scope && this.enabled()) this.rerun = true;
        return false;
      };
      const summaries = (await this.deps.store.list()).sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt)
      );
      if (!current()) return;
      const stale = new Set(history.staleSessionIds(scope, summaries));
      const ids = summaries.filter(summary => stale.has(summary.id)).map(summary => summary.id);
      const total = ids.length;
      if (total > 0) this.reportProgress({ done, total });
      for (let start = 0; start < ids.length; start += BATCH_SIZE) {
        const batch = ids.slice(start, start + BATCH_SIZE);
        const writtenDuringRead = new Set<string>();
        this.writtenDuringRead = writtenDuringRead;
        let sessions: ChatSession[];
        try {
          sessions = (await Promise.all(batch.map(id => this.deps.store.get(id)))).filter(
            (session): session is ChatSession => session !== null
          );
        } finally {
          this.writtenDuringRead = null;
        }
        if (!current()) return;
        // A chat written mid-read may be older here than its live write, and archiving keeps
        // updatedAt, so no timestamp tells them apart. The live write indexes it instead.
        history.captureMany(
          sessions.filter(session => !writtenDuringRead.has(session.id)),
          scope,
          revision
        );
        done += batch.length;
        if (done < total) this.reportProgress({ done, total });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      this.backfilledScopes.set(scope, revision);
    } catch (error) {
      this.deps.warn(`CHAT: could not backfill message search: ${String(error)}`);
    }
  }

  private reportProgress(progress: IndexingProgress): void {
    this.openTotal = progress.total;
    this.deps.progress(progress);
  }
}
