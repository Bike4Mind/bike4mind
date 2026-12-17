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
    'scopeKey' | 'revision' | 'captureMany' | 'staleSessionIds' | 'removeKind' | 'removeSession' | 'searchMessages'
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
  private readonly backfilledScopes = new Set<string>();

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
    if (!scope || !this.enabled() || scope !== this.deps.history.scopeKey()) return;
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

  /** A search in a scope not yet backfilled starts one; later writes arrive through `written`. */
  ensureBackfilled(): void {
    const scope = this.deps.history.scopeKey();
    if (scope && !this.backfilledScopes.has(scope)) void this.backfill();
  }

  backfill(): Promise<void> {
    this.running ??= this.runBackfill().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }

  private enabledChanged(enabled: boolean): void {
    if (enabled) {
      void this.backfill();
      return;
    }
    this.pending.clear();
    this.backfilledScopes.clear();
    try {
      this.deps.history.removeKind('session');
    } catch (error) {
      this.deps.warn(`CHAT: could not remove indexed messages: ${String(error)}`);
    }
  }

  private flush(): void {
    this.timer = null;
    const scope = this.deps.history.scopeKey();
    const sessions = [...this.pending.values()].filter(entry => entry.scope === scope).map(entry => entry.session);
    this.pending.clear();
    if (!sessions.length || !this.enabled()) return;
    try {
      this.deps.history.captureMany(sessions, scope, this.deps.history.revision());
    } catch (error) {
      this.deps.warn(`CHAT: could not index conversation history: ${String(error)}`);
    }
  }

  private async runBackfill(): Promise<void> {
    const { history } = this.deps;
    let total = 0;
    let done = 0;
    try {
      const scope = history.scopeKey();
      const revision = history.revision();
      if (!scope || !this.enabled()) return;
      // An account switch, a clear or the preference going off mid-run ends it; the rest is not stale.
      const current = () => history.scopeKey() === scope && history.revision() === revision && this.enabled();
      const summaries = (await this.deps.store.list()).sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt)
      );
      if (!current()) return;
      const stale = new Set(history.staleSessionIds(scope, summaries));
      const ids = summaries.filter(summary => stale.has(summary.id)).map(summary => summary.id);
      total = ids.length;
      if (total > 0) this.deps.progress({ done, total });
      for (let start = 0; start < ids.length; start += BATCH_SIZE) {
        const batch = ids.slice(start, start + BATCH_SIZE);
        const sessions = (await Promise.all(batch.map(id => this.deps.store.get(id)))).filter(
          (session): session is ChatSession => session !== null
        );
        if (!current()) return;
        history.captureMany(sessions, scope, revision);
        done += batch.length;
        if (done < total) this.deps.progress({ done, total });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      this.backfilledScopes.add(scope);
    } catch (error) {
      this.deps.warn(`CHAT: could not backfill message search: ${String(error)}`);
    } finally {
      if (total > 0) this.deps.progress({ done: total, total });
    }
  }
}
