import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let mockPathname: string | undefined;
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ resolvedLocation: mockPathname === undefined ? undefined : { pathname: mockPathname } }),
}));

let mockCurrentUser: object | null;
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: { currentUser: object | null }) => unknown) => select({ currentUser: mockCurrentUser }),
}));

let mockAuthenticated: boolean;
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useIsFullyAuthenticated: () => mockAuthenticated,
}));

const { apiGet, apiPost, postAnswer } = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  postAnswer: { next: undefined as (() => Promise<unknown>) | undefined },
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: apiGet,
    // The spy records the call, but the answer is made outside it: a spy watches every promise it
    // returns, which would hide a rejection the hook left unhandled.
    post: (...args: unknown[]) => {
      apiPost(...args);
      const answer = postAnswer.next ?? (() => Promise.resolve({ status: 204 }));
      postAnswer.next = undefined;
      return answer();
    },
  },
}));

import { QUEST_PAGE_REPOST_MS, __resetQuestPageVisits, playsRounds, useQuestPageVisits } from './useQuestPageVisits';

const player = { id: 'user-1', isAdmin: false, tags: ['rounds'] };
const staff = { id: 'staff-1', isAdmin: false, tags: [] };
const customer = { id: 'customer-1', isAdmin: false, tags: ['overwatch'] };

let queryClient: QueryClient;

function renderVisits() {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
  return renderHook(() => useQuestPageVisits(), { wrapper });
}

function postedPaths(): unknown[] {
  return apiPost.mock.calls.map(([url, body]) => {
    expect(url).toBe('/api/analytics/quest-page');
    return (body as { path: string }).path;
  });
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockPathname = '/lakes/lake-42';
  mockCurrentUser = player;
  mockAuthenticated = true;
  apiGet.mockReset().mockResolvedValue({ data: { entitlements: [] } });
  apiPost.mockReset();
  postAnswer.next = undefined;
  __resetQuestPageVisits();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('playsRounds', () => {
  it('is true for an admin, a developer, the rounds tag and the staff grant', () => {
    expect(playsRounds({ ...customer, isAdmin: true } as never, undefined)).toBe(true);
    expect(playsRounds({ ...customer, tags: ['Developer'] } as never, undefined)).toBe(true);
    expect(playsRounds({ ...customer, tags: ['Rounds'] } as never, undefined)).toBe(true);
    expect(playsRounds(staff as never, ['base', 'rounds:play'])).toBe(true);
  });

  it('is false for anyone else, an overwatch:pro holder and a padded tag included', () => {
    expect(playsRounds(customer as never, ['base', 'overwatch:pro'])).toBe(false);
    expect(playsRounds({ ...customer, tags: [' rounds'] } as never, undefined)).toBe(false);
    expect(playsRounds({ ...customer, tags: null } as never, undefined)).toBe(false);
  });
});

describe('useQuestPageVisits', () => {
  it("posts the first segment of a player's settled page, and nothing after it", () => {
    renderVisits();

    expect(postedPaths()).toEqual(['/lakes']);
  });

  it('posts / for the home page', () => {
    mockPathname = '/';
    renderVisits();

    expect(postedPaths()).toEqual(['/']);
  });

  it('never posts for a non-player, a signed-out visitor or a page not yet settled', () => {
    mockCurrentUser = customer;
    const { rerender } = renderVisits();
    mockPathname = '/agents';
    rerender();

    mockCurrentUser = null;
    mockPathname = '/skills';
    rerender();

    mockCurrentUser = player;
    mockPathname = undefined;
    rerender();

    expect(apiPost).not.toHaveBeenCalled();
  });

  it("asks for a grant-only player's entitlements in a fresh tab outside the app shell, and posts the landing once they arrive", async () => {
    // A card's Go: a fresh tab on a page outside the shell, so nothing else asks for the entitlements
    // and the cache is empty. The user is remembered, but the session isn't back yet.
    mockCurrentUser = staff;
    mockPathname = '/desktop';
    mockAuthenticated = false;
    apiGet.mockResolvedValue({ data: { entitlements: ['base', 'rounds:play'] } });
    const { rerender } = renderVisits();
    expect(apiGet).not.toHaveBeenCalled();

    mockAuthenticated = true;
    rerender();

    await waitFor(() => expect(postedPaths()).toEqual(['/desktop']));
    expect(apiGet).toHaveBeenCalledOnce();
    expect(apiGet).toHaveBeenCalledWith('/api/entitlements');
  });

  it.each([
    ['an admin', { ...customer, isAdmin: true }],
    ['a developer', { ...customer, tags: ['Developer'] }],
    ['a rounds tag player', player],
  ])('never asks for the entitlements for %s, who plays without them', async (_who, user) => {
    mockCurrentUser = user;
    mockPathname = '/desktop';

    renderVisits();
    // Let a query the hook might have started run.
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(postedPaths()).toEqual(['/desktop']);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it("shares the app shell's entitlements query: with them cached, a grant-only player posts at once and asks again for nothing", async () => {
    mockCurrentUser = staff;
    queryClient.setQueryData(['entitlements'], ['base', 'rounds:play']);

    renderVisits();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(postedPaths()).toEqual(['/lakes']);
    expect(apiGet).not.toHaveBeenCalled();
  });

  it('posts the page a staff member is on when the grant reaches their entitlements later', async () => {
    mockCurrentUser = staff;
    const { rerender } = renderVisits();
    await waitFor(() => expect(apiGet).toHaveBeenCalledOnce());
    expect(apiPost).not.toHaveBeenCalled();

    // As a refetch after the grant is given would.
    act(() => {
      queryClient.setQueryData(['entitlements'], ['base', 'rounds:play']);
    });
    rerender();

    expect(postedPaths()).toEqual(['/lakes']);
  });

  it("posts a fresh tab's first page once the session is restored", () => {
    // A tab opened by a card's Go: the user is remembered, but the session isn't back yet.
    mockAuthenticated = false;
    const { rerender } = renderVisits();
    expect(apiPost).not.toHaveBeenCalled();

    mockAuthenticated = true;
    rerender();

    expect(postedPaths()).toEqual(['/lakes']);
  });

  it('posts a page area once per ten minutes in a tab, and each new area at once', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 16, 9, 0, 0));
    const { rerender } = renderVisits();

    mockPathname = '/lakes/lake-43';
    rerender();
    mockPathname = '/agents';
    rerender();
    mockPathname = '/lakes';
    rerender();
    expect(postedPaths()).toEqual(['/lakes', '/agents']);

    vi.setSystemTime(Date.now() + QUEST_PAGE_REPOST_MS - 1);
    mockPathname = '/lakes/lake-44';
    rerender();
    expect(postedPaths()).toEqual(['/lakes', '/agents']);

    vi.setSystemTime(Date.now() + 1);
    mockPathname = '/lakes/lake-45';
    rerender();
    expect(postedPaths()).toEqual(['/lakes', '/agents', '/lakes']);
  });

  it('keeps the dedupe per user, so another account in the same tab posts its own pages', () => {
    const { rerender } = renderVisits();
    mockCurrentUser = { ...player, id: 'user-2' };
    rerender();

    expect(postedPaths()).toEqual(['/lakes', '/lakes']);
  });

  it('never waits on the post: a post that never settles holds nothing up', () => {
    postAnswer.next = () => new Promise(() => {});
    const { result, rerender } = renderVisits();
    mockPathname = '/agents';
    rerender();

    expect(result.current).toBeUndefined();
    expect(postedPaths()).toEqual(['/lakes', '/agents']);
  });

  it('gives a page area back when its post fails, so the next visit to it posts again', async () => {
    postAnswer.next = () => Promise.reject(new Error('network down'));
    const { rerender } = renderVisits();
    await new Promise(resolve => setTimeout(resolve, 0));

    mockPathname = '/lakes/lake-43';
    rerender();

    expect(postedPaths()).toEqual(['/lakes', '/lakes']);
  });

  it('keeps a page area a later post has claimed when an earlier post to it fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 16, 9, 0, 0));
    let failFirst: (err: Error) => void = () => {};
    postAnswer.next = () =>
      new Promise((_resolve, reject) => {
        failFirst = reject;
      });
    const { rerender } = renderVisits();

    // The first post is still out when the window ends, and the next visit claims the area again.
    vi.setSystemTime(Date.now() + QUEST_PAGE_REPOST_MS);
    mockPathname = '/lakes/lake-43';
    rerender();
    failFirst(new Error('network down'));
    await new Promise(resolve => setTimeout(resolve, 0));

    mockPathname = '/lakes/lake-44';
    rerender();

    expect(postedPaths()).toEqual(['/lakes', '/lakes']);
  });

  it('swallows a failed post', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      postAnswer.next = () => Promise.reject(new Error('network down'));
      renderVisits();
      expect(apiPost).toHaveBeenCalledTimes(1);
      await new Promise(resolve => setTimeout(resolve, 0));
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
  });
});
