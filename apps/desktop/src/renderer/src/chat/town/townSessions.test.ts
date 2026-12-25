import { describe, expect, it } from 'vitest';
import type { ChatArtifactSummary, ChatSessionStatus, ChatSessionSummary } from '@shared/chat';
import type { ClaudeImportKind } from '@shared/claudeImport';
import { TOWN_MAX_ARTIFACTS, TOWN_MAX_CHATS, TOWN_MAX_SESSIONS } from '@shared/town';
import { townArtifacts, townChats, townSessions, townTargetOf, townUser } from './townSessions';

const session = (id: string, over: Partial<ChatSessionSummary> = {}) =>
  ({
    id,
    title: `Title ${id}`,
    mode: 'code',
    messageCount: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...over,
  }) as ChatSessionSummary;
const none = new Map<string, ChatSessionStatus>();

describe('townSessions', () => {
  it('sends id, title, project name and state of coding sessions, and nothing else', () => {
    const project = { name: '/Users/someone/work/app' } as ChatSessionSummary['project'];
    const rows = townSessions(
      [session('a', { project }), session('b', { mode: 'chat' }), session('c', { archived: true })],
      new Map([['a', 'processing']])
    );
    expect(rows).toEqual([{ id: 'a', title: 'Title a', project: 'app', state: 'working' }]);
  });

  it('puts live sessions first, then the newest, and caps the snapshot', () => {
    const many = Array.from({ length: TOWN_MAX_SESSIONS + 5 }, (_, index) =>
      session(`s${index}`, { updatedAt: `2026-10-02T00:${String(index % 60).padStart(2, '0')}:00.000Z` })
    );
    const rows = townSessions([...many, session('old')], new Map([['old', 'processing']]));
    expect(rows).toHaveLength(TOWN_MAX_SESSIONS);
    expect(rows[0].id).toBe('old');
    expect(rows[1].id).toBe('s59');
  });

  it('names nothing in Presenter mode', () => {
    const project = { name: 'app' } as ChatSessionSummary['project'];
    expect(townSessions([session('a', { project })], none, undefined, true)).toEqual([
      { id: 'a', title: 'Session 1', project: '', state: 'idle' },
    ]);
  });

  it('keeps folders and addresses out of a title, and leaves links and plain slashes alone', () => {
    const title = (text: string) => townSessions([session('a', { title: text })], none)[0].title;
    expect(title('Fix /Users/someone/work/app.ts now')).toBe('Fix app.ts now');
    expect(title('See ~/notes/todo.md')).toBe('See todo.md');
    expect(title('Open "C:\\Users\\someone\\x.txt"')).toBe('Open "x.txt"');
    expect(title('Mail someone@example.com')).toBe('Mail [email]');
    expect(title('Read https://example.com/a/b and/or c')).toBe('Read https://example.com/a/b and/or c');
    expect(title('Set path=/Users/someone/work/app.ts')).toBe('Set path=app.ts');
    expect(title('Open file:///Users/someone/x.md')).toBe('Open x.md');
    expect(title('Open file:///C:/Users/someone/x.md')).toBe('Open x.md');
    expect(title('  ')).toBe('Untitled session');
    const project = { name: '/work/someone@example.com' } as ChatSessionSummary['project'];
    expect(townSessions([session('a', { project })], none)[0].project).toBe('[email]');
  });
});

describe('imports', () => {
  const origin = (kind: ClaudeImportKind, forkedAt?: string) => ({
    importOrigin: { kind, sourceId: 'x', importedAt: '', sourceUpdatedAt: '', ...(forkedAt ? { forkedAt } : {}) },
  });
  const rows = (mode: 'code' | 'chat') => [
    session('code-import', { mode, ...origin('claude-code') }),
    session('chat-import', { mode, ...origin('claude-chat') }),
    session('continued-code', { mode, ...origin('claude-code', '2026-10-01T00:00:00.000Z') }),
    session('continued-chat', { mode, ...origin('claude-chat', '2026-10-01T00:00:00.000Z') }),
    session('web', { mode, ...origin('b4m-web') }),
  ];
  const listed = ['continued-code', 'continued-chat', 'web'];

  it('are listed once the user has continued them, and a web chat always', () => {
    expect(townSessions(rows('code'), none).map(row => row.id)).toEqual(listed);
    expect(townChats(rows('chat')).map(row => row.id)).toEqual(listed);
    for (const mode of ['code', 'chat'] as const) {
      const offered = rows(mode).filter(row => townTargetOf(row) !== null);
      expect(offered.map(row => row.id)).toEqual(listed);
    }
  });

  it('stay out when asked for by name, and are not named by an artifact', () => {
    const [code] = rows('code');
    const chat = rows('chat')[1];
    expect(townSessions([code], none, undefined, false, code.id)).toEqual([]);
    expect(townChats([chat], false, chat.id)).toEqual([]);
    const made = { id: 'a', title: 'A', type: 'html', desktopSessionId: code.id } as ChatArtifactSummary;
    expect(townArtifacts([made], [code])[0].sessionId).toBeNull();
  });
});

describe('townChats', () => {
  it('sends id and title of unarchived chats, newest first and capped', () => {
    const chat = (id: string, over: Partial<ChatSessionSummary> = {}) => session(id, { mode: 'chat', ...over });
    const many = Array.from({ length: TOWN_MAX_CHATS + 5 }, (_, index) => chat(`c${index}`));
    const rows = townChats([
      session('code'),
      chat('gone', { archived: true }),
      ...many,
      chat('new', { updatedAt: '2026-10-02T00:00:00.000Z', title: 'Ask sam@example.com about /Users/sam/plan.md' }),
    ]);
    expect(rows).toHaveLength(TOWN_MAX_CHATS);
    expect(rows[0]).toEqual({ id: 'new', title: 'Ask [email] about plan.md' });
    expect(rows.some(row => row.id === 'code' || row.id === 'gone')).toBe(false);
    expect(townChats([chat('a')], true)).toEqual([{ id: 'a', title: 'Chat 1' }]);
  });
});

describe('townArtifacts', () => {
  const artifact = (id: string, over: Partial<ChatArtifactSummary> = {}) =>
    ({
      id,
      title: `Title ${id}`,
      type: 'html',
      description: 'private',
      origin: 'desktop',
      ...over,
    }) as ChatArtifactSummary;

  it('sends id, title, type and a conversation this app still has', () => {
    const rows = townArtifacts(
      [
        artifact('a', { desktopSessionId: 's1', title: 'From /Users/sam/page.html by sam@example.com' }),
        artifact('b', { desktopSessionId: 'elsewhere' }),
        artifact('c', { desktopSessionId: 'old', title: ' ' }),
        artifact('d', { type: 'react' }),
      ],
      [session('s1'), session('old', { archived: true })]
    );
    expect(rows).toEqual([
      { id: 'a', title: 'From page.html by [email]', type: 'html', sessionId: 's1' },
      { id: 'b', title: 'Title b', type: 'html', sessionId: null },
      { id: 'c', title: 'Untitled artifact', type: 'html', sessionId: null },
      { id: 'd', title: 'Title d', type: 'react', sessionId: null },
    ]);
  });

  it('is capped, and names nothing in Presenter mode', () => {
    const many = Array.from({ length: TOWN_MAX_ARTIFACTS + 5 }, (_, index) => artifact(`a${index}`));
    const rows = townArtifacts(many, [], true);
    expect(rows).toHaveLength(TOWN_MAX_ARTIFACTS);
    expect(rows[1]).toEqual({ id: 'a1', title: 'Artifact 2', type: 'html', sessionId: null });
  });
});

describe('something asked for by name', () => {
  it('takes the last place of a full list, once, and changes nothing when it is listed already', () => {
    const rows = <T>(max: number, make: (id: string) => T) =>
      Array.from({ length: max + 5 }, (_, index) => make(`r${String(index).padStart(2, '0')}`));
    const code = rows(TOWN_MAX_SESSIONS, id => session(id));
    const chats = rows(TOWN_MAX_CHATS, id => session(id, { mode: 'chat' }));
    const artifacts = rows(TOWN_MAX_ARTIFACTS, id => ({ id, title: id, type: 'html' }) as ChatArtifactSummary);
    const beyond = { id: 'old', title: 'Old', type: 'svg' } as ChatArtifactSummary;
    for (const [max, list] of [
      [TOWN_MAX_SESSIONS, (keep?: string) => townSessions(code, none, undefined, false, keep)],
      [TOWN_MAX_CHATS, (keep?: string) => townChats(chats, false, keep)],
      [
        TOWN_MAX_ARTIFACTS,
        (keep?: string) =>
          townArtifacts(
            artifacts,
            [],
            false,
            artifacts.find(a => a.id === keep)
          ),
      ],
    ] as const) {
      const cut = `r${max + 2}`;
      const ids = list(cut).map(row => row.id);
      expect(ids).toHaveLength(max);
      expect(ids.at(-1)).toBe(cut);
      expect(ids.slice(0, -1)).toEqual(
        list()
          .slice(0, -1)
          .map(row => row.id)
      );
      expect(list('r00')).toEqual(list());
      expect(list('unknown')).toEqual(list());
    }
    expect(townArtifacts(artifacts, [], false, beyond).at(-1)).toMatchObject({ id: 'old', type: 'svg' });
    expect(townArtifacts([], [], false, beyond)).toHaveLength(1);
  });

  it('is a coding session or a chat, never one the page is not sent', () => {
    expect(townTargetOf(session('a'))).toEqual({ type: 'session', id: 'a' });
    expect(townTargetOf(session('a', { mode: 'chat' }))).toEqual({ type: 'chat', id: 'a' });
    expect(townTargetOf(session('a', { mode: 'studio' }))).toBeNull();
    expect(townTargetOf(session('a', { archived: true }))).toBeNull();
    expect(townTargetOf(session('a', { mode: 'chat', temporary: true }))).toBeNull();
  });
});

describe('townUser', () => {
  it('names the account without ever using an email, and is an admin only when told so', () => {
    const user = (over: object) => townUser({ id: 'u1', ...over } as Parameters<typeof townUser>[0]);
    expect(user({ username: 'someone@example.com' })).toEqual({ id: 'u1', name: 'You', isAdmin: false });
    expect(user({ username: 'sam', nickname: 'Sam', isAdmin: true })).toEqual({ id: 'u1', name: 'Sam', isAdmin: true });
    expect(townUser(undefined)).toEqual({ id: '', name: 'You', isAdmin: false });
  });
});
