import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  isE2EEnabled: vi.fn(() => true),
  findPackage: vi.fn(),
  cascade: vi.fn(),
  findUser: vi.fn(),
  sstSecret: { value: 'right-secret' } as { value: string } | undefined,
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.DELETE = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ isE2EEnabled: h.isE2EEnabled }));
vi.mock('sst', () => ({
  Resource: {
    get E2E_CLEANUP_SECRET() {
      return h.sstSecret;
    },
  },
}));
vi.mock('@bike4mind/database', () => ({
  grantPackageRepository: { findById: h.findPackage, deletePackageCascade: h.cascade },
  User: { findById: () => ({ lean: h.findUser }) },
}));

import handler from '../grant-packages';

const ID_A = 'a'.repeat(24);
const ID_B = 'b'.repeat(24);
const CREATOR = 'c'.repeat(24);

const makeReq = (over: Record<string, unknown> = {}) => ({
  method: 'DELETE',
  query: {},
  body: { ids: [ID_A] },
  headers: { 'x-e2e-cleanup-secret': 'right-secret' },
  ...over,
});
const makeRes = () => {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
};
const run = async (req = makeReq()) => {
  const res = makeRes();
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
};

describe('DELETE /api/test/grant-packages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.isE2EEnabled.mockReturnValue(true);
    h.sstSecret = { value: 'right-secret' };
    h.findPackage.mockResolvedValue({ id: ID_A, name: 'E2E delete 1', createdBy: CREATOR });
    h.findUser.mockResolvedValue({ email: 'setup-admin-1-e2e@test.com' });
    h.cascade.mockResolvedValue(true);
  });

  it('refuses outside development and preview stages', async () => {
    h.isE2EEnabled.mockReturnValue(false);
    expect((await run()).statusCode).toBe(403);
    expect(h.cascade).not.toHaveBeenCalled();
  });

  it.each([[undefined], ['wrong-secret']])('refuses the secret %s', async secret => {
    const res = await run(makeReq({ headers: { 'x-e2e-cleanup-secret': secret } }));
    expect(res.statusCode).toBe(401);
    expect(h.cascade).not.toHaveBeenCalled();
  });

  it('refuses everything when the stage secret is unset', async () => {
    h.sstSecret = { value: 'not-configured' };
    expect((await run(makeReq({ headers: { 'x-e2e-cleanup-secret': 'not-configured' } }))).statusCode).toBe(401);
  });

  it.each([[{}], [{ ids: [] }], [{ ids: ['nope'] }], [{ ids: [ID_A, { $ne: 1 }] }]])(
    'rejects the body %j',
    async body => {
      expect((await run(makeReq({ body }))).statusCode).toBe(400);
      expect(h.cascade).not.toHaveBeenCalled();
    }
  );

  it('deletes an E2E package made by an e2e account', async () => {
    const res = await run();
    expect(res.body).toMatchObject({ success: true, deleted: 1, results: { [ID_A]: 'deleted' } });
    expect(h.cascade).toHaveBeenCalledWith(ID_A);
  });

  it('refuses a package whose name does not start with "E2E "', async () => {
    h.findPackage.mockResolvedValue({ id: ID_A, name: 'Partner prospect 1', createdBy: CREATOR });
    const res = await run();
    expect(res.body).toMatchObject({ deleted: 0, results: { [ID_A]: 'not_e2e_name' } });
    expect(h.cascade).not.toHaveBeenCalled();
  });

  it.each([
    ['a real account', { email: 'ops@example.com' }],
    ['a missing user', null],
  ])('refuses a package created by %s', async (_name, user) => {
    h.findUser.mockResolvedValue(user);
    const res = await run();
    expect(res.body).toMatchObject({ deleted: 0, results: { [ID_A]: 'not_e2e_creator' } });
    expect(h.cascade).not.toHaveBeenCalled();
  });

  it('reports each id on its own and skips only the ones that fail a check', async () => {
    h.findPackage.mockImplementation(async (id: string) =>
      id === ID_A ? { id, name: 'E2E ok', createdBy: CREATOR } : null
    );
    const res = await run(makeReq({ body: { ids: [ID_A, ID_B] } }));
    expect(res.body).toMatchObject({ deleted: 1, results: { [ID_A]: 'deleted', [ID_B]: 'not_found' } });
  });
});
