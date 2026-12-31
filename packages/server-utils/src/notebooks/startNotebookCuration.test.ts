import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ publish: vi.fn(), afford: vi.fn() }));
vi.mock('@bike4mind/database', () => ({
  sessionRepository: { findById: vi.fn(async (id: string) => ({ id, userId: 'u1' })) },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({
  organizationRepository: { findMembershipOrgIds: async () => ['a'.repeat(24)] },
}));
vi.mock('../utils/eventBus', () => ({ NotebookCurationEvents: { Start: { publish: h.publish } } }));
vi.mock('../billing/meterPlatformCompletion', () => ({ assertRequestCanAfford: h.afford }));
vi.mock('../utils/untrustedCompletionQuota', () => ({ admitRequestCompletion: vi.fn() }));

import { startNotebookCuration, type NotebookCurationRequest } from './startNotebookCuration';

const HOME = 'a'.repeat(24);
const start = (headers: Record<string, string>) =>
  startNotebookCuration(
    {
      user: { id: 'u1', organizationId: HOME },
      headers,
      logger: { info: vi.fn(), error: vi.fn() },
    } as unknown as NotebookCurationRequest,
    'u1',
    { sessionIds: ['s1'], curationType: 'executive_summary', exportFormat: 'markdown' }
  );

beforeEach(() => vi.clearAllMocks());

describe('executive summary payer', () => {
  it.each([
    ['personal credits when Personal is selected', { 'x-billing-account': 'personal' }, null],
    ['the home org when nothing is selected', {}, HOME],
  ])('queues %s', async (_label, headers, organizationId) => {
    await expect(start(headers as Record<string, string>)).resolves.toMatchObject({ status: 202 });
    expect(h.publish.mock.calls[0][0].billing).toMatchObject({ organizationId });
  });
});
