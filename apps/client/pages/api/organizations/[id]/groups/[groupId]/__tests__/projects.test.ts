import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;

const h = vi.hoisted(() => ({
  put: undefined as Handler | undefined,
  share: vi.fn(),
  recordUse: vi.fn(),
}));

vi.mock('@bike4mind/server-utils/analytics/featureUsed', () => ({ recordRequestFeatureUsed: h.recordUse }));
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = { put: (fn: Handler) => ((h.put = fn), chain) };
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@bike4mind/database', () => ({
  organizationRepository: {},
  projectRepository: {},
  withTransaction: (fn: () => unknown) => fn(),
}));
vi.mock('@bike4mind/database/social', () => ({ groupRepository: {} }));
vi.mock('@bike4mind/services', () => ({ organizationService: { shareGroupProject: h.share } }));
vi.mock('@bike4mind/server-utils/utils/organizationAudit', () => ({ recordOrganizationAuditEvent: vi.fn() }));

await import('../projects');

const put = async (enabled: boolean) => {
  const { req, res } = createMocks({
    method: 'PUT',
    query: { id: 'org1', groupId: 'g1' },
    body: { projectId: 'a'.repeat(24), enabled },
  });
  Object.assign(req, { user: { id: 'u1' } });
  await h.put!(req, res);
};

describe('PUT group project access - feature use', () => {
  beforeEach(() => vi.clearAllMocks());

  it('records project_shared when access is granted', async () => {
    await put(true);
    expect(h.recordUse).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'project_shared');
  });

  it('records nothing when access is removed', async () => {
    await put(false);
    expect(h.recordUse).not.toHaveBeenCalled();
  });

  it('records nothing when sharing fails', async () => {
    h.share.mockRejectedValue(new Error('boom'));
    await expect(put(true)).rejects.toThrow('boom');
    expect(h.recordUse).not.toHaveBeenCalled();
  });
});
