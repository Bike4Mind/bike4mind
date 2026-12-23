import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserPageModel } from '@shared/browserPage';
import type { ChatSession } from '@shared/chat';
import { LocalHistory } from './LocalHistory';

/** One chat through the batch path, at the index's current scope and revision unless given. */
const capture = (history: LocalHistory, item: ChatSession, scope = history.scopeKey(), revision = history.revision()) =>
  history.captureMany([item], scope, revision);

const chat = (id: string, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  title: `Chat ${id}`,
  model: 'm',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  mode: 'chat',
  approvalMode: 'ask',
  reasoningEffort: 'default',
  messages: [{ id: 'm', role: 'assistant', content: `the budget lives in ${id}`, createdAt: 'x' }],
  ...overrides,
});

const page = (text: string): BrowserPageModel => ({
  url: 'https://example.com/a',
  title: 'Page',
  capturedAt: '2026-01-01T00:00:00.000Z',
  blocks: [{ id: 'b', kind: 'text', text }],
  actions: [],
  claims: [],
  truncated: false,
});

describe('LocalHistory message search', () => {
  it('captures chats only while the preference is on, whatever the chat page switch says', () => {
    let messages = false;
    const history = new LocalHistory(':memory:', undefined, undefined, () => messages);
    capture(history, chat('a', { historyEnabled: true }));
    expect(history.state()).toEqual({ entries: 0 });
    messages = true;
    capture(history, chat('a'));
    expect(history.searchMessages('budget', { mode: 'chat' }).map(row => row.sessionId)).toEqual(['a']);
    history.close();
  });

  it('filters by mode in the lexical and semantic paths and reports archive state', () => {
    const history = new LocalHistory(':memory:', undefined, undefined, () => true);
    capture(history, chat('a'));
    history.capturePage('b', page('budget page'), history.revision(), { mode: 'code', archived: false });
    // Archiving the chat later carries over to the page it already visited.
    capture(history, chat('b', { mode: 'code', archived: true }));
    expect(history.searchMessages('budget', { mode: 'chat' }).map(row => row.sessionId)).toEqual(['a']);
    const code = history.searchMessages('budget', { mode: 'code' });
    expect(code.map(row => [row.kind, row.archived])).toEqual(
      expect.arrayContaining([
        ['session', true],
        ['page', true],
      ])
    );
    expect(history.searchMessages('budget', { mode: 'code', kinds: ['page'] }).map(row => row.kind)).toEqual(['page']);
    expect(history.searchMessages('budget', { mode: 'code', kinds: [] })).toEqual([]);
    // "budgets" misses FTS, so any hit comes through the semantic path, which must filter too.
    const semantic = history.searchMessages('budgets lives', { mode: 'chat' });
    expect(semantic.every(row => row.mode === 'chat')).toBe(true);
    expect(history.searchMessages('budget', { mode: '' })).toEqual([]);
    expect(history.search('budget').every(row => !('mode' in row) && !('archived' in row))).toBe(true);
    history.close();
  });

  it('refuses to overwrite a newer write with a stale one, but still flips archived at an equal timestamp', () => {
    const history = new LocalHistory(':memory:', undefined, undefined, () => true);
    const newer = chat('x', {
      updatedAt: '2026-01-02T00:00:00.000Z',
      messages: [{ id: 'm', role: 'assistant', content: 'newer', createdAt: 'x' }],
    });
    const older = chat('x', {
      updatedAt: '2026-01-01T00:00:00.000Z',
      messages: [{ id: 'm', role: 'assistant', content: 'older', createdAt: 'x' }],
    });
    capture(history, newer);
    capture(history, older);
    expect(history.searchMessages('newer', { mode: 'chat' })).toHaveLength(1);
    expect(history.searchMessages('older', { mode: 'chat' })).toHaveLength(0);
    capture(history, { ...newer, archived: true });
    expect(history.searchMessages('newer', { mode: 'chat' })[0]).toMatchObject({ archived: true });
    history.close();
  });

  it('removes one kind of a chat, or one kind everywhere, and bumps the revision', () => {
    let scope = 'a';
    const history = new LocalHistory(
      ':memory:',
      () => scope,
      undefined,
      () => true
    );
    capture(history, chat('s'));
    history.capturePage('s', page('budget page'), history.revision(), { mode: 'chat', archived: false });
    const before = history.revision();
    history.removeSession('s', 'a', 'page');
    expect(history.revision()).toBe(before + 1);
    expect(history.searchMessages('budget', { mode: 'chat' }).map(row => row.kind)).toEqual(['session']);
    scope = 'b';
    capture(history, chat('t'));
    history.removeKind('session');
    expect(history.state()).toEqual({ entries: 0 });
    scope = 'a';
    expect(history.state()).toEqual({ entries: 0 });
    history.close();
  });

  it('captures a batch in one transaction with one change signal, and refuses a stale scope or revision', () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const history = new LocalHistory(
      ':memory:',
      () => 'a',
      changed,
      () => true
    );
    try {
      history.captureMany([chat('1'), chat('2'), chat('3')], 'a', history.revision());
      expect(history.state()).toEqual({ entries: 3 });
      vi.advanceTimersByTime(500);
      expect(changed).toHaveBeenCalledTimes(1);
      history.captureMany([chat('4')], 'b', history.revision());
      history.captureMany([chat('5')], 'a', history.revision() - 1);
      expect(history.state()).toEqual({ entries: 3 });
    } finally {
      history.close();
      vi.useRealTimers();
    }
  });

  it('does not name chats the entry cap would prune right away, so a full index settles', () => {
    const history = new LocalHistory(
      ':memory:',
      () => 'a',
      undefined,
      () => true
    );
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
    const sessions = Array.from({ length: 10_050 }, (_, i) => ({ id: `c${i}`, updatedAt: at(i) }));
    history.captureMany(
      sessions.map(({ id, updatedAt }) => chat(id, { updatedAt })),
      'a',
      history.revision()
    );
    expect(history.state()).toEqual({ entries: 10_000 });
    expect(history.staleSessionIds('a', sessions)).toEqual([]);
    // A chat newer than the oldest kept row would stay, so it is still named.
    expect(history.staleSessionIds('a', [{ id: 'new', updatedAt: at(20_000) }])).toEqual(['new']);
    history.close();
  });

  it('names chats whose row is missing, out of date, or from before modes', () => {
    const history = new LocalHistory(
      ':memory:',
      () => 'a',
      undefined,
      () => true
    );
    capture(history, chat('fresh'));
    capture(history, chat('old'));
    const stale = history.staleSessionIds('a', [
      { id: 'fresh', updatedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'old', updatedAt: '2026-02-01T00:00:00.000Z' },
      { id: 'missing', updatedAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(stale).toEqual(['old', 'missing']);
    expect(history.staleSessionIds('b', [{ id: 'missing', updatedAt: 'x' }])).toEqual([]);
    expect(history.staleSessionIds(null, [{ id: 'missing', updatedAt: 'x' }])).toEqual([]);
    history.close();
  });

  it('names a chat whose row is up to date but whose archived flag no longer matches', () => {
    const history = new LocalHistory(
      ':memory:',
      () => 'a',
      undefined,
      () => true
    );
    capture(history, chat('s'));
    expect(history.staleSessionIds('a', [{ id: 's', updatedAt: '2026-01-02T00:00:00.000Z' }])).toEqual([]);
    expect(history.staleSessionIds('a', [{ id: 's', updatedAt: '2026-01-02T00:00:00.000Z', archived: true }])).toEqual([
      's',
    ]);
    history.close();
  });

  it('syncs a chat mode/archive state onto its page rows while message search is off, in the right scope only', () => {
    let scope = 'a';
    const history = new LocalHistory(
      ':memory:',
      () => scope,
      undefined,
      () => false
    );
    history.capturePage('s', page('budget page'), history.revision(), { mode: 'chat', archived: false });
    scope = 'b';
    history.capturePage('s', page('other scope page'), history.revision(), { mode: 'chat', archived: false });
    scope = 'a';
    history.syncPages([{ id: 's', mode: 'chat', archived: true }], 'a');
    expect(history.searchMessages('budget', { mode: 'chat' })[0]).toMatchObject({ archived: true });
    scope = 'b';
    expect(history.searchMessages('other scope', { mode: 'chat' })[0]).toMatchObject({ archived: false });
    history.close();
  });

  it('migrates a version 3 index to version 4, dropping its message rows until they are rewritten', () => {
    const path = join(tmpdir(), `b4m-history-v3-${crypto.randomUUID()}.sqlite`);
    const database = new DatabaseSync(path);
    database.exec(`CREATE TABLE entries(id TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT NOT NULL,
      title TEXT NOT NULL, url TEXT NOT NULL, content TEXT NOT NULL, captured_at TEXT NOT NULL,
      embedding TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL DEFAULT '');
      CREATE VIRTUAL TABLE entries_fts USING fts5(title, content, content='entries', content_rowid='rowid');
      INSERT INTO entries(id, kind, session_id, title, url, content, captured_at, scope)
        VALUES ('a:session:s', 'session', 's', 'Legacy', '', 'budget notes', '2026-01-02T00:00:00.000Z', 'a');
      PRAGMA user_version = 3;`);
    database.close();
    const history = new LocalHistory(
      path,
      () => 'a',
      undefined,
      () => true
    );
    expect(history.state()).toEqual({ entries: 0 });
    expect(history.search('budget')).toEqual([]);
    expect(history.staleSessionIds('a', [{ id: 's', updatedAt: '2026-01-02T00:00:00.000Z' }])).toEqual(['s']);
    capture(history, chat('s'));
    expect(history.searchMessages('budget', { mode: 'chat' }).map(row => row.sessionId)).toEqual(['s']);
    history.close();
    const reopened = new DatabaseSync(path);
    expect(reopened.prepare('PRAGMA user_version').get()?.user_version).toBe(4);
    reopened.close();
    // The drop runs once: a later open keeps the rows written since.
    const again = new LocalHistory(
      path,
      () => 'a',
      undefined,
      () => true
    );
    expect(again.searchMessages('budget', { mode: 'chat' }).map(row => row.sessionId)).toEqual(['s']);
    again.close();
  });

  it('keeps pages visited before the upgrade searchable in every mode and drops the old message rows', () => {
    const path = join(tmpdir(), `b4m-history-v3-${crypto.randomUUID()}.sqlite`);
    const database = new DatabaseSync(path);
    database.exec(`CREATE TABLE entries(id TEXT PRIMARY KEY, kind TEXT NOT NULL, session_id TEXT NOT NULL,
      title TEXT NOT NULL, url TEXT NOT NULL, content TEXT NOT NULL, captured_at TEXT NOT NULL,
      embedding TEXT NOT NULL DEFAULT '[]', scope TEXT NOT NULL DEFAULT '');
      INSERT INTO entries(id, kind, session_id, title, url, content, captured_at, scope) VALUES
        ('acct:page:s:https://example.com/a', 'page', 's', 'Page', 'https://example.com/a', 'budget page', '2026-01-01', 'acct'),
        ('acct:session:s', 'session', 's', 'Chat s', '', 'User: the budget chat', '2026-01-01', 'acct');
      PRAGMA user_version = 3;`);
    database.close();
    const history = new LocalHistory(
      path,
      () => 'acct',
      undefined,
      () => false
    );
    for (const mode of ['chat', 'code'])
      expect(history.searchMessages('budget', { mode }).map(row => [row.kind, row.sessionId])).toEqual([['page', 's']]);
    expect(history.state()).toEqual({ entries: 1 });
    history.close();
  });
});
