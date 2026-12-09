import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { Permission } from '@bike4mind/common';
import { useSessionViewOnly } from './useSessionViewOnly';

const state = vi.hoisted(() => ({
  currentSession: null as Record<string, unknown> | null,
  currentSessionId: null as string | null,
  currentUser: null as { id: string; groups: string[] | null } | null,
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSession: state.currentSession, currentSessionId: state.currentSessionId }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: { currentUser: typeof state.currentUser }) => unknown) =>
    select({ currentUser: state.currentUser }),
}));

const notebook = (users: Array<{ userId: string; permissions: Permission[] }>, groups: unknown[] = []) => ({
  id: 's1',
  userId: 'owner',
  users,
  groups,
});

beforeEach(() => {
  state.currentSessionId = 's1';
  state.currentUser = { id: 'guest', groups: [] };
  state.currentSession = null;
});

describe('useSessionViewOnly', () => {
  it('is view-only for a member who joined by link (read and share, no update)', () => {
    state.currentSession = notebook([{ userId: 'guest', permissions: [Permission.read, Permission.share] }]);
    expect(renderHook(() => useSessionViewOnly()).result.current).toBe(true);
  });

  it('is not view-only once the owner grants update', () => {
    state.currentSession = notebook([
      { userId: 'guest', permissions: [Permission.read, Permission.share, Permission.update] },
    ]);
    expect(renderHook(() => useSessionViewOnly()).result.current).toBe(false);
  });

  it('is not view-only for the owner', () => {
    state.currentUser = { id: 'owner', groups: [] };
    state.currentSession = notebook([]);
    expect(renderHook(() => useSessionViewOnly()).result.current).toBe(false);
  });

  it('counts an update grant held through a group, as the server does', () => {
    state.currentUser = { id: 'guest', groups: ['g1'] };
    state.currentSession = notebook([], [{ groupId: 'g1', permissions: [Permission.read, Permission.update] }]);
    expect(renderHook(() => useSessionViewOnly()).result.current).toBe(false);
  });

  it('stays editable while the open session has not caught up with the id', () => {
    state.currentSession = notebook([{ userId: 'guest', permissions: [Permission.read] }]);
    expect(renderHook(() => useSessionViewOnly('s2')).result.current).toBe(false);
  });
});
