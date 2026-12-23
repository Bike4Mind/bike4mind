// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<void>;

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  listJobs: vi.fn(),
  findByJob: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
        put: (fn: RouteFn) => ((routes.PUT = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: { findById: h.findById, listJobs: h.listJobs },
  emailTemplateRepository: { findById: vi.fn() },
  emailSendAttemptRepository: { findByJob: h.findByJob },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));

import analyticsHandler from '../analytics';
import listHandler from '../../index';

const asKey = { apiKeyInfo: { scopes: ['email-campaigns:write'] } };

const job = {
  id: 'job-1',
  name: 'Launch',
  status: 'completed',
  recipientCount: 2,
  sentCount: 2,
  failedCount: 0,
  openedCount: 1,
  clickedCount: 0,
  testEmailAddresses: ['jane@outside.example'],
  recipientFilter: { specificEmails: ['bob@outside.example', 'ann@staff.example'] },
};
const attempts = [
  {
    id: 'a-1',
    recipientEmail: 'bob@outside.example',
    originalRecipient: 'bob@outside.example',
    trackingToken: 'secret-token',
    renderedHtml: '<p>Hi Bob</p>',
    status: 'sent',
  },
  { id: 'a-2', recipientEmail: 'ann@staff.example', trackingToken: 'secret-2', status: 'sent' },
];

const get = async (handler: unknown, query: Record<string, string>, extra: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method: 'GET', query });
  (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true };
  Object.assign(req, extra);
  await (handler as Handler)(req, res);
  return res._getJSONData();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS', 'staff.example');
  h.findById.mockResolvedValue(job);
  h.listJobs.mockResolvedValue({ data: [job], meta: { currentPage: 1, totalPages: 1, total: 1 } });
  h.findByJob.mockResolvedValue({ data: attempts, meta: { currentPage: 1, totalPages: 1, total: 2 } });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('GET /api/admin/email/jobs/:id/analytics', () => {
  it('masks external recipients and drops tracking tokens and bodies for a key', async () => {
    const body = await get(analyticsHandler, { id: 'job-1' }, asKey);

    expect(body.attempts.data).toEqual([
      { id: 'a-1', recipientEmail: 'b***@outside.example', originalRecipient: 'b***@outside.example', status: 'sent' },
      { id: 'a-2', recipientEmail: 'ann@staff.example', status: 'sent' },
    ]);
    expect(body.attempts.meta.total).toBe(2);
  });

  it('refuses a key searching by address', async () => {
    await expect(get(analyticsHandler, { id: 'job-1', search: 'bob@' }, asKey)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.findByJob).not.toHaveBeenCalled();
  });

  it('shows a person the attempts whole', async () => {
    const body = await get(analyticsHandler, { id: 'job-1', search: 'bob@' });

    expect(body.attempts.data).toEqual(attempts);
  });
});

describe('GET /api/admin/email/jobs', () => {
  it('masks external addresses on every campaign for a key', async () => {
    const body = await get(listHandler, {}, asKey);

    expect(body.data[0].testEmailAddresses).toEqual(['j***@outside.example']);
    expect(body.data[0].recipientFilter.specificEmails).toEqual(['b***@outside.example', 'ann@staff.example']);
    expect(body.meta.total).toBe(1);
  });

  it('shows a person every address', async () => {
    const body = await get(listHandler, {});

    expect(body.data[0]).toEqual(job);
  });
});
