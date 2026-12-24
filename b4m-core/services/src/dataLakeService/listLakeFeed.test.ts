import { describe, it, expect, beforeEach } from 'vitest';
import {
  DATA_LAKES,
  decodeLakeFeedCursor,
  emptyResearchRunTotals,
  type AccessContext,
  type IDataLakeProposalDocument,
  type IDataLakeResearchRunDocument,
  type IFabFileDocument,
  type ILakeConfigChangeEventDocument,
  type ILakeMembershipChangeEventDocument,
  type LakeEventPageBefore,
  type LakeFeedItem,
  type LakeFeedPage,
} from '@bike4mind/common';
import { listLakeFeed, type FeedLake, type ListLakeFeedAdapters, type LakeFeedViewer } from './listLakeFeed';
import type { LakeGrant } from './manageRule';

const LAKE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const TAG = 'datalake:lake';
const lake: FeedLake = {
  id: LAKE_ID,
  datalakeTag: TAG,
  fileTagPrefix: 'lk:',
  createdByUserId: 'alice',
  organizationId: undefined,
};

let seq = 0;
const oid = () => (++seq).toString(16).padStart(24, '0');
const at = (sec: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec));

type Keyed = { id: string; createdAt: Date };

interface World {
  membership: ILakeMembershipChangeEventDocument[];
  config: ILakeConfigChangeEventDocument[];
  runs: IDataLakeResearchRunDocument[];
  proposals: IDataLakeProposalDocument[];
  files: Map<string, IFabFileDocument>;
  pending: number;
}

let world: World;
beforeEach(() => {
  seq = 0;
  world = { membership: [], config: [], runs: [], proposals: [], files: new Map(), pending: 0 };
});

const newestFirst = (a: Keyed, b: Keyed) =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const olderThan = (row: Keyed, before?: LakeEventPageBefore['before']) =>
  !before || newestFirst(row, { id: before.id, createdAt: before.createdAt }) > 0;

/** Just enough of a Mongo filter for the shapes the service sends: equality, `$in` and `$gte`. */
const matches = (row: Record<string, unknown>, filter: Record<string, unknown>): boolean =>
  Object.entries(filter).every(([field, cond]) => {
    const value = field === '_id' ? row.id : row[field];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as { $in?: unknown[]; $gte?: Date };
      if (c.$in && !c.$in.includes(value)) return false;
      if (c.$gte && !(value instanceof Date && value.getTime() >= c.$gte.getTime())) return false;
      return true;
    }
    return value === cond;
  });

const page = (rows: Keyed[], p: LakeEventPageBefore) =>
  [...rows]
    .sort(newestFirst)
    .filter(r => olderThan(r, p.before))
    .slice(0, p.limit);

const adapters = (): ListLakeFeedAdapters => ({
  db: {
    lakeMembershipChangeEvents: {
      listAddsBefore: async (id, p) =>
        page(
          world.membership.filter(e => e.dataLakeId === id && e.action === 'added'),
          p
        ) as ILakeMembershipChangeEventDocument[],
      find: async filter => world.membership.filter(e => matches(e as never, filter)),
    },
    lakeConfigChangeEvents: {
      listAdmissionsBefore: async (id, p) =>
        page(
          world.config.filter(
            e => e.dataLakeId === id && (e.action === 'approve-proposal' || e.action === 'auto-approve-proposal')
          ),
          p
        ) as ILakeConfigChangeEventDocument[],
      find: async filter => world.config.filter(e => matches(e as never, filter)),
    },
    dataLakeResearchRuns: {
      listFinishedBefore: async (id, p) =>
        page(
          world.runs
            .filter(r => r.dataLakeId === id && (r.status === 'completed' || r.status === 'failed') && r.completedAt)
            .map(r => ({ id: r.id, createdAt: r.completedAt as Date })),
          p
        ).map(k => world.runs.find(r => r.id === k.id) as IDataLakeResearchRunDocument),
    },
    dataLakeProposals: {
      find: async filter => world.proposals.filter(p => matches(p as never, filter)),
      countPendingByLakes: async ids => Object.fromEntries(ids.map(id => [id, world.pending])),
    },
    fabFiles: {
      find: async filter => [...world.files.values()].filter(f => matches(f as never, filter)),
    },
  },
});

const file = (id: string, opts: { member?: boolean; deleted?: boolean; archived?: boolean; createdAt?: Date } = {}) => {
  world.files.set(id, {
    id,
    userId: 'alice',
    fileName: `${id}.md`,
    mimeType: 'text/markdown',
    tags: opts.member === false ? [] : [{ name: TAG, strength: 1 }],
    createdAt: opts.createdAt ?? at(0),
    ...(opts.deleted ? { deletedAt: at(0) } : {}),
    ...(opts.archived ? { archivedAt: at(0) } : {}),
  } as unknown as IFabFileDocument);
};
const untag = (id: string) => {
  const f = world.files.get(id);
  if (f) f.tags = [];
};
const retag = (id: string) => {
  const f = world.files.get(id);
  if (f) f.tags = [{ name: TAG, strength: 1 }];
};

const memberEvent = (fabFileId: string, sec: number, action: 'added' | 'removed' = 'added', id = oid()) => {
  world.membership.push({
    id,
    dataLakeId: LAKE_ID,
    fabFileId,
    action,
    origin: 'person',
    principalKind: 'user',
    principalId: 'alice',
    createdAt: at(sec),
  } as unknown as ILakeMembershipChangeEventDocument);
  return id;
};

const configEvent = (
  action: 'approve-proposal' | 'auto-approve-proposal' | 'restore-proposal' | 'update',
  sec: number,
  admittedFabFileId?: string,
  id = oid()
) => {
  world.config.push({
    id,
    dataLakeId: LAKE_ID,
    action,
    admittedFabFileId,
    changes: [],
    createdAt: at(sec),
  } as unknown as ILakeConfigChangeEventDocument);
  return id;
};

const run = (
  sec: number,
  opts: {
    autoAdmitted?: number;
    status?: 'completed' | 'failed' | 'running';
    apiKeyId?: string;
    startedSec?: number;
  } = {}
) => {
  const id = oid();
  world.runs.push({
    id,
    dataLakeId: LAKE_ID,
    apiKeyId: opts.apiKeyId ?? null,
    status: opts.status ?? 'completed',
    stopReason: 'exhausted',
    spentMicroUsd: 1234,
    totals: { ...emptyResearchRunTotals(), autoAdmitted: opts.autoAdmitted ?? 0, belowRelevance: 4 },
    createdAt: at(opts.startedSec ?? sec),
    completedAt: at(sec),
  } as unknown as IDataLakeResearchRunDocument);
  return id;
};

const proposal = (fabFileId: string, opts: { auto?: boolean; url?: string } = {}) => {
  world.proposals.push({
    id: oid(),
    dataLakeId: LAKE_ID,
    status: 'approved',
    sourceUrl: opts.url ?? 'https://www.example.org/report',
    admittedFabFileId: fabFileId,
    reviewedAt: at(0),
    ...(opts.auto ? { autoAdmission: { configId: 'c1', trustedDomain: 'example.org' } } : {}),
  } as unknown as IDataLakeProposalDocument);
};

const ctx = (userId = 'alice', overrides: Partial<AccessContext> = {}): LakeFeedViewer['ctx'] => ({
  userId,
  isAdmin: false,
  ...overrides,
});
const manager: LakeFeedViewer = { ctx: ctx(), grants: [] };
const reader: LakeFeedViewer = { ctx: ctx('bob'), grants: [] };

const feed = (viewer: LakeFeedViewer, opts: { before?: string; limit?: number } = {}) =>
  listLakeFeed(
    lake,
    viewer,
    { before: opts.before ? decodeLakeFeedCursor(opts.before) : undefined, limit: opts.limit },
    adapters()
  );

/** Walk every page; returns the pages so a test can inspect boundaries. */
const walk = async (viewer: LakeFeedViewer, limit: number): Promise<LakeFeedPage[]> => {
  const pages: LakeFeedPage[] = [];
  let before: string | undefined;
  for (let i = 0; i < 100; i++) {
    const p = await feed(viewer, { before, limit });
    pages.push(p);
    if (!p.hasMore) return pages;
    expect(p.nextCursor).toBeDefined();
    before = p.nextCursor;
  }
  throw new Error('feed did not terminate');
};

const label = (item: LakeFeedItem) => (item.kind === 'file_added' ? item.fabFileId : `run:${item.id}`);

describe('listLakeFeed - ordering and paging', () => {
  it('merges the three sources newest first', async () => {
    file('f1');
    file('f2');
    memberEvent('f1', 10);
    configEvent('approve-proposal', 30, 'f2');
    const r = run(20, { autoAdmitted: 1 });

    const p = await feed(manager);
    expect(p.items.map(label)).toEqual(['f2', `run:${r}`, 'f1']);
    expect(p.hasMore).toBe(false);
    expect(p.nextCursor).toBeUndefined();
  });

  it('dates a run by when it finished: it sorts above a file that joined after it started', async () => {
    file('f1');
    memberEvent('f1', 20);
    const r = run(30, { autoAdmitted: 1, startedSec: 10 });

    const p = await feed(manager);
    expect(p.items.map(label)).toEqual([`run:${r}`, 'f1']);
    expect(p.items[0].at).toBe(at(30).toISOString());
  });

  it('returns a run once when the cursor falls between its start and its finish', async () => {
    file('f1');
    file('f2');
    memberEvent('f1', 10);
    memberEvent('f2', 40);
    const r = run(30, { autoAdmitted: 1, startedSec: 5 });

    const first = await feed(manager, { limit: 1 });
    expect(first.items.map(label)).toEqual(['f2']);
    const seen = (await walk(manager, 1)).flatMap(pg => pg.items.map(label));
    expect(seen).toEqual(['f2', `run:${r}`, 'f1']);
  });

  it('pages with no repeats or gaps, including ties on the timestamp across sources', async () => {
    for (let i = 0; i < 9; i++) file(`f${i}`);
    // Three rows share second 50, two share 40, spread over the three sources.
    memberEvent('f0', 50);
    configEvent('approve-proposal', 50, 'f1');
    run(50, { autoAdmitted: 1 });
    memberEvent('f2', 40);
    configEvent('auto-approve-proposal', 40, 'f3');
    memberEvent('f4', 30);
    run(20);
    memberEvent('f5', 10);
    configEvent('approve-proposal', 5, 'f6');
    memberEvent('f7', 5);
    configEvent('update', 45);

    const all = (await feed(manager, { limit: 50 })).items.map(label);
    expect(all).toHaveLength(10);
    for (const limit of [1, 2, 3, 4]) {
      const pages = await walk(manager, limit);
      const seen = pages.flatMap(p => p.items.map(label));
      expect(seen).toEqual(all);
      for (const p of pages) expect(p.items.length).toBeLessThanOrEqual(limit);
    }
  });

  it('pins pending decisions on the first page only, outside the limit and the cursor', async () => {
    world.pending = 3;
    file('f1');
    file('f2');
    memberEvent('f1', 10);
    memberEvent('f2', 20);

    const first = await feed(manager, { limit: 1 });
    expect(first.pinned).toEqual({ kind: 'decisions_waiting', count: 3 });
    expect(first.items.map(label)).toEqual(['f2']);
    expect(first.hasMore).toBe(true);

    const second = await feed(manager, { limit: 1, before: first.nextCursor });
    expect(second.pinned).toBeUndefined();
    expect(second.items.map(label)).toEqual(['f1']);
    expect(second.hasMore).toBe(false);
  });

  it('keeps going past a window where every row is dropped, and reaches the older items', async () => {
    file('keep-a');
    file('keep-b');
    memberEvent('keep-a', 1);
    memberEvent('keep-b', 2);
    for (let i = 0; i < 40; i++) {
      file(`gone${i}`, { deleted: i % 2 === 0, member: i % 2 === 0 });
      memberEvent(`gone${i}`, 100 + i);
    }

    const first = await feed(manager, { limit: 2 });
    expect(first.items).toEqual([]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();

    const seen = (await walk(manager, 2)).flatMap(p => p.items.map(label));
    expect(seen).toEqual(['keep-b', 'keep-a']);
  });

  it('leaves out an archived file for every viewer, and lists it again once unarchived', async () => {
    file('live');
    file('archived', { archived: true });
    memberEvent('live', 1);
    memberEvent('archived', 2);

    expect((await feed(manager)).items.map(label)).toEqual(['live']);
    expect((await feed(reader)).items.map(label)).toEqual(['live']);

    delete (world.files.get('archived') as { archivedAt?: Date }).archivedAt;
    expect((await feed(reader)).items.map(label)).toEqual(['archived', 'live']);
  });

  it('leaves out an uncurated session summary, and lists it once curated into a notebook', async () => {
    file('live');
    file('summary');
    (world.files.get('summary') as { sessionId?: string }).sessionId = 'session-1';
    memberEvent('live', 1);
    memberEvent('summary', 2);

    expect((await feed(manager)).items.map(label)).toEqual(['live']);
    expect((await feed(reader)).items.map(label)).toEqual(['live']);

    world.files.get('summary')!.tags.push({ name: 'curated-notebook', strength: 1 } as never);
    expect((await feed(reader)).items.map(label)).toEqual(['summary', 'live']);
  });

  it('keeps going past a window of archived files, and reaches the older items', async () => {
    file('keep-a');
    file('keep-b');
    memberEvent('keep-a', 1);
    memberEvent('keep-b', 2);
    for (let i = 0; i < 40; i++) {
      file(`archived${i}`, { archived: true });
      memberEvent(`archived${i}`, 100 + i);
    }

    const first = await feed(manager, { limit: 2 });
    expect(first.items).toEqual([]);
    expect(first.hasMore).toBe(true);

    const seen = (await walk(manager, 2)).flatMap(p => p.items.map(label));
    expect(seen).toEqual(['keep-b', 'keep-a']);
  });

  it('leaves out an archived file that joined through a research admission', async () => {
    file('live');
    file('archived', { archived: true });
    memberEvent('live', 1);
    proposal('archived');
    memberEvent('archived', 10);
    configEvent('approve-proposal', 11, 'archived');

    expect((await feed(manager)).items.map(label)).toEqual(['live']);
    expect((await feed(reader)).items.map(label)).toEqual(['live']);
  });

  it('dates an old file added with "Add existing" by the add, so it is at the top', async () => {
    file('old', { createdAt: new Date('2020-01-01T00:00:00Z') });
    file('recent');
    memberEvent('recent', 10);
    memberEvent('old', 20);

    const p = await feed(manager);
    expect(p.items.map(label)).toEqual(['old', 'recent']);
    expect(p.items[0].at).toBe(at(20).toISOString());
  });
});

describe('listLakeFeed - newest add wins', () => {
  it('drops a file that was added and then removed', async () => {
    file('f1');
    memberEvent('f1', 10);
    memberEvent('f1', 20, 'removed');
    untag('f1');
    expect((await feed(manager)).items).toEqual([]);
  });

  it('shows add, remove, re-add once, at the re-add', async () => {
    file('f1');
    memberEvent('f1', 10);
    memberEvent('f1', 20, 'removed');
    memberEvent('f1', 30);
    const p = await feed(manager);
    expect(p.items.map(label)).toEqual(['f1']);
    expect(p.items[0].at).toBe(at(30).toISOString());
  });

  it('collapses a research admission and its join event into one item', async () => {
    file('f1');
    proposal('f1');
    memberEvent('f1', 10);
    configEvent('approve-proposal', 11, 'f1');
    const items = (await walk(manager, 1)).flatMap(p => p.items);
    expect(items.map(label)).toEqual(['f1']);
    expect(items[0].at).toBe(at(11).toISOString());
  });

  it('never turns an undone approval (restore-proposal) into an item', async () => {
    file('f1');
    configEvent('approve-proposal', 10, 'f1');
    configEvent('restore-proposal', 20, 'f1');
    memberEvent('f1', 20, 'removed');
    untag('f1');
    expect((await feed(manager)).items).toEqual([]);
  });

  it('shows a research admission later untagged and re-tagged once, with its provenance', async () => {
    file('f1');
    proposal('f1', { auto: true });
    configEvent('auto-approve-proposal', 10, 'f1');
    memberEvent('f1', 20, 'removed');
    untag('f1');
    memberEvent('f1', 30);
    retag('f1');
    const items = (await walk(manager, 1)).flatMap(p => p.items);
    expect(items.map(label)).toEqual(['f1']);
    expect(items[0]).toMatchObject({ at: at(30).toISOString(), source: { foundByResearch: true, admission: 'auto' } });
  });
});

describe('listLakeFeed - provenance and projection', () => {
  it('labels an auto-admitted and an approved research file', async () => {
    file('auto');
    file('approved');
    proposal('auto', { auto: true, url: 'https://www.news.example.com/a' });
    proposal('approved', { url: 'https://journal.example.net/b' });
    configEvent('auto-approve-proposal', 10, 'auto');
    configEvent('approve-proposal', 20, 'approved');

    const items = (await feed(manager)).items;
    expect(items).toEqual([
      expect.objectContaining({
        fabFileId: 'approved',
        source: { host: 'journal.example.net', foundByResearch: true, admission: 'approved' },
      }),
      expect.objectContaining({
        fabFileId: 'auto',
        source: { host: 'news.example.com', foundByResearch: true, admission: 'auto' },
      }),
    ]);
  });

  it('gives a reader files and "research added N" only: no spend, drops, admission mode or pending', async () => {
    world.pending = 4;
    file('f1');
    proposal('f1', { auto: true });
    configEvent('auto-approve-proposal', 10, 'f1');
    run(20, { autoAdmitted: 2 });
    run(30, { autoAdmitted: 0 });

    const p = await feed(reader);
    expect(p.pinned).toBeUndefined();
    expect(p.items).toHaveLength(2);
    expect(p.items[0]).toEqual({
      kind: 'run_finished',
      id: expect.any(String),
      at: at(20).toISOString(),
      addedCount: 2,
    });
    expect(p.items[1]).toMatchObject({ source: { host: 'example.org', foundByResearch: true } });
    const raw = JSON.stringify(p);
    for (const word of ['spentMicroUsd', 'belowRelevance', 'stopReason', 'admission', 'decisions_waiting']) {
      expect(raw).not.toContain(word);
    }
  });

  it('gives a manager the full run record, minus the key that started it', async () => {
    run(20, { autoAdmitted: 0, apiKeyId: 'key-1' });
    const [item] = (await feed(manager)).items;
    expect(item).toMatchObject({ kind: 'run_finished', addedCount: 0, run: { spentMicroUsd: 1234 } });
    expect(JSON.stringify(item)).not.toContain('apiKeyId');
  });

  it('treats a creator who transferred the lake away as a reader, and a curator by grant as a manager', async () => {
    world.pending = 1;
    run(20, { autoAdmitted: 1 });
    const grants: LakeGrant[] = [
      { principalType: 'user', principalId: 'carol', role: 'owner' },
      { principalType: 'user', principalId: 'dave', role: 'curator' },
    ];

    const creator = await feed({ ctx: ctx('alice'), grants });
    expect(creator.pinned).toBeUndefined();
    expect(creator.items[0]).not.toHaveProperty('run');

    const curator = await feed({ ctx: ctx('dave'), grants });
    expect(curator.pinned).toEqual({ kind: 'decisions_waiting', count: 1 });
    expect(curator.items[0]).toHaveProperty('run');
  });

  it("forces the reader view for a manager with projection 'reader': no spend, no zero-admit runs, no pinned count", async () => {
    world.pending = 3;
    file('f1');
    memberEvent('f1', 10);
    run(20, { autoAdmitted: 0 });
    run(30, { autoAdmitted: 2 });

    const asManager = await feed(manager);
    expect(asManager.pinned).toEqual({ kind: 'decisions_waiting', count: 3 });
    expect(asManager.items).toHaveLength(3);

    const forced = await listLakeFeed(lake, manager, {}, adapters(), { projection: 'reader' });
    expect(forced.pinned).toBeUndefined();
    expect(forced.items).toHaveLength(2);
    const raw = JSON.stringify(forced);
    for (const word of ['spentMicroUsd', 'belowRelevance', 'stopReason', 'decisions_waiting']) {
      expect(raw).not.toContain(word);
    }
  });

  it('returns nothing for a built-in lake', async () => {
    const p = await listLakeFeed({ ...lake, id: DATA_LAKES[0].id }, manager, {}, adapters());
    expect(p).toEqual({ items: [], hasMore: false });
  });
});
