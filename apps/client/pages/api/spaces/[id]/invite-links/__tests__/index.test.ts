import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const refs = vi.hoisted(() => ({ post: null as null | ((req: unknown, res: unknown) => unknown) }));
vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, unknown> = {
    use: () => chain,
    get: () => chain,
    post: (...fns: unknown[]) => {
      refs.post = fns[fns.length - 1] as (req: unknown, res: unknown) => unknown;
      return chain;
    },
  };
  return { baseApi: () => chain };
});
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@server/auth/assertOutboundActionAllowed', () => ({ outboundActionGate: () => ({}) }));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => ({}) }));

const mocks = vi.hoisted(() => ({ loadManagedSpace: vi.fn(), createDocumentInvite: vi.fn() }));
vi.mock('@bike4mind/database', () => ({ inviteRepository: {} }));
vi.mock('@server/spaces/spaceAccess', () => ({
  loadManagedSpace: mocks.loadManagedSpace,
  toSpaceInviteLinkView: vi.fn(),
}));
vi.mock('@server/managers/createDocumentInvite', () => ({ createDocumentInvite: mocks.createDocumentInvite }));

import '@pages/api/spaces/[id]/invite-links/index';

const SPACE_ID = '65a1f77bcf86cd7994390010';

const post = async (body: unknown) => {
  const { req, res } = createMocks({ method: 'POST', query: { id: SPACE_ID }, body });
  (req as unknown as { user: unknown }).user = { id: 'u-owner' };
  await refs.post!(req, res);
  return res;
};

describe('POST /api/spaces/[id]/invite-links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadManagedSpace.mockResolvedValue({ id: SPACE_ID });
    mocks.createDocumentInvite.mockResolvedValue({ id: 'l1' });
  });

  it('says an expiry is required when none is sent, not the schema dump', async () => {
    await expect(post({})).rejects.toThrow('expiresAt is required and must be a date within 90 days');
    expect(mocks.createDocumentInvite).not.toHaveBeenCalled();
  });

  it('refuses an expiry beyond 90 days', async () => {
    const far = new Date(Date.now() + 120 * 24 * 60 * 60 * 1000).toISOString();
    await expect(post({ expiresAt: far })).rejects.toThrow('expiresAt must be within 90 days');
  });

  it('mints a link for a valid expiry', async () => {
    const res = await post({ expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() });
    expect(res.statusCode).toBe(201);
    expect(mocks.createDocumentInvite).toHaveBeenCalledTimes(1);
  });
});
