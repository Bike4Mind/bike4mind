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
  const { result } = renderHook(() => useToggleReaction(), { wrapper });
  const cached = (key: unknown[], publicId: string) =>
    client
      .getQueryData<InfiniteData<ExploreResponse>>(key)
      ?.pages.flatMap(page => page.items)
      .find(entry => entry.publicId === publicId);
  return { result, cached };
}

describe('useToggleReaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('PUTs a new reaction and updates every cached list at once', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    h.put.mockReturnValue(new Promise(done => (resolve = done)));
    const { result, cached } = setup();

    act(() => result.current.mutate({ publicId: 'a', type: 'useful', on: true }));

    await waitFor(() => expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(4));
    expect(cached(KEY_A, 'a')?.myReactions).toEqual(['useful']);
    expect(cached(KEY_B, 'a')?.reactionCounts.useful).toBe(4);
    expect(cached(KEY_A, 'b')?.reactionCounts.useful).toBe(3);
    expect(h.put).toHaveBeenCalledWith('/api/publish/artifacts/a/reactions/useful');

    act(() =>
      resolve({
        data: { reactionCounts: { hot: 0, useful: 9, beautiful: 0, mindblown: 0 }, myReactions: ['useful'] },
      })
    );
    await waitFor(() => expect(cached(KEY_A, 'a')?.reactionCounts.useful).toBe(9));
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('DELETEs a reaction the viewer takes back', async () => {
    h.del.mockResolvedValue({
      data: { reactionCounts: { hot: 0, useful: 2, beautiful: 0, mindblown: 0 }, myReactions: [] },
    });
    const { result } = setup();
    await act(() => result.current.mutateAsync({ publicId: 'a', type: 'useful', on: false }));
    expect(h.del).toHaveBeenCalledWith('/api/publish/artifacts/a/reactions/useful');
  });

  it('rolls back and shows the toast when saving fails', async () => {
    h.put.mockRejectedValue(new Error('boom'));
    const { result, cached } = setup();

    act(() => result.current.mutate({ publicId: 'a', type: 'hot', on: true }));

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Couldn't save your reaction. Try again."));
    expect(cached(KEY_A, 'a')?.reactionCounts.hot).toBe(0);
    expect(cached(KEY_A, 'a')?.myReactions).toEqual([]);
    expect(cached(KEY_B, 'a')?.reactionCounts.hot).toBe(0);
  });
});
