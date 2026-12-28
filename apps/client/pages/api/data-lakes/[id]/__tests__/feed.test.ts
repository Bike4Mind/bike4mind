import { describe, it, expect, vi, beforeEach } from 'vitest';

const LAKE = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  datalakeTag: 'datalake:acme',
  fileTagPrefix: 'acme:',
  createdByUserId: 'creator-1',
};
const AT = new Date('2026-06-01T00:00:00.000Z');
const FILE = {
  id: 'f1',
  userId: 'creator-1',
  fileName: 'report.md',
  mimeType: 'text/markdown',
  tags: [{ name: LAKE.datalakeTag, strength: 1 }],
};
const RUN = {
  id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  dataLakeId: LAKE.id,
  status: 'completed',
  stopReason: 'cost_ceiling',
  spentMicroUsd: 4321,
  totals: { autoAdmitted: 2, proposed: 5, belowRelevance: 7, suppressedByTombstone: 1 },
  createdAt: new Date('2026-06-02T00:00:00.000Z'),
  completedAt: new Date('2026-06-02T00:10:00.000Z'),
};

const h = vi.hoisted(() => ({
  assertLakeAccessWithGrantsById: vi.fn(),
  toAccessContext: vi.fn(),
  baseApiOptions: [] as unknown[],
  featureFlags: [] as string[],
  flagOn: true,
  record: vi.fn(),
  adminBypassLakeIds: vi.fn(),
  memberAdds: [] as unknown[],
  runs: [] as unknown[],
  pending: 0,
}));

// Runs `use` middlewares in order, so the feature-flag gate is exercised rather than skipped.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    h.baseApiOptions.push(options);
    const middlewares: ((req: unknown, res: unknown, next: () => void) => unknown)[] = [];
    let route: ((req: unknown, res: unknown) => unknown) | undefined;
    const chain = Object.assign(
      async (req: unknown, res: unknown) => {
        for (const mw of middlewares) {
          let advanced = false;
          await mw(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
        return route?.(req, res);
      },
      {
        use: (mw: (typeof middlewares)[number]) => (middlewares.push(mw), chain),
        get: (fn: (req: unknown, res: unknown) => unknown) => ((route = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  requireFeatureEnabled: (flag: string) => {
    h.featureFlags.push(flag);
    return (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) =>
      h.flagOn ? next() : res.status(404).json({ error: 'Not found' });
  },
}));
vi.mock('@bike4mind/services', async () => ({
  dataLakeService: {
    recordLakeAccessEvent: (
      await import('../../../../../../../b4m-core/services/src/dataLakeService/recordLakeAccessEvent')
    ).recordLakeAccessEvent,
    listLakeFeed: (await import('../../../../../../../b4m-core/services/src/dataLakeService/listLakeFeed'))
      .listLakeFeed,
    assertLakeAccessWithGrantsById: h.assertLakeAccessWithGrantsById,
  },
}));
vi.mock('@bike4mind/server-utils/dataLakes/index', () => ({ adminBypassLakeIds: h.adminBypassLakeIds }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/database', () => ({
  lakeAccessEventRepository: { record: h.record },
  adminSettingsRepository: {
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  lakeMembershipChangeEventRepository: {
    listAddsBefore: async () => h.memberAdds,
    find: async () => h.memberAdds,
  },
  lakeConfigChangeEventRepository: { listAdmissionsBefore: async () => [], find: async () => [] },
  dataLakeResearchRunRepository: { listFinishedBefore: async () => h.runs },
  dataLakeProposalRepository: {
    find: async () => [
      {
        id: 'p1',
        dataLakeId: LAKE.id,
        sourceUrl: 'https://www.example.org/report',
        admittedFabFileId: 'f1',
        reviewedAt: AT,
        autoAdmission: { configId: 'c1', trustedDomain: 'example.org' },
        declineReason: 'never sent',
      },
    ],
    countPendingByLakes: async () => ({ [LAKE.id]: h.pending }),
  },
  fabFileRepository: { find: async () => [FILE] },
}));

import handler from '../feed';
import { describeLakeReadAudit } from '../../__tests__/lakeReadAuditCases';

const invoke = (req: unknown, res: unknown) =>
  (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);

const makeReq = (query: Record<string, string> = {}) => ({
  method: 'GET',
  query: { id: LAKE.id, ...query },
  user: { id: 'creator-1', organizationId: undefined },
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
});
const makeRes = () => {
  const json = vi.fn();
  const res = { json, status: vi.fn(() => ({ json })) };
  return res;
};

const memberAdd = {
  id: 'cccccccccccccccccccccccc',
  dataLakeId: LAKE.id,
  fabFileId: 'f1',
  action: 'added',
  createdAt: AT,
};

const asUser = (userId: string, grants: unknown[] = []) => {
  h.toAccessContext.mockResolvedValue({ userId, isAdmin: false, administeredOrgIds: [] });
  h.assertLakeAccessWithGrantsById.mockResolvedValue({ lake: LAKE, grants });
};

const fetchFeed = async (query: Record<string, string> = {}) => {
  const res = makeRes();
  await invoke(makeReq(query), res);
  return { res, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  h.flagOn = true;
  h.memberAdds = [memberAdd];
  h.runs = [RUN];
  h.pending = 3;
  h.record.mockReset().mockResolvedValue(undefined);
  h.adminBypassLakeIds.mockReset().mockResolvedValue([]);
  h.assertLakeAccessWithGrantsById.mockReset();
  asUser('creator-1');
});

describe('GET /api/data-lakes/[id]/feed', () => {
  it('is JWT-only, so an API-key caller never reaches it', () => {
    expect(h.baseApiOptions).toEqual([{ auth: 'jwtOnly' }]);
  });

  it('refuses with EnableDataLakes off and never reads the lake', async () => {
    h.flagOn = false;
    const { res } = await fetchFeed();
    expect(h.featureFlags).toEqual(['EnableDataLakes']);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(h.assertLakeAccessWithGrantsById).not.toHaveBeenCalled();
  });

  it('is a 404 for a caller who cannot read the lake, and gates by id only', async () => {
    const notFound = Object.assign(new Error('Data lake not found'), { statusCode: 404 });
    h.assertLakeAccessWithGrantsById.mockRejectedValue(notFound);
    await expect(fetchFeed()).rejects.toThrow('Data lake not found');
    expect(h.assertLakeAccessWithGrantsById).toHaveBeenCalledWith(LAKE.id, expect.anything(), expect.anything());
    expect(h.record).not.toHaveBeenCalled();
  });

  it('refuses a cursor it did not issue', async () => {
    await expect(fetchFeed({ before: 'yesterday' })).rejects.toThrow(/cursor/);
  });

  it('gives the manager spend, drop counts and the pending count', async () => {
    const { body } = await fetchFeed();
    expect(body.pinned).toEqual({ kind: 'decisions_waiting', count: 3 });
    expect(body.items[0]).toMatchObject({ kind: 'run_finished', addedCount: 2, run: { spentMicroUsd: 4321 } });
    expect(body.items[1]).toMatchObject({
      kind: 'file_added',
      fabFileId: 'f1',
      source: { host: 'example.org', foundByResearch: true, admission: 'auto' },
    });
  });

  it('never sends a reader spend, decline, drop or pending data', async () => {
    asUser('reader-1');
    const { body } = await fetchFeed();
    expect(body.pinned).toBeUndefined();
    expect(body.items).toEqual([
      { kind: 'run_finished', id: RUN.id, at: RUN.completedAt.toISOString(), addedCount: 2 },
      {
        kind: 'file_added',
        id: memberAdd.id,
        at: AT.toISOString(),
        fabFileId: 'f1',
        fileName: 'report.md',
        mimeType: 'text/markdown',
        source: { host: 'example.org', foundByResearch: true },
      },
    ]);
    const raw = JSON.stringify(body);
    for (const word of [
      'spent',
      'stopReason',
      'belowRelevance',
      'Tombstone',
      'decline',
      'pending',
      'decisions',
      'admission',
    ]) {
      expect(raw).not.toContain(word);
    }
  });

  it('gives a creator who transferred the lake away the reader projection', async () => {
    asUser('creator-1', [{ principalType: 'user', principalId: 'new-owner', role: 'owner' }]);
    const { body } = await fetchFeed();
    expect(body.pinned).toBeUndefined();
    expect(body.items[0]).not.toHaveProperty('run');
  });

  it('gives a curator by grant the manager projection', async () => {
    asUser('curator-1', [{ principalType: 'user', principalId: 'curator-1', role: 'curator' }]);
    const { body } = await fetchFeed();
    expect(body.pinned).toEqual({ kind: 'decisions_waiting', count: 3 });
    expect(body.items[0]).toHaveProperty('run.spentMicroUsd', 4321);
  });

  it('records the served file ids under the feed surface', async () => {
    await fetchFeed();
    expect(h.record.mock.calls[0][0]).toMatchObject({ surface: 'data-lake-feed', fileIds: ['f1'] });
  });

  it('records an admin-bypass read of a page holding only runs', async () => {
    h.memberAdds = [];
    h.adminBypassLakeIds.mockResolvedValue([LAKE.id]);
    const { body } = await fetchFeed();
    expect(body.items.map((i: { kind: string }) => i.kind)).toEqual(['run_finished']);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.record.mock.calls[0][0]).toMatchObject({ surface: 'data-lake-feed', adminBypassLakeIds: [LAKE.id] });
    expect(h.record.mock.calls[0][0]).not.toHaveProperty('fileIds');
  });
});

const runWith = async (content: boolean) => {
  h.memberAdds = content ? [memberAdd] : [];
  h.runs = content ? [RUN] : [];
  asUser('creator-1');
  const res = makeRes();
  await invoke(makeReq(), res);
  return res.json.mock.calls.length > 0;
};

describeLakeReadAudit({
  surface: 'data-lake-feed',
  lakeId: LAKE.id,
  record: h.record,
  bypass: h.adminBypassLakeIds,
  run: () => runWith(true),
  runEmpty: () => runWith(false),
});
