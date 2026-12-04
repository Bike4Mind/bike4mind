import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { CREDITS_ANALYTICS_READ } from '@bike4mind/common';

/**
 * GET /api/admin/organizations/picker: gated on the Credits tab's reads, and the response carries
 * only id + name of team organizations, whatever else the repository returns.
 */

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (config?: unknown) => {
    const h: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => h[(req as { method?: string }).method ?? 'GET']?.(req, res),
      { use: () => chain, get: (fn: (req: unknown, res: unknown) => unknown) => ((h.GET = fn), chain), _config: config }
    );
    return chain;
  },
}));

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: (req: unknown, res: unknown) => unknown) => fn,
}));

const mockSearch = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { search: mockSearch },
}));

import handler from '../picker';

async function call(query: Record<string, string> = {}) {
  const { req, res } = createMocks({ method: 'GET', query });
  await (handler as unknown as (rq: unknown, rs: unknown) => Promise<unknown>)(req, res);
  return res;
}

describe('GET /api/admin/organizations/picker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSearch.mockResolvedValue({
      data: [{ id: 'org-1', name: 'Acme', billingContact: { email: 'x@y.z' }, users: [{ id: 'u1' }] }],
      hasMore: false,
      total: 1,
    });
  });

  it('is gated on the Credits tab reads, which include analytics:read', () => {
    const config = (handler as unknown as { _config: { adminPermissions: { GET: readonly string[] } } })._config;
    expect(config.adminPermissions.GET).toBe(CREDITS_ANALYTICS_READ);
    expect(config.adminPermissions.GET).toContain('analytics:read');
  });

  it('returns id and name only, for team organizations', async () => {
    const res = await call({ query: 'ac', limit: '10' });
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({ data: [{ id: 'org-1', name: 'Acme' }], hasMore: false });
    expect(mockSearch).toHaveBeenCalledWith(
      'ac',
      { personal: false },
      { page: 1, limit: 10 },
      { field: 'name', direction: 'asc' }
    );
  });

  it('rejects a limit above the cap', async () => {
    const res = await call({ limit: '500' });
    expect(res._getStatusCode()).toBe(400);
    expect(mockSearch).not.toHaveBeenCalled();
  });
});
