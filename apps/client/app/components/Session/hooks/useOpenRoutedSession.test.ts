import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSyncExternalStore } from 'react';
import { act, renderHook } from '@testing-library/react';

// The sessions context the hook reads, as a small store. Like the real changeSession, it ignores an optimistic id
// and otherwise moves the context only after a tick (the real one awaits the session fetch first).
const sessions = vi.hoisted(() => {
  let current: string | null = null;
  const listeners = new Set<() => void>();
  const set = (id: string | null) => {
    current = id;
    listeners.forEach(listener => listener());
  };
  return {
    get: () => current,
    set,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changeSession: vi.fn(async (id: string) => {
      if (id.startsWith('tmp-')) return;
      await Promise.resolve();
      set(id);
    }),
    setCurrentSessionId: vi.fn((id: string | null) => set(id)),
    setCurrentSession: vi.fn(),
  };
});

vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({
    currentSessionId: useSyncExternalStore(sessions.subscribe, sessions.get),
    changeSession: sessions.changeSession,
    setCurrentSessionId: sessions.setCurrentSessionId,
    setCurrentSession: sessions.setCurrentSession,
  }),
}));
vi.mock('@client/app/utils/sessionActivityCleanup', () => ({ recordSessionActivity: vi.fn() }));

import { useOpenRoutedSession } from './useOpenRoutedSession';

type Route = { id: string | undefined; loading: boolean };

const renderRoute = (route: Route) =>
  renderHook(({ id, loading }: Route) => useOpenRoutedSession(id, loading), { initialProps: route });

const flush = () => act(async () => await Promise.resolve());

/** A first send on /new: the send path sets the context itself (tmp id, then the real one) as the URL follows. */
const sendFromNew = async () => {
  const view = renderRoute({ id: undefined, loading: false });
  act(() => sessions.setCurrentSessionId('tmp-1'));
  view.rerender({ id: 'tmp-1', loading: false });
  act(() => sessions.setCurrentSessionId('fresh'));
  view.rerender({ id: 'fresh', loading: false });
  await flush();
  return view;
};

afterEach(() => {
  vi.clearAllMocks();
  sessions.set(null);
});

describe('useOpenRoutedSession', () => {
  it('opens the routed notebook once it has loaded', async () => {
    const view = renderRoute({ id: 'loaded', loading: true });
    expect(sessions.changeSession).not.toHaveBeenCalled();
    view.rerender({ id: 'loaded', loading: false });
    await flush();
    expect(sessions.changeSession).toHaveBeenCalledWith('loaded');
    expect(sessions.get()).toBe('loaded');
  });

  it('lets a notebook it opened be switched away from while its URL is still shown', async () => {
    const view = renderRoute({ id: 'loaded', loading: false });
    await flush();
    await act(async () => await sessions.changeSession('walk'));
    await flush();
    view.unmount();
    expect(sessions.changeSession).toHaveBeenCalledTimes(2);
    expect(sessions.get()).toBe('walk');
  });

  it('lets a notebook made by a first send be switched away from the same way', async () => {
    const view = await sendFromNew();
    expect(sessions.get()).toBe('fresh');
    // The tutorial launcher's resume: the walk's notebook becomes current before it leaves this URL.
    await act(async () => await sessions.changeSession('walk'));
    await flush();
    view.unmount();
    await flush();
    expect(sessions.changeSession).not.toHaveBeenCalledWith('fresh');
    expect(sessions.get()).toBe('walk');
  });

  it('opens another notebook the URL moves to after a first send', async () => {
    const view = await sendFromNew();
    view.rerender({ id: 'other', loading: false });
    await flush();
    expect(sessions.changeSession).toHaveBeenCalledWith('other');
    expect(sessions.get()).toBe('other');
  });

  it('opens the sent notebook again after the route clears the session and comes back to it', async () => {
    const view = await sendFromNew();
    view.rerender({ id: undefined, loading: false });
    expect(sessions.setCurrentSessionId).toHaveBeenLastCalledWith(null);
    view.rerender({ id: 'fresh', loading: false });
    await flush();
    expect(sessions.changeSession).toHaveBeenCalledWith('fresh');
    expect(sessions.get()).toBe('fresh');
  });

  it('does not retry an open that failed', async () => {
    sessions.changeSession.mockImplementationOnce(async () => undefined);
    const view = renderRoute({ id: 'gone', loading: false });
    await flush();
    view.rerender({ id: 'gone', loading: false });
    act(() => sessions.set('walk'));
    await flush();
    expect(sessions.changeSession).toHaveBeenCalledTimes(1);
  });
});
