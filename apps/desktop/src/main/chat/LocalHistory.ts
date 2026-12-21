import { existsSync, renameSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { BrowserPageModel } from '@shared/browserPage';
import type { ChatSession } from '@shared/chat';
import type {
  LocalHistoryKind,
  LocalHistoryResult,
  LocalHistoryState,
  LocalMessageSearchResult,
} from '@shared/history';
import { redact } from '../../shared/redact';

const SCHEMA_VERSION = 4;
const MAX_ENTRIES = 10_000;
const MAX_CONTENT_CHARS = 100_000;
const EMBEDDING_SIZE = 64;
const CHANGED_DEBOUNCE_MS = 500;
// SQLite primary result codes; an errcode can carry an extended code in the high bits.
const SQLITE_RESULT_MASK = 0xff;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

export type HistoryEntryMeta = { mode: string; archived: boolean };

/** Thrown by migrate() on a file newer than this build understands; matched by type, not message. */
export class NewerLocalHistoryVersionError extends Error {}

export type MessageSearchOptions = { mode: string; kinds?: readonly LocalHistoryKind[]; limit?: number };

function safeUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

function safeContent(value: string): string {
  return redact(value)
    .replace(/\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .slice(0, MAX_CONTENT_CHARS);
}

export class LocalHistory {
  private readonly db: DatabaseSync;
  private captureRevision = 0;
  private changedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    path: string,
    private readonly scope: () => string | null = () => 'default',
    private readonly changed: () => void = () => {},
    /** The app-wide "search message text" preference; pages follow each chat's own switch instead. */
    private readonly messagesEnabled: () => boolean = () => false
  ) {
    this.db = new DatabaseSync(path);
    try {
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    if (this.changedTimer) clearTimeout(this.changedTimer);
    this.changedTimer = null;
    this.db.close();
  }

  scopeKey(): string | null {
    return this.scope();
  }

  /** Invalidates pending reads when history is removed before their capture finishes. */
  revision(): number {
    return this.captureRevision;
  }

  /** Captures a batch in one transaction with one prune, so a backfill does not rewrite the index per chat. */
  captureMany(sessions: readonly ChatSession[], expectedScope: string | null, expectedRevision: number): void {
    if (!sessions.length || !this.accepts(expectedScope, expectedRevision)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const session of sessions) this.putSession(session);
      this.prune();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.notifyChanged();
  }

  capturePage(
    sessionId: string,
    model: BrowserPageModel,
    expectedRevision = this.captureRevision,
    meta: HistoryEntryMeta = { mode: '', archived: false }
  ): void {
    if (!this.scope() || expectedRevision !== this.captureRevision) return;
    const content = safeContent(
      model.blocks
        .flatMap(block => ('text' in block ? [block.text] : block.kind === 'image' ? [block.alt] : []))
        .join('\n')
    );
    const url = safeUrl(model.url);
    if (!url || !content.trim()) return;
    this.put(
      `page:${sessionId}:${url}`,
      'page',
      sessionId,
      safeContent(model.title),
      url,
      content,
      model.capturedAt,
      meta
    );
    this.prune();
    this.notifyChanged();
  }

  /**
   * The ids among `sessions` whose message row is missing, older than the chat, written before
   * rows carried a mode, or stale on their archived flag, so a backfill re-reads only those. Once
   * the scope is at MAX_ENTRIES, a chat older than its oldest row is skipped: prune would drop it
   * right after the write.
   */
  staleSessionIds(
    expectedScope: string | null,
    sessions: readonly { id: string; updatedAt: string; archived?: boolean }[]
  ): string[] {
    if (!expectedScope || this.scope() !== expectedScope) return [];
    const read = this.db.prepare("SELECT captured_at, mode, archived FROM entries WHERE id = ? AND kind = 'session'");
    const fill = this.db
      .prepare('SELECT COUNT(*) AS entries, MIN(captured_at) AS oldest FROM entries WHERE scope = ?')
      .get(expectedScope) as { entries: number; oldest: string | null };
    const cutoff = fill.entries >= MAX_ENTRIES ? fill.oldest : null;
    return sessions
      .filter(session => {
        const row = read.get(`${expectedScope}:session:${session.id}`) as
          { captured_at: string; mode: string; archived: number } | undefined;
        if (!row && cutoff !== null && session.updatedAt < cutoff) return false;
        if (!row || row.captured_at !== session.updatedAt || row.mode === '') return true;
        return (row.archived === 1) !== (session.archived === true);
      })
      .map(session => session.id);
  }

  /** All scopes, so a startup purge can check before paying for a delete that would touch nothing. */
  hasKind(kind: LocalHistoryKind): boolean {
    return this.db.prepare('SELECT 1 FROM entries WHERE kind = ? LIMIT 1').get(kind) !== undefined;
  }

  /**
   * Carries each chat's mode/archive state onto its page rows without touching message rows, so
   * archiving stays correct on disk even while "search message text" is off and captureMany never runs.
   */
  syncPages(sessions: readonly Pick<ChatSession, 'id' | 'mode' | 'archived'>[], expectedScope: string | null): void {
    if (!sessions.length || !expectedScope || this.scope() !== expectedScope) return;
    this.db.exec('BEGIN IMMEDIATE');
    let changed = 0;
    try {
      for (const session of sessions)
        changed += this.syncPageMeta(session.id, { mode: session.mode, archived: session.archived === true });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (changed > 0) this.notifyChanged();
  }

  search(query: string, limit = 30): LocalHistoryResult[] {
    return this.query(query, limit, null).map(({ mode: _mode, archived: _archived, ...result }) => result);
  }

  /** Rows of one chat mode, plus pages visited before rows carried a mode, which match every mode. */
  searchMessages(query: string, options: MessageSearchOptions): LocalMessageSearchResult[] {
    if (!options.mode) return [];
    return this.query(query, options.limit ?? 30, { mode: options.mode, kinds: options.kinds ?? ['session', 'page'] });
  }

  clear(): LocalHistoryState {
    const scope = this.scope();
    if (!scope) return { entries: 0 };
    this.db.prepare('DELETE FROM entries WHERE scope = ?').run(scope);
    this.captureRevision += 1;
    this.flushChanged();
    return this.state();
  }

  removeSession(sessionId: string, expectedScope = this.scope(), kind?: LocalHistoryKind): void {
    if (!expectedScope) return;
    if (kind)
      this.db
        .prepare('DELETE FROM entries WHERE session_id = ? AND scope = ? AND kind = ?')
        .run(sessionId, expectedScope, kind);
    else this.db.prepare('DELETE FROM entries WHERE session_id = ? AND scope = ?').run(sessionId, expectedScope);
    this.captureRevision += 1;
    this.flushChanged();
  }

  /** Forgets every row of one kind in every scope: turning message search off removes what it indexed. */
  removeKind(kind: LocalHistoryKind): void {
    this.db.prepare('DELETE FROM entries WHERE kind = ?').run(kind);
    this.captureRevision += 1;
    this.flushChanged();
  }

  state(): LocalHistoryState {
    const scope = this.scope();
    if (!scope) return { entries: 0 };
    const row = this.db.prepare('SELECT CAST(COUNT(*) AS TEXT) AS count FROM entries WHERE scope = ?').get(scope) as {
      count: string;
    };
    return { entries: Number(row.count) };
  }

  private accepts(expectedScope: string | null, expectedRevision: number): boolean {
    return (
      this.messagesEnabled() &&
      !!expectedScope &&
      this.scope() === expectedScope &&
      expectedRevision === this.captureRevision
    );
  }

  private putSession(session: ChatSession): void {
    const content = safeContent(
      session.messages
        .filter(message => !message.system)
        .map(message => `${message.role === 'user' ? 'User' : 'Assistant'}: ${message.content}`)
        .join('\n')
    );
    const meta = { mode: session.mode, archived: session.archived === true };
    this.put(
      `session:${session.id}`,
      'session',
      session.id,
      safeContent(session.title),
      '',
      content,
      session.updatedAt,
      meta
    );
    // A chat's visited pages carry its mode and archive state too, so they filter the same way.
    this.syncPageMeta(session.id, meta);
  }

  /** Returns the number of page rows actually changed, so callers can skip notifyChanged on a no-op. */
  private syncPageMeta(sessionId: string, meta: HistoryEntryMeta): number {
    const scope = this.scope();
    if (!scope) return 0;
    const result = this.db
      .prepare(
        `UPDATE entries SET mode = ?, archived = ? WHERE scope = ? AND session_id = ? AND kind = 'page'
           AND (mode != ? OR archived != ?)`
      )
      .run(meta.mode, meta.archived ? 1 : 0, scope, sessionId, meta.mode, meta.archived ? 1 : 0);
    return Number(result.changes);
  }

  private query(
    query: string,
    limit: number,
    filter: { mode: string; kinds: readonly LocalHistoryKind[] } | null
  ): LocalMessageSearchResult[] {
    const scope = this.scope();
    if (!scope || !query.trim()) return [];
    if (filter && !filter.kinds.length) return [];
    const resultLimit = Number.isFinite(limit) ? Math.max(1, Math.min(Math.trunc(limit), 100)) : 30;
    const match = query
      .trim()
      .split(/\s+/)
      .map(term => `"${term.replaceAll('"', '""')}"`)
      .join(' AND ');
    if (!match) return [];
    const where = filter
      ? ` AND (e.mode = ? OR (e.kind = 'page' AND e.mode = '')) AND e.kind IN (${filter.kinds.map(() => '?').join(', ')})`
      : '';
    const whereArgs = filter ? [filter.mode, ...filter.kinds] : [];
    const rows = this.db
      .prepare(
        `SELECT e.id, e.kind, e.session_id, e.title, e.url, e.captured_at, e.mode, e.archived,
              snippet(entries_fts, 1, '<mark>', '</mark>', '...', 20) AS snippet
         FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid
        WHERE entries_fts MATCH ? AND e.scope = ?${where} ORDER BY bm25(entries_fts), e.captured_at DESC LIMIT ?`
      )
      .all(match, scope, ...whereArgs, resultLimit) as Record<string, unknown>[];
    const lexical = rows.map(toResult);
    if (lexical.length >= resultLimit) return lexical;
    const seen = new Set(lexical.map(row => row.id));
    const queryVector = embedding(query);
    // Score against id+embedding only; fetching full content (up to 100k chars) for every one of
    // the 500 candidates on every search is the expensive part, and most never make the cut.
    const candidates = (
      this.db
        .prepare(
          `SELECT e.id, e.embedding FROM entries e WHERE e.scope = ?${where} ORDER BY e.captured_at DESC LIMIT 500`
        )
        .all(scope, ...whereArgs) as Record<string, unknown>[]
    )
      .map(row => ({ id: String(row.id), embedding: String(row.embedding ?? '') }))
      .filter(row => !seen.has(row.id))
      .map(row => ({ id: row.id, score: cosine(queryVector, parseEmbedding(row.embedding)) }))
      .filter(candidate => candidate.score >= 0.2)
      .sort((left, right) => right.score - left.score)
      .slice(0, resultLimit - lexical.length);
    if (!candidates.length) return lexical;
    const fullRows = this.db
      .prepare(
        `SELECT e.id, e.kind, e.session_id, e.title, e.url, e.captured_at, e.mode, e.archived, e.content
           FROM entries e WHERE e.id IN (${candidates.map(() => '?').join(', ')})`
      )
      .all(...candidates.map(candidate => candidate.id)) as Record<string, unknown>[];
    const rowsById = new Map(fullRows.map(row => [String(row.id), row] as const));
    const semantic = candidates
      .map(candidate => rowsById.get(candidate.id))
      .filter((row): row is Record<string, unknown> => row !== undefined)
      .map(row => toResult({ ...row, snippet: snippet(String(row.content ?? ''), query) }));
    return [...lexical, ...semantic];
  }

  private put(
    id: string,
    kind: LocalHistoryKind,
    sessionId: string,
    title: string,
    url: string,
    content: string,
    at: string,
    meta: HistoryEntryMeta
  ): void {
    const scope = this.scope();
    if (!scope) return;
    const storedId = `${scope}:${id}`;
    // >=, not >: archiving keeps updatedAt, so an equal timestamp still has to flip the archived flag.
    this.db
      .prepare(
        `INSERT INTO entries(id, kind, session_id, title, url, content, captured_at, embedding, scope, mode, archived)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title, content=excluded.content,
         captured_at=excluded.captured_at, embedding=excluded.embedding, mode=excluded.mode, archived=excluded.archived
         WHERE excluded.captured_at >= entries.captured_at`
      )
      .run(
        storedId,
        kind,
        sessionId,
        title,
        url,
        content,
        at,
        JSON.stringify(embedding(`${title}\n${content}`)),
        scope,
        meta.mode,
        meta.archived ? 1 : 0
      );
  }

  private prune(): void {
    const scope = this.scope();
    if (!scope) return;
    this.db
      .prepare(
        'DELETE FROM entries WHERE rowid IN (SELECT rowid FROM entries WHERE scope = ? ORDER BY captured_at DESC LIMIT -1 OFFSET ?)'
      )
      .run(scope, MAX_ENTRIES);
  }

  // Trailing: a backfill writes many batches, and each search subscriber re-reads on every signal.
  private notifyChanged(): void {
    if (this.changedTimer) clearTimeout(this.changedTimer);
    this.changedTimer = setTimeout(() => {
      this.changedTimer = null;
      this.changed();
    }, CHANGED_DEBOUNCE_MS);
  }

  private flushChanged(): void {
    if (this.changedTimer) clearTimeout(this.changedTimer);
    this.changedTimer = null;
    this.changed();
  }

  private migrate(): void {
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version > SCHEMA_VERSION)
      throw new NewerLocalHistoryVersionError('Local history was created by a newer Bike4Mind version.');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (version === 1) this.db.exec("ALTER TABLE entries ADD COLUMN embedding TEXT NOT NULL DEFAULT '[]'");
      // Legacy rows have no verified owner. Keep them inaccessible rather than assigning
      // them to whichever account happens to be signed in during migration.
      if (version > 0 && version < 3) this.db.exec("ALTER TABLE entries ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
      // An empty mode marks a page from before modes. Message rows from before were kept under a
      // chat's own switch, which no longer governs them: drop them, and the app-wide message search
      // preference re-indexes from the chats themselves when it is on.
      if (version > 0 && version < 4) {
        this.db.exec("ALTER TABLE entries ADD COLUMN mode TEXT NOT NULL DEFAULT ''");
        this.db.exec('ALTER TABLE entries ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
        this.db.exec("DELETE FROM entries WHERE kind = 'session'");
      }
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT NOT NULL,
        title TEXT NOT NULL, url TEXT NOT NULL, content TEXT NOT NULL, captured_at TEXT NOT NULL,
        embedding TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0);
      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(title, content, content='entries', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content); END;
      CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content); END;
      CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
        INSERT INTO entries_fts(entries_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content);
        INSERT INTO entries_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content); END;
      CREATE INDEX IF NOT EXISTS entries_session ON entries(scope, session_id);
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
      if (version < SCHEMA_VERSION) this.db.exec("INSERT INTO entries_fts(entries_fts) VALUES ('rebuild')");
      if (version === 1) {
        const rows = this.db.prepare('SELECT id, title, content FROM entries').all() as {
          id: string;
          title: string;
          content: string;
        }[];
        const update = this.db.prepare('UPDATE entries SET embedding = ? WHERE id = ?');
        for (const row of rows) update.run(JSON.stringify(embedding(`${row.title}\n${row.content}`)), row.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * Opens a LocalHistory file, setting a corrupt, not-a-database, or newer-version file aside and
 * starting fresh rather than leaving history off for good. Any other error (locked, permission,
 * disk full) is rethrown untouched, so a good file merely in use elsewhere is never moved.
 */
export function openLocalHistory(
  path: string,
  scope: () => string | null = () => 'default',
  changed: () => void = () => {},
  messagesEnabled: () => boolean = () => false,
  onSetAside?: (reason: string) => void
): LocalHistory {
  try {
    return new LocalHistory(path, scope, changed, messagesEnabled);
  } catch (error) {
    if (path === ':memory:' || !isUnreadableFileError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    setAside(path);
    const history = new LocalHistory(path, scope, changed, messagesEnabled);
    onSetAside?.(reason);
    return history;
  }
}

function isUnreadableFileError(error: unknown): boolean {
  if (error instanceof NewerLocalHistoryVersionError) return true;
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode !== 'number') return false;
  const code = errcode & SQLITE_RESULT_MASK;
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
}

function setAside(path: string): void {
  renameOver(path, `${path}.unreadable`);
  renameOver(`${path}-wal`, `${path}.unreadable-wal`);
  renameOver(`${path}-shm`, `${path}.unreadable-shm`);
}

function renameOver(from: string, to: string): void {
  if (!existsSync(from)) return;
  rmSync(to, { force: true });
  renameSync(from, to);
}

function toResult(row: Record<string, unknown>): LocalMessageSearchResult {
  return {
    id: String(row.id),
    kind: row.kind === 'page' ? 'page' : 'session',
    sessionId: String(row.session_id),
    title: String(row.title),
    ...(row.url ? { url: String(row.url) } : {}),
    snippet: String(row.snippet ?? ''),
    capturedAt: String(row.captured_at),
    mode: String(row.mode ?? ''),
    archived: Number(row.archived ?? 0) === 1,
  };
}

function embedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_SIZE).fill(0);
  for (const token of text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []) {
    let hash = 2166136261;
    for (const char of token) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    vector[Math.abs(hash) % EMBEDDING_SIZE] += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map(value => value / norm);
}

function parseEmbedding(value: string): number[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(Number) : [];
  } catch {
    return [];
  }
}

function cosine(left: number[], right: number[]): number {
  if (left.length !== EMBEDDING_SIZE || right.length !== EMBEDDING_SIZE) return 0;
  return left.reduce((sum, value, index) => sum + value * right[index], 0);
}

function snippet(content: string, query: string): string {
  const token = query.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  const index = content.toLowerCase().indexOf(token);
  const start = Math.max(0, index < 0 ? 0 : index - 80);
  return content.slice(start, start + 240);
}
