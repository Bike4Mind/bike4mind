import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import type { Request, Response } from 'express';
import { ApiKeyScope, EMAIL_CAMPAIGNS_READ } from '@bike4mind/common';
import type { adminApi } from '@server/middlewares/adminApi';

const mocks = vi.hoisted(() => ({
  adminApi: vi.fn(),
  find: vi.fn(),
  sort: vi.fn(),
  limit: vi.fn(),
  lean: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: Parameters<typeof adminApi>[0]) => {
    mocks.adminApi(options);
    return { get: (handler: (req: Request, res: Response) => Promise<unknown>) => handler };
  },
}));

vi.mock('@bike4mind/database', () => ({ ModalModel: { find: mocks.find } }));
vi.mock('@bike4mind/services', () => ({ MODAL_SAFE_DEFAULT_KEY: 'customer' }));

import handler from '@pages/api/admin/email/whats-new-content';

const now = new Date(2025, 0, 15, 12);
const sevenDaysAgo = new Date(2025, 0, 8, 12);

const invoke = async (query: Record<string, string | string[]>) => {
  const { req, res } = createMocks<Request, Response>({ method: 'GET', query });
  await handler(req, res);
  return res;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  mocks.find.mockReset().mockReturnValue({ sort: mocks.sort });
  mocks.sort.mockReset().mockReturnValue({ limit: mocks.limit, lean: mocks.lean });
  mocks.limit.mockReset().mockReturnValue({ lean: mocks.lean });
  mocks.lean.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/admin/email/whats-new-content', () => {
  it('keeps the admin permissions and key scopes', () => {
    expect(mocks.adminApi).toHaveBeenCalledWith({
      adminPermissions: { GET: EMAIL_CAMPAIGNS_READ },
      requiredScopes: [ApiKeyScope.ADMIN, ApiKeyScope.EMAIL_CAMPAIGNS_WRITE],
    });
  });

  it.each(['abc', '-99999999999', '99999999999'])('rejects invalid days %s before querying', async days => {
    await expect(invoke({ days })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it.each([
    ['absent', {}],
    ['explicit', { days: '7' }],
  ] as const)('keeps the inclusive days window with %s days and no since', async (_label, query) => {
    await invoke(query);
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ createdAt: { $gte: sevenDaysAgo } }));
    expect(mocks.limit).toHaveBeenCalledWith(1);
  });

  it('accepts an ISO calendar date at UTC midnight and replaces the default window', async () => {
    await invoke({ since: '2020-01-01', limit: '2' });
    expect(mocks.find).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, createdAt: { $gt: new Date('2020-01-01T00:00:00Z') } })
    );
    expect(mocks.sort).toHaveBeenCalledWith({ priority: -1, createdAt: -1 });
    expect(mocks.limit).toHaveBeenCalledWith(2);
  });

  it('renders HTML and summaries from the same customer-visible query results', async () => {
    const createdAt = new Date('2025-01-10T00:00:00Z');
    const legacy = { id: 'legacy', title: 'First update', subtitle: 'First summary', createdAt };
    const customer = { id: 'customer', title: 'Second update', subtitle: 'Second summary', createdAt };
    mocks.lean.mockResolvedValueOnce([
      legacy,
      { ...customer, variants: { customer: {} } },
      { id: 'internal', title: 'Third update', createdAt, variants: { internal: {} } },
    ]);

    const response = await invoke({ since: '2025-01-09T00:00:00Z', limit: '3' });
    expect(response._getJSONData()).toMatchObject({
      count: 2,
      modals: [legacy, customer].map(modal => ({ ...modal, createdAt: createdAt.toISOString() })),
    });
    expect(response._getJSONData().html).toMatch(/First update.*Second update/s);
    expect(response._getJSONData().html).not.toContain('Third update');
  });

  it.each(
    [
      'not-a-date',
      '',
      '2025-02-30',
      '2025-01-08T12:00:00',
      '+275761-01-01T00:00:00Z',
      ['2025-01-08', '2025-01-09'],
    ].map(since => ({ since }))
  )('rejects invalid since $since before querying', async ({ since }) => {
    await expect(invoke({ since })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it('uses the inclusive days cutoff when it is later than since', async () => {
    await invoke({ days: '7', since: '2020-01-01T00:00:00Z' });
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ createdAt: { $gte: sevenDaysAgo } }));
  });

  it.each([
    ['later', new Date(sevenDaysAgo.getTime() + 1)],
    ['equal', sevenDaysAgo],
  ] as const)('uses the exclusive since cutoff when it is %s', async (_label, sinceDate) => {
    const sinceWithOffset = new Date(sinceDate.getTime() + 330 * 60_000).toISOString().replace('Z', '+05:30');
    await invoke({ days: '7', since: sinceWithOffset });
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ createdAt: { $gt: sinceDate } }));
  });

  it('keeps ID lookup independent of days, since, and limit', async () => {
    const ids = '507f1f77bcf86cd799439011';
    await invoke({ ids, days: 'bad', since: 'bad', limit: '2' });
    expect(mocks.find).toHaveBeenCalledWith({
      _id: { $in: [ids] },
      tags: { $in: expect.arrayContaining(['whats-new']) },
      enabled: true,
    });
    expect(mocks.sort).toHaveBeenCalledWith({ priority: -1, createdAt: -1 });
    expect(mocks.limit).not.toHaveBeenCalled();
  });
});
