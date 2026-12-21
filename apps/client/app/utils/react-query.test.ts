import { describe, it, expect } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { replaceQueryData, stableSubscriptionKey, updateAllQueryData, updateSingleQueryDataFast } from './react-query';

type CacheItem = {
  id: string;
  updatedAt?: Date;
  value?: string;
  _optimistic?: boolean;
};

const queryKey = ['items'];
const options = { keysAllowedToCreate: [] };

describe('updateSingleQueryDataFast', () => {
  it('keeps sibling fields of a { data } cache entry when deleting an item', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKey, {
      data: [{ id: 'item-1' }, { id: 'item-2' }],
      totalPages: 3,
      totalItems: 42,
    });

    updateSingleQueryDataFast(queryClient, queryKey, 'delete', { id: 'item-1' }, options);

    expect(queryClient.getQueryData(queryKey)).toEqual({
      data: [{ id: 'item-2' }],
      totalPages: 3,
      totalItems: 42,
    });
  });

  it('keeps sibling fields of a { data } cache entry when updating an existing item', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKey, {
      data: [
        { id: 'item-1', value: 'old' },
        { id: 'item-2', value: 'other' },
      ],
      totalPages: 3,
      totalItems: 42,
    });

    updateSingleQueryDataFast(queryClient, queryKey, 'write', { id: 'item-1', value: 'new' }, options);

    const cached = queryClient.getQueryData<{ data: CacheItem[]; totalPages: number; totalItems: number }>(queryKey);
    expect(cached?.totalPages).toBe(3);
    expect(cached?.totalItems).toBe(42);
    expect(cached?.data.map(item => [item.id, item.value])).toEqual([
      ['item-1', 'new'],
      ['item-2', 'other'],
    ]);
  });

  it('keeps sibling fields of a { data } cache entry when creating a new item', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKey, {
      data: [{ id: 'item-1', value: 'old' }],
      totalPages: 3,
      totalItems: 42,
    });

    updateSingleQueryDataFast(
      queryClient,
      queryKey,
      'write',
      { id: 'item-2', value: 'created' },
      {
        keysAllowedToCreate: [['items']],
      }
    );

    const cached = queryClient.getQueryData<{ data: CacheItem[]; totalPages: number; totalItems: number }>(queryKey);
    expect(cached?.totalPages).toBe(3);
    expect(cached?.totalItems).toBe(42);
    expect(cached?.data.map(item => [item.id, item.value])).toEqual([
      ['item-2', 'created'],
      ['item-1', 'old'],
    ]);
  });

  it('replaces an optimistic infinite-query item with an older authoritative document', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKey, {
      pages: [
        {
          data: [
            {
              id: 'item-1',
              updatedAt: new Date('2030-01-01'),
              value: 'client placeholder',
              _optimistic: true,
            },
          ],
        },
      ],
      pageParams: [{ page: 1 }],
    });

    updateSingleQueryDataFast(
      queryClient,
      queryKey,
      'write',
      { id: 'item-1', updatedAt: new Date('2025-01-01'), value: 'server value' },
      options
    );

    const result = queryClient.getQueryData<{ pages: Array<{ data: CacheItem[] }> }>(queryKey);
    expect(result?.pages[0].data[0]).toMatchObject({ value: 'server value' });
    expect(result?.pages[0].data[0]).not.toHaveProperty('_optimistic');
  });

  it('leaves a paged entry whose pages carry no data array untouched instead of throwing', () => {
    const queryClient = new QueryClient();
    const pages = [{ items: [{ id: 'item-1' }], cursor: 'next' }];
    queryClient.setQueryData(queryKey, { pages, pageParams: [undefined] });

    expect(() =>
      updateSingleQueryDataFast(queryClient, queryKey, 'write', { id: 'item-1', value: 'server value' }, options)
    ).not.toThrow();
    expect(() => updateSingleQueryDataFast(queryClient, queryKey, 'delete', { id: 'item-1' }, options)).not.toThrow();
    expect(() =>
      updateSingleQueryDataFast(queryClient, queryKey, 'write', { id: 'item-2' }, { keysAllowedToCreate: [queryKey] })
    ).not.toThrow();

    const result = queryClient.getQueryData<{ pages: typeof pages }>(queryKey);
    expect(result?.pages[0]).toEqual(pages[0]);
  });

  it('keeps the newer document when both cache entries are authoritative', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<CacheItem[]>(queryKey, [
      { id: 'item-1', updatedAt: new Date('2030-01-01'), value: 'newer server value' },
    ]);

    updateSingleQueryDataFast(
      queryClient,
      queryKey,
      'write',
      { id: 'item-1', updatedAt: new Date('2025-01-01'), value: 'stale server value' },
      options
    );

    expect(queryClient.getQueryData<CacheItem[]>(queryKey)?.[0].value).toBe('newer server value');
  });

  it.each([
    ['paginated', { data: [], meta: {} }],
    ['array', []],
    ['single', null],
  ] as const)('replaces and clears optimistic entries in the %s cache shape', (_name, shape) => {
    const queryClient = new QueryClient();
    const optimistic: CacheItem = {
      id: 'item-1',
      updatedAt: new Date('2030-01-01'),
      value: 'client',
      _optimistic: true,
    };
    queryClient.setQueryData(
      queryKey,
      Array.isArray(shape) ? [optimistic] : shape === null ? optimistic : { ...shape, data: [optimistic] }
    );

    updateSingleQueryDataFast(
      queryClient,
      queryKey,
      'write',
      { id: 'item-1', updatedAt: new Date('2025-01-01'), value: 'server' },
      options
    );

    const result = queryClient.getQueryData<CacheItem[] | CacheItem | { data: CacheItem[] }>(queryKey);
    const item = Array.isArray(result) ? result[0] : result && 'data' in result ? result.data[0] : result;
    expect(item).toMatchObject({ value: 'server' });
    expect(item).not.toHaveProperty('_optimistic');
  });

  it('keeps the marker on timestamp-less partial writes', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<CacheItem[]>(queryKey, [
      { id: 'item-1', updatedAt: new Date('2030-01-01'), value: 'client', _optimistic: true },
    ]);

    updateSingleQueryDataFast(queryClient, queryKey, 'write', { id: 'item-1', value: 'pinned' }, options);

    expect(queryClient.getQueryData<CacheItem[]>(queryKey)?.[0]).toMatchObject({
      value: 'pinned',
      _optimistic: true,
    });
  });

  it('uses timestamp LWW between optimistic writes', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData<CacheItem[]>(queryKey, [
      { id: 'item-1', updatedAt: new Date('2030-01-01'), value: 'newer', _optimistic: true },
    ]);

    updateSingleQueryDataFast(
      queryClient,
      queryKey,
      'write',
      { id: 'item-1', updatedAt: new Date('2025-01-01'), value: 'older', _optimistic: true },
      options
    );

    expect(queryClient.getQueryData<CacheItem[]>(queryKey)?.[0].value).toBe('newer');
  });
});

describe('updateAllQueryData', () => {
  it('writes an org doc without touching an invite-links page under the same prefix', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['organizations', 'org-1'], { id: 'org-1', name: 'Old' });
    const linksPage = { pages: [{ links: [], nextCursor: undefined }], pageParams: [undefined] };
    queryClient.setQueryData(['organizations', 'org-1', 'invite-links'], linksPage);

    expect(() => updateAllQueryData(queryClient, 'organizations', 'write', { id: 'org-1', name: 'New' })).not.toThrow();

    expect(queryClient.getQueryData(['organizations', 'org-1'])).toMatchObject({ id: 'org-1', name: 'New' });
    expect(queryClient.getQueryData(['organizations', 'org-1', 'invite-links'])).toEqual(linksPage);
  });
});

describe('replaceQueryData', () => {
  it('re-ids an optimistic entry and strips its marker for timestamped server data', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKey, {
      pages: [{ data: [{ id: 'temp', updatedAt: new Date('2030-01-01'), _optimistic: true }] }],
      pageParams: [{ page: 1 }],
    });

    await replaceQueryData(queryClient, queryKey, 'temp', {
      id: 'real',
      updatedAt: new Date('2025-01-01'),
    });

    const result = queryClient.getQueryData<{ pages: Array<{ data: CacheItem[] }> }>(queryKey);
    expect(result?.pages[0].data[0]).toMatchObject({ id: 'real' });
    expect(result?.pages[0].data[0]).not.toHaveProperty('_optimistic');
  });
});

describe('replaceQueryData with a finished quest already cached', () => {
  type QuestItem = { id: string; status: string; replies: string[]; updatedAt?: Date; _optimistic?: boolean };
  const questsKey = ['quests', 'session', 's-1'];
  const read = (queryClient: QueryClient) =>
    queryClient.getQueryData<{ pages: Array<{ data: QuestItem[] }> }>(questsKey)?.pages[0].data;

  it('keeps a terminal quest when a stale running copy of it arrives late', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(questsKey, {
      pages: [
        {
          data: [
            { id: 'optimistic-quest-s-1', status: 'running', replies: [], _optimistic: true },
            { id: 'q-1', status: 'done', replies: ['ok'], updatedAt: new Date('2030-01-01T00:00:02Z') },
          ],
        },
      ],
      pageParams: [{ page: 1 }],
    });

    await replaceQueryData(queryClient, questsKey, 'optimistic-quest-s-1', {
      id: 'q-1',
      status: 'running',
      replies: [],
      updatedAt: new Date('2030-01-01T00:00:01Z'),
    });

    expect(read(queryClient)).toEqual([expect.objectContaining({ id: 'q-1', status: 'done', replies: ['ok'] })]);
  });

  it('keeps a terminal quest even when the stale copy carries no timestamp', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(questsKey, {
      pages: [
        {
          data: [
            { id: 'optimistic-quest-s-1', status: 'running', replies: [], _optimistic: true },
            { id: 'q-1', status: 'done', replies: ['ok'], updatedAt: new Date('2030-01-01T00:00:02Z') },
          ],
        },
      ],
      pageParams: [{ page: 1 }],
    });

    await replaceQueryData(queryClient, questsKey, 'optimistic-quest-s-1', {
      id: 'q-1',
      status: 'running',
      replies: [],
    });

    expect(read(queryClient)).toEqual([expect.objectContaining({ id: 'q-1', status: 'done', replies: ['ok'] })]);
  });

  it('still replaces the optimistic placeholder when no real copy is cached yet', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(questsKey, {
      pages: [{ data: [{ id: 'optimistic-quest-s-1', status: 'running', replies: [], _optimistic: true }] }],
      pageParams: [{ page: 1 }],
    });

    await replaceQueryData(queryClient, questsKey, 'optimistic-quest-s-1', {
      id: 'q-1',
      status: 'running',
      replies: [],
      updatedAt: new Date('2030-01-01T00:00:01Z'),
    });

    expect(read(queryClient)).toEqual([expect.objectContaining({ id: 'q-1', status: 'running' })]);
  });
});

describe('stableSubscriptionKey', () => {
  it('produces identical keys for distinct-but-equal query objects', () => {
    // Two separate object instances with the same contents - the exact churn
    // case where a caller passes a fresh inline `{ isChunk: false }` each render.
    const a = stableSubscriptionKey({ isChunk: false });
    const b = stableSubscriptionKey({ isChunk: false });
    expect(a).toBe(b);
  });

  it('is insensitive to key ordering', () => {
    expect(stableSubscriptionKey({ a: 1, b: 2 })).toBe(stableSubscriptionKey({ b: 2, a: 1 }));
  });

  it('serializes nested mongo operators stably', () => {
    expect(stableSubscriptionKey({ age: { $gt: 18 } })).toBe(stableSubscriptionKey({ age: { $gt: 18 } }));
    // nested operator key order must not matter either
    expect(stableSubscriptionKey({ x: { $gt: 1, $lt: 9 } })).toBe(stableSubscriptionKey({ x: { $lt: 9, $gt: 1 } }));
  });

  it('serializes array values ($in) stably and order-sensitively within the array', () => {
    expect(stableSubscriptionKey({ id: { $in: ['a', 'b'] } })).toBe(stableSubscriptionKey({ id: { $in: ['a', 'b'] } }));
    // arrays are ordered data - different order is a different logical query
    expect(stableSubscriptionKey({ id: { $in: ['a', 'b'] } })).not.toBe(
      stableSubscriptionKey({ id: { $in: ['b', 'a'] } })
    );
  });

  it('distinguishes different queries', () => {
    expect(stableSubscriptionKey({ _id: '1' })).not.toBe(stableSubscriptionKey({ _id: '2' }));
    expect(stableSubscriptionKey({ isChunk: false })).not.toBe(stableSubscriptionKey({ isChunk: true }));
  });

  it('serializes Date values by value, not as empty objects', () => {
    // QueryableType permits Date - without special-casing, both collapse to {} and a
    // real query change (different date) would be silently missed.
    const a = stableSubscriptionKey({ createdAt: { $gt: new Date('2020-01-01') } });
    const b = stableSubscriptionKey({ createdAt: { $gt: new Date('2021-01-01') } });
    expect(a).not.toBe(b);
    // identical dates still collapse to one key
    expect(stableSubscriptionKey({ createdAt: { $gt: new Date('2020-01-01') } })).toBe(a);
  });

  it('serializes RegExp values by value, not as empty objects', () => {
    expect(stableSubscriptionKey({ name: { $regex: /foo/i } })).not.toBe(
      stableSubscriptionKey({ name: { $regex: /bar/i } })
    );
  });

  it('gives null and {} distinct, stable keys', () => {
    expect(stableSubscriptionKey(null)).toBe(stableSubscriptionKey(null));
    expect(stableSubscriptionKey({})).toBe(stableSubscriptionKey({}));
    // a null query means "do not subscribe" - it must not collide with an empty match-all query
    expect(stableSubscriptionKey(null)).not.toBe(stableSubscriptionKey({}));
  });
});
