// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: {} as Record<string, (req: unknown, res: unknown) => Promise<unknown>>,
  flags: { EnableDataLakes: true, EnableLakeDigest: true } as Record<string, boolean>,
  assertLakeAccessById: vi.fn(),
  listDataLakes: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  listByUser: vi.fn(),
  findLakes: vi.fn(),
}));

const MEMBER_CTX = { userId: 'user-a', isAdmin: false, entitlementKeys: ['ent-1'], organizationIds: ['org-1'] };
const ADMIN_CTX = { userId: 'user-a', isAdmin: true, entitlementKeys: [], organizationIds: [] };

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    for (const method of ['post', 'get', 'delete']) {
      chain[method] = (fn: (req: unknown, res: unknown) => Promise<unknown>) => ((h.handlers[method] = fn), chain);
    }
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({
  isFeatureEnabled: async (name: string) => !!h.flags[name],
}));
// Admin reach must never be used: only the member context is on offer here.
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({
  toMemberAccessContext: vi.fn(async () => MEMBER_CTX),
  toAccessContext: vi.fn(async () => ADMIN_CTX),
}));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { assertLakeAccessById: h.assertLakeAccessById, listDataLakes: h.listDataLakes },
}));
vi.mock('@bike4mind/database', () => ({
  adminSettingsRepository: {},
  dataLakeAccessGrantRepository: {},
  dataLakeRepository: { find: h.findLakes },
  lakeDigestSubscriptionRepository: { subscribe: h.subscribe, unsubscribe: h.unsubscribe, listByUser: h.listByUser },
}));

import '../index';
import '../[lakeId]';

const LAKE_ID = 'a'.repeat(24);
const OTHER_ID = 'b'.repeat(24);
const makeRes = () => ({ json: vi.fn() });
const req = (extra: Record<string, unknown> = {}) => ({ user: { id: 'user-a' }, body: {}, query: {}, ...extra });
const statusOf = (e: unknown) => (e as { statusCode: number }).statusCode;

// A stand-in for the real gate: an admin passes everywhere, a member only on a lake granted to them.
const gate = (lake: Record<string, unknown>) => async (_id: string, ctx: typeof MEMBER_CTX) => {
  if (
    ctx.isAdmin ||
    ctx.entitlementKeys.includes(lake.requiredEntitlement as string) ||
    ctx.organizationIds.includes(lake.organizationId as string)
  ) {
    return lake;
  }
  throw Object.assign(new Error('Data lake not found'), { statusCode: 404 });
};

beforeEach(() => {
  vi.clearAllMocks();
  h.flags = { EnableDataLakes: true, EnableLakeDigest: true };
  h.subscribe.mockImplementation(async (userId: string, dataLakeId: string, _now: Date, cadence?: string) => ({
    userId,
    dataLakeId,
    cadence: cadence ?? 'daily',
    createdAt: new Date('2026-12-01T00:00:00Z'),
  }));
});

describe('flag gate', () => {
  it.each([
    ['EnableLakeDigest', 'post'],
    ['EnableLakeDigest', 'get'],
    ['EnableLakeDigest', 'delete'],
    ['EnableDataLakes', 'post'],
  ])('answers 404 on %s off for %s', async (flag, method) => {
    h.flags[flag] = false;
    const err = await h.handlers[method](
      req({ body: { dataLakeId: LAKE_ID }, query: { lakeId: LAKE_ID } }),
      makeRes()
    ).catch((e: unknown) => e);
    expect(statusOf(err)).toBe(404);
    expect(h.subscribe).not.toHaveBeenCalled();
    expect(h.unsubscribe).not.toHaveBeenCalled();
    expect(h.listByUser).not.toHaveBeenCalled();
  });
});

describe('POST /api/lake-digest/subscriptions', () => {
  it('lets an entitlement-granted member reader subscribe', async () => {
    h.assertLakeAccessById.mockImplementation(gate({ id: LAKE_ID, status: 'active', requiredEntitlement: 'ent-1' }));
    const res = makeRes();
    await h.handlers.post(req({ body: { dataLakeId: LAKE_ID } }), res);
    expect(h.subscribe).toHaveBeenCalledWith('user-a', LAKE_ID, expect.any(Date), undefined);
    expect(res.json).toHaveBeenCalledWith({
      data: { dataLakeId: LAKE_ID, subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
    });
  });

  it('accepts weekly and passes it through', async () => {
    h.assertLakeAccessById.mockImplementation(gate({ id: LAKE_ID, status: 'active', requiredEntitlement: 'ent-1' }));
    const res = makeRes();
    await h.handlers.post(req({ body: { dataLakeId: LAKE_ID, cadence: 'weekly' } }), res);
    expect(h.subscribe).toHaveBeenCalledWith('user-a', LAKE_ID, expect.any(Date), 'weekly');
    expect(res.json).toHaveBeenCalledWith({
      data: expect.objectContaining({ cadence: 'weekly' }),
    });
  });

  it('rejects an unknown cadence before any access check or write', async () => {
    const err = await h.handlers
      .post(req({ body: { dataLakeId: LAKE_ID, cadence: 'hourly' } }), makeRes())
      .catch((e: unknown) => e);
    expect(err).toBeDefined();
    expect(h.assertLakeAccessById).not.toHaveBeenCalled();
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it('never defaults the cadence, so a repeat POST without one cannot turn weekly into daily', async () => {
    h.assertLakeAccessById.mockImplementation(gate({ id: LAKE_ID, status: 'active', requiredEntitlement: 'ent-1' }));
    h.subscribe.mockResolvedValue({
      userId: 'user-a',
      dataLakeId: LAKE_ID,
      cadence: 'weekly',
      createdAt: new Date('2026-12-01T00:00:00Z'),
    });
    const res = makeRes();
    await h.handlers.post(req({ body: { dataLakeId: LAKE_ID } }), res);
    expect(h.subscribe.mock.calls[0][3]).toBeUndefined();
    expect(res.json).toHaveBeenCalledWith({ data: expect.objectContaining({ cadence: 'weekly' }) });
  });

  it('lets an org-granted member reader subscribe', async () => {
    h.assertLakeAccessById.mockImplementation(gate({ id: LAKE_ID, status: 'active', organizationId: 'org-1' }));
    await h.handlers.post(req({ body: { dataLakeId: LAKE_ID } }), makeRes());
    expect(h.subscribe).toHaveBeenCalledOnce();
  });

  it('gives an admin who is not a member the same 404 as a stranger', async () => {
    h.assertLakeAccessById.mockImplementation(gate({ id: LAKE_ID, status: 'active', organizationId: 'org-other' }));
    const err = await h.handlers.post(req({ body: { dataLakeId: LAKE_ID } }), makeRes()).catch((e: unknown) => e);
    expect(statusOf(err)).toBe(404);
    expect(h.subscribe).not.toHaveBeenCalled();
    expect(h.assertLakeAccessById.mock.calls[0][1]).toBe(MEMBER_CTX);
  });

  it('answers a missing, non-active, unreadable and malformed lake with one identical 404', async () => {
    const outcomes: unknown[] = [];
    const attempt = async (setup: () => void, id = LAKE_ID) => {
      setup();
      outcomes.push(await h.handlers.post(req({ body: { dataLakeId: id } }), makeRes()).catch((e: unknown) => e));
    };
    await attempt(() =>
      h.assertLakeAccessById.mockRejectedValue(Object.assign(new Error('Data lake not found'), { statusCode: 404 }))
    );
    await attempt(() => h.assertLakeAccessById.mockResolvedValue({ id: LAKE_ID, status: 'draft' }));
    await attempt(() => h.assertLakeAccessById.mockResolvedValue({ id: LAKE_ID, status: 'archived' }));
    await attempt(() => undefined, 'not-an-object-id');
    expect(outcomes.map(statusOf)).toEqual([404, 404, 404, 404]);
    expect(new Set(outcomes.map(e => (e as Error).message)).size).toBe(1);
    expect(h.subscribe).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/lake-digest/subscriptions/[lakeId]', () => {
  it('removes the row for a user without access, with no access check', async () => {
    const res = makeRes();
    await h.handlers.delete(req({ query: { lakeId: LAKE_ID } }), res);
    expect(h.assertLakeAccessById).not.toHaveBeenCalled();
    expect(h.unsubscribe).toHaveBeenCalledWith('user-a', LAKE_ID);
    expect(res.json).toHaveBeenCalledWith({ data: { subscribed: false } });
  });

  it('removes by the lowercase id when the route id is uppercase hex', async () => {
    await h.handlers.delete(req({ query: { lakeId: 'ABCDEF'.repeat(4) } }), makeRes());
    expect(h.unsubscribe).toHaveBeenCalledWith('user-a', 'abcdef'.repeat(4));
  });

  it('answers a malformed id with 404 and skips the repository', async () => {
    const err = await h.handlers.delete(req({ query: { lakeId: 'nope' } }), makeRes()).catch((e: unknown) => e);
    expect(statusOf(err)).toBe(404);
    expect(h.unsubscribe).not.toHaveBeenCalled();
  });
});

describe('GET /api/lake-digest/subscriptions', () => {
  const row = (dataLakeId: string, cadence = 'daily') => ({
    dataLakeId,
    cadence,
    createdAt: new Date('2026-12-02T00:00:00Z'),
  });

  it('names a lake that is active and readable, and nulls the rest', async () => {
    h.listByUser.mockResolvedValue([row(LAKE_ID, 'weekly'), row(OTHER_ID), row('c'.repeat(24))]);
    h.findLakes.mockResolvedValue([
      { id: LAKE_ID, name: 'Harbour notes', status: 'active' },
      { id: OTHER_ID, name: 'Hidden lake', status: 'active' },
      { id: 'c'.repeat(24), name: 'Old lake', status: 'archived' },
    ]);
    h.listDataLakes.mockResolvedValue([{ id: LAKE_ID }, { id: 'c'.repeat(24) }]);
    const res = makeRes();
    await h.handlers.get(req(), res);
    expect(res.json).toHaveBeenCalledWith({
      data: [
        { dataLakeId: LAKE_ID, name: 'Harbour notes', subscribedAt: '2026-12-02T00:00:00.000Z', cadence: 'weekly' },
        { dataLakeId: OTHER_ID, name: null, subscribedAt: '2026-12-02T00:00:00.000Z', cadence: 'daily' },
        { dataLakeId: 'c'.repeat(24), name: null, subscribedAt: '2026-12-02T00:00:00.000Z', cadence: 'daily' },
      ],
    });
    expect(h.listDataLakes).toHaveBeenCalledOnce();
    expect(h.listDataLakes.mock.calls[0][0]).toBe(MEMBER_CTX);
    expect(h.findLakes).toHaveBeenCalledOnce();
  });

  it('answers an empty list without reading any lake', async () => {
    h.listByUser.mockResolvedValue([]);
    const res = makeRes();
    await h.handlers.get(req(), res);
    expect(res.json).toHaveBeenCalledWith({ data: [] });
    expect(h.listDataLakes).not.toHaveBeenCalled();
  });
});
