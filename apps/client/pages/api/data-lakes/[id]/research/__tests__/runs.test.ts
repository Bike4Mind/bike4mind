import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  // Order log: 'enter'/'exit' bracket the transaction, other entries are pushed by the stubs.
  tx: [] as string[],
  touchIfStable: vi.fn(),
  assertLakeResearchManage: vi.fn(),
  toAccessContext: vi.fn(async () => ({ userId: 'user-1', isAdmin: false })),
  startResearchRun: vi.fn(),
  listByLake: vi.fn(),
  queueResearchRun: vi.fn(),
  queueUrl: undefined as string | undefined,
  admit: vi.fn(),
}));

vi.mock('@server/dataLakes/research/assertJudgeModelAllowed', () => ({ assertJudgeModelAllowed: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: h.admit }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeResearchService: { startResearchRun: h.startResearchRun },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => {
    h.tx.push('enter');
    try {
      return await fn();
    } finally {
      h.tx.push('exit');
    }
  },
  dataLakeRepository: { touchIfStable: h.touchIfStable },
  dataLakeResearchConfigRepository: {},
  dataLakeResearchRunRepository: { listByLake: h.listByLake },
  // The balance pre-flight's holder reads (see StartResearchRunAdapters).
  userRepository: { name: 'users' },
  organizationRepository: { name: 'organizations' },
  spendFreezeRepository: { name: 'spendFreezes' },
  lakeConfigChangeEventRepository: {},
  adminSettingsRepository: {},
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository,
  };
});
vi.mock('@server/dataLakes/assertLakeResearchManage', () => ({
  assertLakeResearchManage: h.assertLakeResearchManage,
}));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));
vi.mock('@bike4mind/server-utils/dataLakes/queueResearchRun', () => ({ queueResearchRun: h.queueResearchRun }));
vi.mock('sst', () => ({
  Resource: {
    get dataLakeResearchQueue() {
      return h.queueUrl ? { url: h.queueUrl } : undefined;
    },
  },
}));

import handler from '../runs/index';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};

const req = (method: string, query: Record<string, string>, body?: unknown) =>
  ({ method, query, body, user: { id: 'user-1' }, logger: { warn: vi.fn(), error: vi.fn() } }) as never;

const call = (r: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

const queuedRun = { id: 'run-1', dataLakeId: 'lake-oid-1', status: 'queued', totals: { searchHits: 0 } };
const LAKE = { id: 'lake-oid-1', name: 'Ops Lake' };
const ACTOR = { userId: 'user-1', isAdmin: false, administeredOrgIds: [] };
const GRANTS: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  h.tx.length = 0;
  h.toAccessContext.mockImplementation(async () => ({ userId: 'user-1', isAdmin: false }));
  h.queueUrl = 'https://sqs.example/research';
  h.assertLakeResearchManage.mockImplementation(
    async () => (h.tx.push('gate'), { lake: LAKE, actor: ACTOR, grants: GRANTS })
  );
  h.touchIfStable.mockImplementation(async () => void h.tx.push('touch'));
  h.listByLake.mockResolvedValue([queuedRun]);
  h.startResearchRun.mockImplementation(async () => (h.tx.push('start'), queuedRun));
  h.queueResearchRun.mockImplementation(async () => void h.tx.push('queue'));
});

describe('GET /api/data-lakes/[id]/research/runs', () => {
  it('returns the run history for a manager, bounded by a default page size', async () => {
    const { res, json } = makeRes();

    await call(req('GET', { id: 'my-lake' }), res);

    expect(h.listByLake).toHaveBeenCalledWith('lake-oid-1', { limit: 20 });
    expect(json).toHaveBeenCalledWith({ data: [queuedRun] });
  });

  it('strips undeclared fields from each run in the history', async () => {
    h.listByLake.mockResolvedValue([{ ...queuedRun, _id: 'raw-object-id', __v: 7, notInSchema: 'secret' }]);
    const { res, json } = makeRes();

    await call(req('GET', { id: 'my-lake' }), res);

    expect(json).toHaveBeenCalledWith({ data: [queuedRun] });
  });

  it('returns a run whose totals carry every drop bucket unchanged', async () => {
    const totals = { searchHits: 12, filteredBySource: 3, unlistedDropped: 4, unresolvedRedirect: 5 };
    h.listByLake.mockResolvedValue([{ ...queuedRun, totals }]);
    const { res, json } = makeRes();

    await call(req('GET', { id: 'my-lake' }), res);

    expect(json).toHaveBeenCalledWith({ data: [{ ...queuedRun, totals }] });
  });

  it('honors an explicit limit', async () => {
    const { res } = makeRes();
    await call(req('GET', { id: 'l', limit: '5' }), res);
    expect(h.listByLake).toHaveBeenCalledWith('lake-oid-1', { limit: 5 });
  });

  it('refuses a limit outside the allowed page range', async () => {
    const { res } = makeRes();
    await expect(call(req('GET', { id: 'l', limit: '500' }), res)).rejects.toThrow();
  });
});

describe('POST /api/data-lakes/[id]/research/runs', () => {
  it('refuses an over-quota request before persisting or queueing a run', async () => {
    const error = new Error('token quota exceeded');
    h.admit.mockRejectedValueOnce(error);
    const request = req('POST', { id: 'my-lake' }, { configId: 'config-1' });

    await expect(call(request, makeRes().res)).rejects.toBe(error);
    expect(h.admit).toHaveBeenCalledWith(request, { holdSlot: false });
    expect(h.startResearchRun).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
    expect(h.queueResearchRun).not.toHaveBeenCalled();
  });
  it('queues a run and answers 202 with the queued row', async () => {
    const { res, json } = makeRes();

    await call(req('POST', { id: 'my-lake' }, { configId: 'config-1' }), res);

    expect(h.startResearchRun).toHaveBeenCalledWith(
      'config-1',
      LAKE,
      { trigger: 'on_demand', actor: ACTOR, grants: GRANTS, apiKeyId: null },
      expect.anything()
    );
    expect(h.queueResearchRun).toHaveBeenCalledWith(queuedRun, LAKE, 'https://sqs.example/research', expect.anything());
    expect(res.status).toHaveBeenCalledWith(202);
    expect(json).toHaveBeenCalledWith({ data: queuedRun });
  });

  it('strips undeclared fields from the queued run', async () => {
    h.startResearchRun.mockImplementation(async () => ({
      ...queuedRun,
      _id: 'raw-object-id',
      __v: 7,
      notInSchema: 'secret',
    }));
    const { res, json } = makeRes();

    await call(req('POST', { id: 'my-lake' }, { configId: 'config-1' }), res);

    expect(res.status).toHaveBeenCalledWith(202);
    expect(json).toHaveBeenCalledWith({ data: queuedRun });
  });

  // Without the queue there is no executor, and a permanently-queued run holds the one-at-a-time
  // guard closed against every later attempt - so the row must never be written at all.
  it('refuses before writing a row when the deployment has no research queue', async () => {
    h.queueUrl = undefined;
    const { res } = makeRes();

    await expect(call(req('POST', { id: 'l' }, { configId: 'config-1' }), res)).rejects.toThrow(/not available/i);
    expect(h.startResearchRun).not.toHaveBeenCalled();
    expect(h.touchIfStable).not.toHaveBeenCalled();
  });

  it('gates and parses the body before it reveals a missing queue', async () => {
    h.queueUrl = undefined;
    h.assertLakeResearchManage.mockRejectedValue(new Error('forbidden'));
    await expect(call(req('POST', { id: 'l' }, { configId: 'c' }), makeRes().res)).rejects.toThrow('forbidden');

    h.assertLakeResearchManage.mockImplementation(async () => ({ lake: LAKE, actor: ACTOR, grants: GRANTS }));
    await expect(call(req('POST', { id: 'l' }, {}), makeRes().res)).rejects.not.toThrow(/not available/i);
  });

  it('resolves the access context before the transaction and hands it to the gate', async () => {
    h.toAccessContext.mockImplementation(async () => (h.tx.push('ctx'), { userId: 'user-1', isAdmin: false }));

    await call(req('POST', { id: 'l' }, { configId: 'config-1' }), makeRes().res);

    expect(h.tx.slice(0, 2)).toEqual(['ctx', 'enter']);
    expect(h.assertLakeResearchManage).toHaveBeenCalledWith(expect.anything(), 'l', {
      userId: 'user-1',
      isAdmin: false,
    });
  });

  it('gates and starts the run inside the transaction, touches the lake last, and enqueues after commit', async () => {
    await call(req('POST', { id: 'l' }, { configId: 'config-1' }), makeRes().res);

    expect(h.tx).toEqual(['enter', 'gate', 'start', 'touch', 'exit', 'queue']);
    expect(h.touchIfStable).toHaveBeenCalledWith('lake-oid-1');
  });

  it('writes no run, touches nothing and enqueues nothing when the in-transaction gate refuses', async () => {
    h.assertLakeResearchManage.mockRejectedValue(new Error('forbidden'));

    await expect(call(req('POST', { id: 'l' }, { configId: 'c' }), makeRes().res)).rejects.toThrow('forbidden');

    expect(h.touchIfStable).not.toHaveBeenCalled();
    expect(h.queueResearchRun).not.toHaveBeenCalled();
  });

  it('propagates an enqueue failure rather than answering 202', async () => {
    h.queueResearchRun.mockRejectedValue(new Error('sqs is down'));
    const { res } = makeRes();

    await expect(call(req('POST', { id: 'l' }, { configId: 'config-1' }), res)).rejects.toThrow(/sqs is down/);
  });

  it('requires a configId', async () => {
    const { res } = makeRes();
    await expect(call(req('POST', { id: 'l' }, {}), res)).rejects.toThrow();
    expect(h.startResearchRun).not.toHaveBeenCalled();
  });

  it('propagates the manage refusal on both verbs, before any read or write', async () => {
    h.assertLakeResearchManage.mockRejectedValue(new Error('You do not have permission to manage research runs'));

    await expect(call(req('GET', { id: 'l' }), makeRes().res)).rejects.toThrow(/permission to manage/i);
    await expect(call(req('POST', { id: 'l' }, { configId: 'c' }), makeRes().res)).rejects.toThrow(
      /permission to manage/i
    );

    expect(h.listByLake).not.toHaveBeenCalled();
    expect(h.startResearchRun).not.toHaveBeenCalled();
    expect(h.queueResearchRun).not.toHaveBeenCalled();
  });
});
