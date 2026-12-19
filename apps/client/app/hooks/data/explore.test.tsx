// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import type { ExploreItem, ExploreResponse } from '@bike4mind/common';
import { useToggleReaction } from './explore';

const h = vi.hoisted(() => ({ put: vi.fn(), del: vi.fn(), toastError: vi.fn() }));

vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), put: h.put, delete: h.del } }));
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: vi.fn() } }));

const item = (publicId: string, overrides: Partial<ExploreItem> = {}): ExploreItem => ({
  publicId,
  url: `/p/u/owner/${publicId}`,
  title: `Page ${publicId}`,
  tags: [],
  kind: 'page',
  publishedAt: new Date().toISOString(),
  viewCount: 1,
  periodViews: 1,
  dailyViews: [],
  reactionCounts: { hot: 0, useful: 3, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn: false,
  publisher: { type: 'user', id: 'u1', displayName: 'Ada', avatarUrl: null },
  ...overrides,
});

const KEY_A = ['explore', { tab: 'trending' }];
const KEY_B = ['explore', { tab: 'new' }];

function setup() {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const seed = (key: unknown[]) =>
    client.setQueryData<InfiniteData<ExploreResponse>>(key, {
      pages: [{ items: [item('a'), item('b')], nextSkip: null }],
      pageParams: [0],
    });
  seed(KEY_A);
  seed(KEY_B);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useToggleReaction('a'), { wrapper });
  const cached = (key: unknown[], publicId: string) =>
    client
      .getQueryData<InfiniteData<ExploreResponse>>(key)
      ?.pages.flatMap(page => page.items)
      .find(entry => entry.publicId === publicId);
  return { client, result, cached };
}

type Deferred = { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (error: unknown) => void };
function deferred(): Deferred {
  let resolve: Deferred['resolve'] = () => undefined;
  let reject: Deferred['reject'] = () => undefined;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const counts = (useful: number) => ({ hot: 0, useful, beautiful: 0, mindblown: 0 });

describe('useToggleReaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('updates every cached list before the PUT answers, then takes the server totals', async () => {
    const put = deferred();
    h.put.mockReturnValue(put.promise);
    const { result, cached } = setup();

    act(() => result.current.mutate({ type: 'useful', on: true }));

    expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(4);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual(['useful']);
    expect(cached(KEY_B, 'a')?.reactionCounts.useful).toBe(4);
    expect(cached(KEY_A, 'b')?.reactionCounts.useful).toBe(3);
    await waitFor(() => expect(h.put).toHaveBeenCalledWith('/api/publish/artifacts/a/reactions/useful'));

    act(() => put.resolve({ data: { reactionCounts: counts(9), myReactions: ['useful'] } }));
    await waitFor(() => expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(9));
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('does not cancel an in-flight Explore fetch', async () => {
    h.put.mockReturnValue(new Promise(() => undefined));
    const { client, result } = setup();
    const cancel = vi.spyOn(client, 'cancelQueries');
    act(() => result.current.mutate({ type: 'useful', on: true }));
    await waitFor(() => expect(h.put).toHaveBeenCalled());
    expect(cancel).not.toHaveBeenCalled();
  });

  it('DELETEs a reaction the viewer takes back', async () => {
    h.del.mockResolvedValue({ data: { reactionCounts: counts(2), myReactions: [] } });
    const { result } = setup();
    await act(() => result.current.mutateAsync({ type: 'useful', on: false }));
    expect(h.del).toHaveBeenCalledWith('/api/publish/artifacts/a/reactions/useful');
  });

  it('rolls back only the failed toggle and shows the toast', async () => {
    const put = deferred();
    h.put.mockReturnValue(put.promise);
    const { client, result, cached } = setup();

    act(() => result.current.mutate({ type: 'hot', on: true }));
    expect(cached(KEY_A, 'a')?.reactionCounts.hot).toBe(1);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual(['hot']);

    // Meanwhile another page's count moves and a new page of results loads.
    act(() => {
      client.setQueryData<InfiniteData<ExploreResponse>>(KEY_A, pages =>
        pages
          ? {
              pageParams: [0, 24],
              pages: [
                {
                  ...pages.pages[0],
                  items: pages.pages[0].items.map(entry =>
                    entry.publicId === 'b' ? { ...entry, reactionCounts: counts(7) } : entry
                  ),
                },
                { items: [item('c')], nextSkip: null },
              ],
            }
          : pages
      );
    });

    await act(async () => {
      put.reject(new Error('boom'));
      await put.promise.catch(() => undefined);
    });

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Couldn't save your reaction. Try again."));
    expect(cached(KEY_A, 'a')?.reactionCounts.hot).toBe(0);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);
    expect(cached(KEY_B, 'a')?.reactionCounts.hot).toBe(0);
    expect(cached(KEY_A, 'b')?.reactionCounts.useful).toBe(7);
    expect(cached(KEY_A, 'c')).toBeTruthy();
  });

  it('shows the last confirmed state when two queued toggles on one reaction both fail', async () => {
    const put = deferred();
    h.put.mockReturnValue(put.promise);
    const del = deferred();
    h.del.mockReturnValue(del.promise);
    const { result, cached } = setup();

    act(() => result.current.mutate({ type: 'hot', on: true }));
    act(() => result.current.mutate({ type: 'hot', on: false }));
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);
    await waitFor(() => expect(h.put).toHaveBeenCalled());

    await act(async () => {
      put.reject(new Error('boom'));
      await put.promise.catch(() => undefined);
    });
    // The queued take-back is still the viewer's intent.
    expect(cached(KEY_A, 'a')?.reactionCounts.hot).toBe(0);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);

    await waitFor(() => expect(h.del).toHaveBeenCalled());
    await act(async () => {
      del.reject(new Error('boom'));
      await del.promise.catch(() => undefined);
    });

    await waitFor(() => expect(h.toastError).toHaveBeenCalledTimes(2));
    expect(cached(KEY_A, 'a')?.reactionCounts.hot).toBe(0);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);
    expect(cached(KEY_B, 'a')?.reactionCounts.hot).toBe(0);
    expect(cached(KEY_B, 'a')?.myReactions).toEqual([]);
  });

  it('keeps a queued toggle when the one before it fails', async () => {
    const put = deferred();
    const secondPut = deferred();
    h.put.mockReturnValueOnce(put.promise).mockReturnValueOnce(secondPut.promise);
    const { result, cached } = setup();

    act(() => result.current.mutate({ type: 'hot', on: true }));
    act(() => result.current.mutate({ type: 'useful', on: true }));
    await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));

    await act(async () => {
      put.reject(new Error('boom'));
      await put.promise.catch(() => undefined);
    });
    // "hot" failed and is gone; the still-queued "useful" stays shown.
    expect(cached(KEY_A, 'a')?.myReactions).toEqual(['useful']);
    expect(cached(KEY_A, 'a')?.reactionCounts).toEqual({ hot: 0, useful: 4, beautiful: 0, mindblown: 0 });
  });

  it('sends toggles on one page in order, and the last answer wins', async () => {
    const put = deferred();
    h.put.mockReturnValue(put.promise);
    const del = deferred();
    h.del.mockReturnValue(del.promise);
    const { result, cached } = setup();

    act(() => result.current.mutate({ type: 'useful', on: true }));
    act(() => result.current.mutate({ type: 'useful', on: false }));
    expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(3);
    await waitFor(() => expect(h.put).toHaveBeenCalled());
    expect(h.del).not.toHaveBeenCalled();

    act(() => put.resolve({ data: { reactionCounts: counts(4), myReactions: ['useful'] } }));
    await waitFor(() => expect(h.del).toHaveBeenCalled());
    // The PUT's answer is not written while the DELETE is still out.
    expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(3);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);

    act(() => del.resolve({ data: { reactionCounts: counts(2), myReactions: [] } }));
    await waitFor(() => expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(2));
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);
  });
});
