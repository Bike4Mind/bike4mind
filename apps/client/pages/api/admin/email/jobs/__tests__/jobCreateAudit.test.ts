// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  audit: vi.fn(),
  findTemplate: vi.fn(),
  create: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: () => {
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        post: (fn: RouteFn) => ((routes.POST = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: { create: h.create, listJobs: vi.fn() },
  emailTemplateRepository: { findById: h.findTemplate },
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import handler from '../index';

beforeEach(() => {
  vi.clearAllMocks();
  h.audit.mockResolvedValue(null);
  h.findTemplate.mockResolvedValue({ id: 'tpl-1', category: 'marketing' });
  h.create.mockImplementation(async (input: Record<string, unknown>) => ({ id: 'job-9', ...input }));
});

describe('POST /api/admin/email/jobs', () => {
  it('records email.job.created after the job is created', async () => {
    const { req, res } = createMocks({ method: 'POST', body: { name: 'Launch', templateId: 'tpl-1', subject: 'Hi' } });
    (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true };

    await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);

    expect(res._getStatusCode()).toBe(201);
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit.mock.calls[0][1]).toMatchObject({
      action: 'email.job.created',
      target: { kind: 'settings', id: 'job-9', displayName: 'Launch' },
      details: { templateId: 'tpl-1' },
    });
    expect(h.audit.mock.calls[0][1].details).not.toHaveProperty('subject');
    expect(h.create.mock.invocationCallOrder[0]).toBeLessThan(h.audit.mock.invocationCallOrder[0]);
  });

  const post = async (body: Record<string, unknown>) => {
    const { req, res } = createMocks({ method: 'POST', body: { name: 'Launch', templateId: 'tpl-1', ...body } });
    (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true };
    await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
    return res;
  };

  it('saves variables and computed variables, defaulting both to empty', async () => {
    const computedVariables = [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 48 }];
    await post({ variables: { promoCode: 'SAVE10' }, computedVariables });
    await post({});

    expect(h.create.mock.calls[0][0]).toMatchObject({ variables: { promoCode: 'SAVE10' }, computedVariables });
    expect(h.create.mock.calls[1][0]).toMatchObject({ variables: {}, computedVariables: [] });
  });

  it.each([
    ['an empty key', { variables: { '': 'x' } }],
    ['a dotted key', { variables: { 'a.b': 'x' } }],
    ['a non-object', { variables: 'x' }],
    ['negative hours', { computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: -1 }] }],
    [
      'a key used twice',
      { variables: { ends: 'x' }, computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 1 }] },
    ],
  ])('rejects %s without creating', async (_label, body) => {
    await expect(post(body)).rejects.toThrow();
    expect(h.create).not.toHaveBeenCalled();
  });
});
