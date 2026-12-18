import { describe, it, expect, vi, beforeEach } from 'vitest';

// Runs the REAL org gate (orgAccess + authorizeLakeConnectorAccess) against a mocked org repository, so an
// appointed org admin's read-vs-write standing is proven through the route rather than asserted on a
// mocked gate. drive-connection.test.ts covers the handler logic with the gate stubbed.
const ORG = '650000000000000000000abc';
const OWNER = '650000000000000000000111';
const MANAGER = '650000000000000000000222';
const APPOINTED_ADMIN = '650000000000000000000333';
const STRANGER = '650000000000000000000444';

const h = vi.hoisted(() => ({
  orgFindById: vi.fn(),
  dlFindById: vi.fn(),
  connFindByDataLakeIdAny: vi.fn(),
  connMarkDisconnecting: vi.fn(),
  fabFilesCount: vi.fn(async () => 0),
  sendToQueue: vi.fn(async () => 'msg-1'),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'GET']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
      delete: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.DELETE = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findById: h.orgFindById },
}));
vi.mock('@bike4mind/server-utils/utils/resolveActiveOrg', () => ({ resolveActiveOrg: vi.fn() }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/dlqRegistry', () => ({
  getSourceQueueUrl: () => 'https://sqs.example.com/purge',
}));
vi.mock('@bike4mind/server-utils/integrations/google/drive/drivePollSchedule', () => ({
  DRIVE_LAKE_POLL_INTERVAL_MS: 6 * 60 * 60 * 1000,
  isDriveLakePollScheduled: async () => false,
}));
vi.mock('@bike4mind/server-utils/integrations/google/drive/connectorOrphanFiles', () => ({
  listDeletableDriveOrphans: async () => [],
}));
vi.mock('@bike4mind/database', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/database')>();
  return {
    ...actual,
    dataLakeRepository: { ...actual.dataLakeRepository, findById: h.dlFindById },
    orgGoogleDriveConnectionRepository: {
      ...actual.orgGoogleDriveConnectionRepository,
      findByDataLakeIdAny: h.connFindByDataLakeIdAny,
      markDisconnecting: h.connMarkDisconnecting,
    },
    fabFileRepository: { ...actual.fabFileRepository, countByDriveConnectionIdInDataLake: h.fabFilesCount },
  };
});

import handler from '../drive-connection';

const makeRes = () => {
  const json = vi.fn();
  const send = vi.fn();
  const status = vi.fn(() => ({ json, send }));
  return { res: { json, send, status } as never, json, send, status };
};
const makeReq = (method: string, userId: string) =>
  ({
    method,
    query: { id: 'lake1' },
    user: { id: userId, isAdmin: false },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }) as never;
const run = (req: unknown, res: unknown) => (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);

const CONNECTION = { id: 'conn1', organizationId: ORG, driveFolderId: 'Folder123', status: 'connected', enabled: true };

describe('/api/data-lakes/[id]/drive-connection - appointed org admin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.orgFindById.mockResolvedValue({
      id: ORG,
      userId: OWNER,
      adminUserIds: [APPOINTED_ADMIN, MANAGER],
      users: [{ userId: MANAGER, permissions: ['read'] }],
    });
    h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: ORG, datalakeTag: 'datalake:lake1' });
    h.connFindByDataLakeIdAny.mockResolvedValue(CONNECTION);
  });

  it('GET 404s an appointed admin with no users[] row, without reading the connection', async () => {
    const { res } = makeRes();
    await expect(run(makeReq('GET', APPOINTED_ADMIN), res)).rejects.toThrow(/not found/i);
    expect(h.connFindByDataLakeIdAny).not.toHaveBeenCalled();
  });

  it('GET answers 200 with canManage true for an appointed admin who has a users[] row', async () => {
    h.orgFindById.mockResolvedValue({
      id: ORG,
      userId: OWNER,
      adminUserIds: [APPOINTED_ADMIN],
      users: [{ userId: APPOINTED_ADMIN }],
    });
    const { res, json } = makeRes();
    await run(makeReq('GET', APPOINTED_ADMIN), res);
    expect(json).toHaveBeenCalledWith({
      connection: expect.objectContaining({ id: 'conn1', status: 'connected' }),
      canManage: true,
    });
  });

  it('GET answers a null connection with canManage true for a rostered manager when the lake has none', async () => {
    h.orgFindById.mockResolvedValue({
      id: ORG,
      userId: OWNER,
      adminUserIds: [APPOINTED_ADMIN],
      users: [{ userId: APPOINTED_ADMIN }],
    });
    h.connFindByDataLakeIdAny.mockResolvedValue(null);
    const { res, json } = makeRes();
    await run(makeReq('GET', APPOINTED_ADMIN), res);
    expect(json).toHaveBeenCalledWith({ connection: null, canManage: true });
  });

  it.each([
    ['owner', OWNER],
    ['manager', MANAGER],
  ])('GET flags the org %s as able to manage', async (_role, userId) => {
    const { res, json } = makeRes();
    await run(makeReq('GET', userId), res);
    expect(json).toHaveBeenCalledWith({ connection: expect.objectContaining({ id: 'conn1' }), canManage: true });
  });

  it('GET still 404s a user with no standing on the org, without reading the connection', async () => {
    const { res } = makeRes();
    await expect(run(makeReq('GET', STRANGER), res)).rejects.toThrow(/not found/i);
    expect(h.connFindByDataLakeIdAny).not.toHaveBeenCalled();
  });

  it('DELETE still 404s an appointed admin and never marks or queues a purge', async () => {
    const { res } = makeRes();
    await expect(run(makeReq('DELETE', APPOINTED_ADMIN), res)).rejects.toThrow(/not found/i);
    expect(h.connMarkDisconnecting).not.toHaveBeenCalled();
    expect(h.sendToQueue).not.toHaveBeenCalled();
  });

  it('GET on a personal lake is still the creator only', async () => {
    h.dlFindById.mockResolvedValue({ id: 'lake1', organizationId: null, createdByUserId: OWNER });
    const { res } = makeRes();
    await expect(run(makeReq('GET', APPOINTED_ADMIN), res)).rejects.toThrow(/not found/i);
  });
});
