import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement, type ReactNode } from 'react';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import type { IChatHistoryItem } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  listener: null as null | ((sessionId: string, quest: unknown) => void),
  unsubscribe: vi.fn(),
}));
vi.mock('./useRealtimeVoice', () => ({
  onRealtimeTurnSaved: (listener: (sessionId: string, quest: unknown) => void) => {
    h.listener = listener;
    return h.unsubscribe;
  },
}));

import { putTurnInChat, useRealtimeTurnsInChat } from './useRealtimeTurnsInChat';

type Pages = InfiniteData<{ data: IChatHistoryItem[]; hasMore: boolean }, unknown>;
const quest = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, prompt: 'p', replies: [], ...extra }) as unknown as IChatHistoryItem;
const KEY = ['quests', 'session', 'nb-1'];

describe('putTurnInChat', () => {
  let client: QueryClient;
  beforeEach(() => {
    client = new QueryClient();
  });

  const seed = (pages: Pages['pages']) =>
    client.setQueryData<Pages>(KEY, { pages, pageParams: pages.map(() => undefined) });
  const read = () => client.getQueryData<Pages>(KEY);

  it('replaces a quest already in the cache by id, merging the new fields', () => {
    seed([{ data: [quest('q2'), quest('q1', { prompt: 'old', keep: 1 })], hasMore: false }]);

    putTurnInChat(client, 'nb-1', quest('q1', { prompt: 'new' }));

    const data = read()!.pages[0].data;
    expect(data.map(q => q.id)).toEqual(['q2', 'q1']);
    expect(data[1]).toMatchObject({ prompt: 'new', keep: 1 });
  });

  it('replaces in a later page and adds nothing', () => {
    seed([
      { data: [quest('q3')], hasMore: true },
      { data: [quest('q1', { prompt: 'old' })], hasMore: false },
    ]);

    putTurnInChat(client, 'nb-1', quest('q1', { prompt: 'new' }));

    const pages = read()!.pages;
    expect(pages[0].data.map(q => q.id)).toEqual(['q3']);
    expect(pages[1].data[0]).toMatchObject({ id: 'q1', prompt: 'new' });
  });

  it('prepends a quest that is not cached to the first page', () => {
    seed([
      { data: [quest('q2')], hasMore: true },
      { data: [quest('q1')], hasMore: false },
    ]);

    putTurnInChat(client, 'nb-1', quest('q3'));

    const pages = read()!.pages;
    expect(pages[0].data.map(q => q.id)).toEqual(['q3', 'q2']);
    expect(pages[1].data.map(q => q.id)).toEqual(['q1']);
    expect(pages[0].hasMore).toBe(true);
  });

  it('leaves a notebook that is not loaded alone', () => {
    putTurnInChat(client, 'nb-1', quest('q1'));
    expect(read()).toBeUndefined();
  });

  it('leaves a cache with no pages alone', () => {
    client.setQueryData<Pages>(KEY, { pages: [], pageParams: [] });
    putTurnInChat(client, 'nb-1', quest('q1'));
    expect(read()!.pages).toEqual([]);
  });

  it('only touches the notebook it was given', () => {
    client.setQueryData<Pages>(['quests', 'session', 'nb-2'], {
      pages: [{ data: [], hasMore: false }],
      pageParams: [undefined],
    });
    putTurnInChat(client, 'nb-1', quest('q1'));
    expect(client.getQueryData<Pages>(['quests', 'session', 'nb-2'])!.pages[0].data).toEqual([]);
  });
});

describe('useRealtimeTurnsInChat', () => {
  beforeEach(() => {
    h.listener = null;
    h.unsubscribe.mockClear();
  });

  const setup = () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const view = renderHook(() => useRealtimeTurnsInChat(), { wrapper });
    return { client, view };
  };

  it('puts each saved turn into its notebook cache', () => {
    const { client } = setup();
    client.setQueryData<Pages>(KEY, { pages: [{ data: [], hasMore: false }], pageParams: [undefined] });

    h.listener!('nb-1', quest('q1'));

    expect(client.getQueryData<Pages>(KEY)!.pages[0].data.map(q => q.id)).toEqual(['q1']);
  });

  it('stops listening on unmount', () => {
    const { view } = setup();
    view.unmount();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
  });
});
