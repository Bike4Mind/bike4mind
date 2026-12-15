import React from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';
import { reloadKeepingTemporaryChat } from '@client/app/utils/reloadKeepingTemporaryChat';
import { notebookIdFromPath, resetCloseTemporaryChatForTests, useCloseTemporaryChat } from './useCloseTemporaryChat';

type FakeSession = { id: string; retentionMode?: string; surface?: string; origin?: { channel: string } };
const h = vi.hoisted(() => ({
  pathname: '/new',
  currentSession: null as FakeSession | null,
  navigate: vi.fn(),
  put: vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: h.pathname }),
  useNavigate: () => h.navigate,
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { put: h.put } }));
vi.mock('@client/app/contexts/SessionsContext', () => ({ useSessions: () => ({ currentSession: h.currentSession }) }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: { getState: () => ({ accessToken: 'token-1' }) },
}));

const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
const queryClient = new QueryClient();

const Harness: React.FC = () => {
  useCloseTemporaryChat();
  return null;
};
const ui = () => (
  <QueryClientProvider client={queryClient}>
    <Harness />
  </QueryClientProvider>
);

/** Moves the route and the loaded session together, as the app does once the new route loads. */
const open = (rerender: (node: React.ReactElement) => void, pathname: string, session: FakeSession | null) => {
  h.pathname = pathname;
  h.currentSession = session;
  rerender(ui());
};

const deletes = () =>
  fetchSpy.mock.calls.map(call => {
    const [url, init] = call as unknown as [string, RequestInit];
    return [url, init.method, init.keepalive];
  });

const temporary: FakeSession = { id: 't1', retentionMode: 'temporary' };

describe('useCloseTemporaryChat', () => {
  beforeEach(() => {
    resetCloseTemporaryChatForTests();
    fetchSpy.mockClear();
    h.navigate.mockReset();
    h.put.mockReset().mockResolvedValue({});
    vi.stubGlobal('fetch', fetchSpy);
    h.pathname = '/notebooks/t1';
    h.currentSession = temporary;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('deletes a temporary chat when the route moves off it, once', () => {
    queryClient.setQueryData(['quests', 'session', 't1'], { pages: [] });
    const { rerender } = render(ui());
    expect(fetchSpy).not.toHaveBeenCalled();

    open(rerender, '/new', null);
    expect(deletes()).toEqual([['/api/sessions/t1', 'DELETE', true]]);
    expect((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toEqual({
      Authorization: 'Bearer token-1',
    });
    expect(queryClient.getQueryData(['quests', 'session', 't1'])).toBeUndefined();

    open(rerender, '/notebooks/s2', { id: 's2' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  // The session still loaded when the route has already moved must not be taken for the open chat.
  it('ignores a stale session left over from the previous route', () => {
    h.pathname = '/notebooks/s1';
    h.currentSession = { id: 's1' };
    const { rerender } = render(ui());

    open(rerender, '/notebooks/t2', { id: 's1' });
    open(rerender, '/notebooks/s3', { id: 's3' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Same, but the leftover is a temporary chat: only the route-match check keeps it from being recorded.
  it('does not record a stale temporary session as the open chat', () => {
    h.pathname = '/notebooks/s0';
    h.currentSession = { id: 's0' };
    const { rerender } = render(ui());

    open(rerender, '/notebooks/t2', { id: 'stale-temp', retentionMode: 'temporary' });
    open(rerender, '/notebooks/s3', { id: 's3' });
    expect(fetchSpy).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never deletes the optimistic id when the first send swaps in the real one', () => {
    const optimistic: FakeSession = { id: 'optimistic-session-1', retentionMode: 'temporary' };
    h.pathname = '/notebooks/optimistic-session-1';
    h.currentSession = optimistic;
    const { rerender } = render(ui());

    open(rerender, '/notebooks/t1', temporary);
    expect(fetchSpy).not.toHaveBeenCalled();

    open(rerender, '/new', null);
    expect(deletes()).toEqual([['/api/sessions/t1', 'DELETE', true]]);
  });

  it('keeps the chat while its own route changes underneath it', () => {
    const { rerender } = render(ui());
    open(rerender, '/notebooks/t1/knowledge', temporary);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('deletes the open chat when the tab is closed or reloaded', () => {
    render(ui());
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(deletes()).toEqual([['/api/sessions/t1', 'DELETE', true]]);
  });

  it('keeps the chat when the page goes into the back/forward cache', () => {
    render(ui());
    act(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps the chat through a reload the app asks for, and closes it on the next one', () => {
    const reload = vi.fn();
    const originalLocation = window.location;
    // jsdom's location.reload is non-configurable, so spyOn cannot wrap it.
    Object.defineProperty(window, 'location', { configurable: true, value: { ...originalLocation, reload } });
    try {
      render(ui());
      reloadKeepingTemporaryChat();
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(deletes()).toEqual([['/api/sessions/t1', 'DELETE', true]]);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('keeps an open chat alive, and leaves for a new chat once the server has erased it', async () => {
    vi.useFakeTimers();
    render(ui());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    });
    expect(h.put).toHaveBeenCalledWith('/api/sessions/t1', {});
    expect(h.navigate).not.toHaveBeenCalled();

    h.put.mockRejectedValue({ response: { status: 404 } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6 * 3_600_000);
    });
    expect(h.navigate).toHaveBeenCalledWith({ to: '/new' });
  });

  it('never deletes an ordinary chat or the admin assistant session', () => {
    h.currentSession = { id: 't1' };
    const { rerender } = render(ui());
    open(rerender, '/notebooks/a1', { id: 'a1', retentionMode: 'temporary', surface: ADMIN_ASSISTANT_SURFACE });
    open(rerender, '/notebooks/c1', { id: 'c1', retentionMode: 'temporary', origin: { channel: 'cli' } });
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    open(rerender, '/new', null);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('deletes the chat when the layout goes away, but not on an immediate remount', () => {
    vi.useFakeTimers();
    const first = render(ui());
    first.unmount();
    render(ui());
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    resetCloseTemporaryChatForTests();
    const second = render(ui());
    second.unmount();
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(deletes()).toEqual([['/api/sessions/t1', 'DELETE', true]]);
  });
});

describe('notebookIdFromPath', () => {
  it.each([
    ['/notebooks/abc', 'abc'],
    ['/notebooks/abc/knowledge', 'abc'],
    ['/notebooks', null],
    ['/new', null],
  ])('%s -> %s', (path, id) => {
    expect(notebookIdFromPath(path)).toBe(id);
  });
});
