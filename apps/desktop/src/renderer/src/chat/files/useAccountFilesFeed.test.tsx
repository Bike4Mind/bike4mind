// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountFilesApi } from '@shared/accountFiles';
import { useAccountFilesFeed } from './useAccountFilesFeed';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ListResult = Awaited<ReturnType<AccountFilesApi['list']>>;
type Feed = ReturnType<typeof useAccountFilesFeed>;

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

const page = (nextCursor: string | null): ListResult => ({ ok: true, files: [], nextCursor });

function deferred() {
  let resolve: (value: ListResult) => void = () => {};
  const promise = new Promise<ListResult>(done => (resolve = done));
  return { promise, resolve };
}

async function mount(list: AccountFilesApi['list']) {
  const api = { list } as AccountFilesApi;
  const latest: { current: Feed | null } = { current: null };
  function Probe() {
    latest.current = useAccountFilesFeed(api, '', '0');
    return null;
  }
  root = createRoot(document.createElement('div'));
  await act(async () => root?.render(<Probe />));
  return latest;
}

describe('useAccountFilesFeed', () => {
  it('sends one request for a cursor when loadMore is called twice before a render', async () => {
    const next = deferred();
    const list = vi.fn<AccountFilesApi['list']>(async ({ cursor }) => (cursor ? next.promise : page('c1')));
    const feed = await mount(list);

    act(() => {
      feed.current?.loadMore();
      feed.current?.loadMore();
    });

    expect(list.mock.calls.filter(([request]) => request.cursor === 'c1')).toHaveLength(1);
    await act(async () => next.resolve(page(null)));
  });

  it('loads the next page once the previous one has resolved', async () => {
    const list = vi.fn<AccountFilesApi['list']>(async ({ cursor }) => page(cursor === 'c1' ? 'c2' : 'c1'));
    const feed = await mount(list);

    await act(async () => feed.current?.loadMore());
    await act(async () => feed.current?.loadMore());

    expect(list.mock.calls.map(([request]) => request.cursor)).toEqual([undefined, 'c1', 'c2']);
  });
});
