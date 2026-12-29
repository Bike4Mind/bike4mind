import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type PutHandler = (req: unknown, res: unknown) => Promise<unknown>;
const mockRefs = vi.hoisted(() => ({ putHandler: null as null | PutHandler }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    use: () => chain,
    put: (fn: PutHandler) => {
      mockRefs.putHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const findById = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/infra', () => ({ organizationRepository: { findById, update } }));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async <T>(fn: () => Promise<T>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: vi.fn().mockResolvedValue(null),
}));

import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import '@pages/api/organizations/[id]/publishers';

const org = (overrides: Record<string, unknown> = {}) => ({
  id: 'org1',
  name: 'Acme',
  userId: 'owner1',
  users: [
    { userId: 'writer1', permissions: ['read'] },
    { userId: 'writer2', permissions: ['read'] },
    { userId: 'manager1', permissions: ['read'] },
  ],
  adminUserIds: ['manager1'],
  officialPublishing: { enabled: true, verifiedAt: new Date() },
  publisherUserIds: [],
  ...overrides,
});

const put = (publisherUserIds: string[], user = { id: 'owner1', isAdmin: false }) => {
  const { req, res } = createMocks({ method: 'PUT', query: { id: 'org1' }, body: { publisherUserIds } });
  Object.assign(req, { user });
  return { req, res, run: () => mockRefs.putHandler!(req, res) };
};

describe('PUT /api/organizations/[id]/publishers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findById.mockResolvedValue(org());
    update.mockResolvedValue({});
  });

  it('lets the owner set the list, as a full replace, and audits it', async () => {
    const { res, run } = put(['writer1', 'writer2']);
    await run();

    expect(update).toHaveBeenCalledWith({ id: 'org1', publisherUserIds: ['writer1', 'writer2'] });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ publisherUserIds: ['writer1', 'writer2'] });
    expect(recordAdminActionFromRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'org.publishers.updated',
        actorScope: 'organization',
        changes: [{ field: 'publisherUserIds', before: [], after: ['writer1', 'writer2'] }],
      })
    );
  });

  it('lets a platform admin set the list', async () => {
    const { run } = put(['writer1'], { id: 'admin1', isAdmin: true });
    await run();
    expect(update).toHaveBeenCalled();
  });

  it('lets a co-owner set the list, including themselves', async () => {
    findById.mockResolvedValue(org({ coOwnerUserIds: ['writer1'] }));
    await put(['writer1'], { id: 'writer1', isAdmin: false }).run();
    expect(update).toHaveBeenCalledWith({ id: 'org1', publisherUserIds: ['writer1'] });
  });

  it('refuses a manager, and does not write', async () => {
    const { run } = put(['writer1'], { id: 'manager1', isAdmin: false });
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a plain member, and does not write', async () => {
    const { run } = put(['writer1'], { id: 'writer1', isAdmin: false });
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a non-member (a stale list naming someone who has left), and does not write', async () => {
    const { run } = put(['writer1', 'gone']);
    await expect(run()).rejects.toMatchObject({ statusCode: 400 });
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a sitting publisher who is no longer on the roster', async () => {
    findById.mockResolvedValue(org({ publisherUserIds: ['gone'] }));
    const { run } = put(['gone']);
    await expect(run()).rejects.toMatchObject({ statusCode: 400 });
    expect(update).not.toHaveBeenCalled();
  });

  it('grandfathers a sitting publisher whose roster row carries no permissions', async () => {
    findById.mockResolvedValue(
      org({
        users: [{ userId: 'writer1' }, { userId: 'writer2', permissions: ['read'] }],
        publisherUserIds: ['writer1'],
      })
    );
    const { run } = put(['writer1', 'writer2']);
    await run();
    expect(update).toHaveBeenCalledWith({ id: 'org1', publisherUserIds: ['writer1', 'writer2'] });
  });

  it('drops the owner id from the list', async () => {
    const { res, run } = put(['owner1', 'writer1']);
    await run();
    expect(update).toHaveBeenCalledWith({ id: 'org1', publisherUserIds: ['writer1'] });
    expect(res._getJSONData()).toEqual({ publisherUserIds: ['writer1'] });
  });

  it('collapses duplicates', async () => {
    const { run } = put(['writer1', 'writer1']);
    await run();
    expect(update).toHaveBeenCalledWith({ id: 'org1', publisherUserIds: ['writer1'] });
  });

  it.each([
    ['disabled', { officialPublishing: { enabled: false, verifiedAt: null } }],
    ['never enabled', { officialPublishing: undefined }],
  ])('answers 400 when official publishing is %s', async (_label, overrides) => {
    findById.mockResolvedValue(org(overrides));
    const { run } = put(['writer1']);
    await expect(run()).rejects.toMatchObject({
      statusCode: 400,
      message: 'Official publishing is off for this team.',
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown org', async () => {
    findById.mockResolvedValue(null);
    const { run } = put(['writer1']);
    await expect(run()).rejects.toMatchObject({ statusCode: 404 });
  });
});
