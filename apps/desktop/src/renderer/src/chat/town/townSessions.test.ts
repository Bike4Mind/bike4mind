import { describe, expect, it } from 'vitest';
import type { ChatSessionStatus, ChatSessionSummary } from '@shared/chat';
import { TOWN_MAX_SESSIONS } from '@shared/town';
import { townSessions, townUser } from './townSessions';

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
    expect(title('  ')).toBe('Untitled session');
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
