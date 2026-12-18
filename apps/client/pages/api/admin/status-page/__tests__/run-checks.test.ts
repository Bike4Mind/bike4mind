// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

const h = vi.hoisted(() => ({
  uses: [] as Array<(req: unknown, res: unknown, next: () => void) => unknown>,
  handlers: {} as Record<string, (req: unknown, res: unknown) => Promise<unknown>>,
  rateLimits: [] as unknown[],
  tickMode: 'manual' as 'manual' | 'scheduled',
  runStatusTick: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: (fn: (typeof h.uses)[number]) => (h.uses.push(fn), chain),
      post: (fn: (typeof h.handlers)[string]) => ((h.handlers.POST = fn), chain),
    };
    return chain;
  },
}));
vi.mock('@server/middlewares/csrfProtection', () => ({
  csrfProtection: () => async (req: { headers: Record<string, string> }, _res: unknown, next: () => void) => {
    if (req.headers['x-csrf-token'] !== 'ok') {
      const { ForbiddenError } = await import('@bike4mind/common');
      throw new ForbiddenError('Invalid CSRF token');
    }
    next();
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: (options: unknown) => (
    h.rateLimits.push(options),
    (_req: unknown, _res: unknown, next: () => void) => next()
  ),
}));
vi.mock('@bike4mind/server-utils/status/config', () => ({ statusTickMode: () => h.tickMode }));
vi.mock('@bike4mind/server-utils/status/tick', () => ({ runStatusTick: h.runStatusTick }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));

import '../run-checks';

const DELEGATE = { id: 'b'.repeat(24), isAdmin: false, adminPermissions: ['status:manage'] };
const SUPPORT = { id: 'c'.repeat(24), isAdmin: false, adminPermissions: ['support:read'] };

let logger = { error: vi.fn() };

async function post(user: object, csrf = 'ok') {
  const { req, res } = createMocks({ method: 'POST', headers: { 'x-csrf-token': csrf } });
  logger = { error: vi.fn() };
  Object.assign(req, { user, logger });
  try {
    for (const middleware of h.uses) await middleware(req, res, () => undefined);
    await h.handlers.POST(req, res);
    return { status: res.statusCode, body: res._getJSONData(), retryAfter: res.getHeader('Retry-After') };
  } catch (error) {
    const failure = error as { statusCode?: number; additionalInfo?: Record<string, unknown> };
    return {
      status: failure.statusCode ?? 500,
      body: failure.additionalInfo,
      retryAfter: res.getHeader('Retry-After'),
    };
  }
}

const RAN = {
  ran: true,
  probesRun: 4,
  impairmentCount: 1,
  productProbesRun: 0,
  autoDraftIncidentId: null,
  productDraftIncidentIds: [],
  published: true,
  seq: 7,
  rollupsRecomputed: 1,
  warnings: ['w'],
};

beforeEach(() => {
  h.tickMode = 'manual';
  h.runStatusTick.mockReset().mockResolvedValue(RAN);
  h.audit.mockReset().mockResolvedValue(null);
});

describe('POST /api/admin/status-page/run-checks', () => {
  it('declares a per-admin limit of three runs a minute', () => {
    expect(h.rateLimits).toContainEqual({ limit: 3, windowMs: 60_000, bucket: 'admin-status-run-checks' });
  });

  it('refuses an admin without status:manage and runs nothing', async () => {
    expect((await post(SUPPORT)).status).toBe(403);
    expect(h.runStatusTick).not.toHaveBeenCalled();
  });

  it('refuses a request with a bad CSRF token and runs nothing', async () => {
    expect((await post(DELEGATE, 'wrong')).status).toBe(403);
    expect(h.runStatusTick).not.toHaveBeenCalled();
  });

  it('answers 409 on a scheduled stage without starting a tick, and audits the refusal', async () => {
    h.tickMode = 'scheduled';
    const reply = await post(DELEGATE);
    expect(reply).toMatchObject({ status: 409, body: { reason: 'manual_unavailable' } });
    expect(h.runStatusTick).not.toHaveBeenCalled();
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'status.probes.manual_run',
        details: { ran: false, reason: 'manual_unavailable' },
      })
    );
  });

  it('runs a manual tick for the acting admin under the probe budget and returns its summary', async () => {
    const reply = await post(DELEGATE);
    expect(h.runStatusTick).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: 'manual', actorId: DELEGATE.id, probeBudgetMs: 20_000, maxRollupDays: 3 }),
      expect.objectContaining({ notify: null })
    );
    expect(reply).toEqual({
      status: 200,
      body: {
        ran: true,
        probesRun: 4,
        impairmentCount: 1,
        published: true,
        publishError: null,
        seq: 7,
        warningCount: 1,
      },
      retryAfter: undefined,
    });
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'status.probes.manual_run',
        details: { ran: true, probesRun: 4, published: true },
      })
    );
  });

  it('answers 429 with Retry-After while another run holds the probe lease', async () => {
    h.runStatusTick.mockResolvedValue({ ran: false, reason: 'busy' });
    const reply = await post(DELEGATE);
    expect(reply).toMatchObject({ status: 429, body: { reason: 'busy', retryAfterSeconds: 55 }, retryAfter: '55' });
  });

  it('answers 429 with the cooldown left right after a run', async () => {
    h.runStatusTick.mockResolvedValue({ ran: false, reason: 'cooldown', retryAfterSeconds: 12 });
    const reply = await post(DELEGATE);
    expect(reply).toMatchObject({ status: 429, body: { reason: 'cooldown', retryAfterSeconds: 12 }, retryAfter: '12' });
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: { ran: false, reason: 'cooldown' } })
    );
  });

  it('answers 409 when the status page is disabled', async () => {
    h.runStatusTick.mockResolvedValue({ ran: false, reason: 'disabled' });
    expect(await post(DELEGATE)).toMatchObject({ status: 409, body: { reason: 'disabled' } });
  });

  it('audits a run that throws after the probes ran and answers 500 run_failed with the cooldown to wait', async () => {
    class PublisherDown extends Error {
      name = 'PublisherDown';
    }
    const thrown = new PublisherDown('store unavailable');
    h.runStatusTick.mockRejectedValue(thrown);
    const reply = await post(DELEGATE);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), thrown);
    expect(reply).toMatchObject({ status: 500, body: { reason: 'run_failed', retryAfterSeconds: 60 } });
    expect(reply.retryAfter).toBeUndefined();
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'status.probes.manual_run',
        details: { ran: true, reason: 'run_failed', errorClass: 'PublisherDown' },
      })
    );
  });
});
