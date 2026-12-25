// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<void>;

const h = vi.hoisted(() => ({
  findById: vi.fn(),
  listJobs: vi.fn(),
  findByJob: vi.fn(),
  findAttempt: vi.fn(),
  resolveRecipients: vi.fn(),
  sendStatus: vi.fn(),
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
  emailSendAttemptRepository: {
    findByJob: h.findByJob,
    findById: h.findAttempt,
    getRecipientSendStatus: h.sendStatus,
  },
}));
vi.mock('@bike4mind/server-utils/email/emailRecipients', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/email/emailRecipients')>()),
  resolveRecipientsFromFilter: h.resolveRecipients,
  filterUnsubscribed: async (recipients: unknown[]) => recipients,
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));

import analyticsHandler from '../analytics';
import recipientsHandler from '../recipients';
import attemptHandler from '../../../attempts/[id]';
import listHandler from '../../index';

const asKey = { apiKeyInfo: { scopes: ['email-campaigns:write'] } };
const asDesktop = { headers: { 'user-agent': 'b4m-desktop/1.0.0' } };

const agents = [
  ['key', asKey],
  ['Desktop', asDesktop],
] as const;
const maskedAttempt = {
  id: 'a-1',
  recipientEmail: 'b***@outside.example',
  originalRecipient: 'b***@outside.example',
  errorMessage: '550 <b***@outside.example>: user unknown',
  status: 'sent',
};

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
    renderedSubject: 'This week, bob',
    clickedLinks: ['https://example.com/?e=bob@outside.example'],
    errorMessage: '550 <bob@outside.example>: user unknown',
    status: 'sent',
  },
  {
    id: 'a-2',
    recipientEmail: 'ann@staff.example',
    trackingToken: 'secret-2',
    renderedSubject: 'This week, ann',
    status: 'sent',
  },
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
  it.each(agents)('masks external recipients and drops what identifies them for a %s', async (_caller, extra) => {
    const body = await get(analyticsHandler, { id: 'job-1' }, extra);

    expect(body.attempts.data).toEqual([
      maskedAttempt,
      { id: 'a-2', recipientEmail: 'ann@staff.example', renderedSubject: 'This week, ann', status: 'sent' },
    ]);
    expect(body.attempts.meta.total).toBe(2);
  });

  it.each(agents)('refuses a %s searching by address', async (_caller, extra) => {
    await expect(get(analyticsHandler, { id: 'job-1', search: 'bob@' }, extra)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.findByJob).not.toHaveBeenCalled();
  });

  it('shows a person the attempts whole', async () => {
    const body = await get(analyticsHandler, { id: 'job-1', search: 'bob@' });

    expect(body.attempts.data).toEqual(attempts);
  });
});

describe('GET /api/admin/email/jobs/:id/recipients', () => {
  beforeEach(() => {
    h.resolveRecipients.mockResolvedValue([
      { id: 'u-1', type: 'user', email: 'bob@outside.example', name: 'Bob' },
      { id: 'uuid', type: 'direct', email: 'jane@outside.example', name: 'jane' },
      { id: 'u-2', type: 'user', email: 'ann@staff.example', name: 'Ann' },
    ]);
    h.sendStatus.mockResolvedValue(new Map([['jane@outside.example', { sendCount: 2 }]]));
  });

  it.each(agents)('masks external recipients for a %s, after the send status is looked up', async (_caller, extra) => {
    const body = await get(recipientsHandler, { id: 'job-1' }, extra);

    expect(body.recipients).toEqual([
      { id: 'u-1', type: 'user', email: 'b***@outside.example', sendCount: 0 },
      { id: 'j***@outside.example', type: 'direct', email: 'j***@outside.example', sendCount: 2 },
      { id: 'u-2', type: 'user', email: 'ann@staff.example', name: 'Ann', sendCount: 0 },
    ]);
    expect(body.meta.total).toBe(3);
  });

  it('refuses an agent searching by address', async () => {
    await expect(get(recipientsHandler, { id: 'job-1', search: 'bob@' }, asDesktop)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(h.resolveRecipients).not.toHaveBeenCalled();
  });

  it('shows a person every recipient, searchable', async () => {
    const body = await get(recipientsHandler, { id: 'job-1', search: 'jane@' });

    expect(body.recipients).toEqual([
      { id: 'jane@outside.example', type: 'direct', email: 'jane@outside.example', name: 'jane', sendCount: 2 },
    ]);
  });
});

describe('GET /api/admin/email/attempts/:id', () => {
  beforeEach(() => {
    h.findAttempt.mockResolvedValue(attempts[0]);
  });

  it.each(agents)('masks the recipient and drops what identifies them for a %s', async (_caller, extra) => {
    expect(await get(attemptHandler, { id: 'a-1' }, extra)).toEqual(maskedAttempt);
  });

  it('shows a person the attempt whole', async () => {
    expect(await get(attemptHandler, { id: 'a-1' })).toEqual(attempts[0]);
  });
});

describe('GET /api/admin/email/jobs', () => {
  it.each(agents)('masks external addresses on every campaign for a %s', async (_caller, extra) => {
    const body = await get(listHandler, {}, extra);

    expect(body.data[0].testEmailAddresses).toEqual(['j***@outside.example']);
    expect(body.data[0].recipientFilter.specificEmails).toEqual(['b***@outside.example', 'ann@staff.example']);
    expect(body.meta.total).toBe(1);
  });

  it('shows a person every address', async () => {
    const body = await get(listHandler, {});

    expect(body.data[0]).toEqual(job);
  });
});
