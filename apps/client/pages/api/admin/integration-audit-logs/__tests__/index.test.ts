import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ADMIN } from '@server/admin/bulkAbuse/__tests__/bulkAbuseRouteMocks';

vi.mock('@server/middlewares/adminApi', async () =>
  (await import('@server/admin/bulkAbuse/__tests__/bulkAbuseRouteMocks')).adminApiMock()
);

const mockFindByDateRange = vi.fn();
// The real model module supplies the name registry; only the repository read is stubbed.
vi.mock('@bike4mind/database', async () => ({
  ...(await import('@bike4mind/database/models/infra/integrations/IntegrationAuditLogModel')),
  integrationAuditLogRepository: { findByDateRange: (...a: unknown[]) => mockFindByDateRange(...a) },
}));

import {
  registerIntegrationAuditNames,
  resetContributedIntegrationAuditNames,
} from '@bike4mind/database/models/infra/integrations/IntegrationAuditLogModel';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';
import handler from '../index';

async function get(query: Record<string, string>) {
  const { req, res } = createMocks({ method: 'GET', query });
  Object.assign(req, { user: ADMIN });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, res);
  return res;
}

const filtersOfLastCall = () => mockFindByDateRange.mock.calls.at(-1)?.[2];

describe('GET /api/admin/integration-audit-logs', () => {
  beforeEach(() => {
    mockFindByDateRange.mockReset();
    mockFindByDateRange.mockResolvedValue([{ integrationName: 'retired_provider' }]);
  });

  afterEach(() => resetContributedIntegrationAuditNames());

  it('filters by a runtime-registered name', async () => {
    registerIntegrationAuditNames(['acme_webhook']);
    const res = await get({ integrationName: 'acme_webhook' });
    expect(res._getStatusCode()).toBe(200);
    expect(filtersOfLastCall()).toEqual({ integrationName: 'acme_webhook' });
  });

  it.each(['github', 'slack'])('filters by the core name %s', async name => {
    const res = await get({ integrationName: name });
    expect(res._getStatusCode()).toBe(200);
    expect(filtersOfLastCall()).toEqual({ integrationName: name });
  });

  it.each([
    ['an unregistered name', 'bogus'],
    ['an empty name', ''],
  ])('rejects %s with a 400', async (_, integrationName) => {
    await expect(get({ integrationName })).rejects.toBeInstanceOf(BadRequestError);
    expect(mockFindByDateRange).not.toHaveBeenCalled();
  });

  it('lists every row, legacy names included, when no name filter is given', async () => {
    const res = await get({});
    expect(res._getStatusCode()).toBe(200);
    expect(filtersOfLastCall()).toEqual({});
    expect(res._getJSONData().logs).toEqual([{ integrationName: 'retired_provider' }]);
  });
});
