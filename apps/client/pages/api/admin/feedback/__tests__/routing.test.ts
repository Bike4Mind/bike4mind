import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createMocks } from 'node-mocks-http';

type Handler = (req: Request, res: Response) => Promise<unknown>;
const mocks = vi.hoisted(() => ({
  handlers: {} as Record<string, Handler>,
  guard: null as null | ((req: Request, res: Response, next: () => void) => void),
  staff: new Set<string>(),
  teamCreate: vi.fn(),
  teamUpdateMany: vi.fn(),
  teamFindById: vi.fn(),
  teamUpdateOne: vi.fn(),
  teamDelete: vi.fn(),
  ruleExists: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {
      use: (guard: typeof mocks.guard) => {
        mocks.guard = guard;
        return chain;
      },
    };
    for (const method of ['get', 'post', 'delete']) {
      chain[method] = (fn: Handler) => {
        mocks.handlers[method] = fn;
        return chain;
      };
    }
    return chain;
  },
}));
const query = (rows: unknown[]) => ({ sort: () => ({ lean: async () => rows }) });
vi.mock('@bike4mind/database', () => ({
  FeedbackRoutingTeamModel: {
    find: () => query([]),
    findById: () => ({ lean: mocks.teamFindById }),
    create: mocks.teamCreate,
    updateMany: mocks.teamUpdateMany,
    updateOne: mocks.teamUpdateOne,
    deleteOne: mocks.teamDelete,
  },
  FeedbackRoutingRuleModel: { find: () => query([]), exists: mocks.ruleExists },
  User: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
  staffUserIds: async (ids: string[]) => new Set(ids.filter(id => mocks.staff.has(id))),
  withTransaction: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: mocks.audit }));

await import('../routing');

const STAFF = '507f1f77bcf86cd799439011';
const OTHER = '507f1f77bcf86cd799439012';
const TEAM = '507f1f77bcf86cd799439013';

const call = async (
  method: 'GET' | 'POST' | 'DELETE',
  { body, query: q }: { body?: unknown; query?: Record<string, string> } = {},
  user: Record<string, unknown> = { id: 'admin1', isAdmin: true }
) => {
  const { req, res } = createMocks({ method, body, query: q });
  const request = Object.assign(req, { user }) as unknown as Request;
  mocks.guard!(request, res as unknown as Response, () => {});
  await mocks.handlers[method.toLowerCase()](request, res as unknown as Response);
  return res;
};

const team = (fields: Record<string, unknown> = {}) => ({
  kind: 'team',
  data: { name: 'Bugs', members: [{ userId: STAFF }], ...fields },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.staff = new Set([STAFF]);
  mocks.audit.mockResolvedValue({ id: 'a1' });
  mocks.teamCreate.mockResolvedValue({ _id: TEAM });
});

describe('/api/admin/feedback/routing', () => {
  it('is 403 on every method for an admin without users:moderate', async () => {
    const user = { id: 'u1', isAdmin: false, adminPermissions: ['support:read'] };
    for (const method of ['GET', 'POST', 'DELETE'] as const) {
      await expect(call(method, {}, user)).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  it('creates a team, audits it without the webhook URL, and moves the triage flag', async () => {
    await call('POST', {
      body: team({ isTriage: true, slackWebhookUrl: 'https://hooks.slack.com/services/secret' }),
    });
    expect(mocks.teamCreate.mock.calls[0][0]).toMatchObject({
      name: 'Bugs',
      isTriage: true,
      members: [{ userId: STAFF, away: false }],
    });
    expect(mocks.teamUpdateMany).toHaveBeenCalledWith(
      { isTriage: true },
      { $set: { isTriage: false } },
      { runValidators: true }
    );
    // Cleared before the save, so the partial unique index never sees two triage teams.
    expect(mocks.teamUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.teamCreate.mock.invocationCallOrder[0]);
    const entry = mocks.audit.mock.calls[0][1];
    expect(entry.action).toBe('feedback.routing_changed');
    expect(JSON.stringify(entry)).not.toContain('secret');
  });

  it('will not take the triage flag off the triage team', async () => {
    mocks.teamFindById.mockResolvedValue({ name: 'Triage', isTriage: true, members: [] });
    await expect(call('POST', { body: { ...team({ isTriage: false }), id: TEAM } })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(mocks.teamUpdateOne).not.toHaveBeenCalled();
  });

  it('refuses non-staff members and non-Slack webhooks', async () => {
    await expect(call('POST', { body: team({ members: [{ userId: OTHER }] }) })).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(call('POST', { body: team({ slackWebhookUrl: 'https://evil.example.com/x' }) })).rejects.toMatchObject(
      { statusCode: 400 }
    );
    expect(mocks.teamCreate).not.toHaveBeenCalled();
  });

  it('will not delete the triage team or a team still used by a rule', async () => {
    mocks.teamFindById.mockResolvedValue({ name: 'Triage', isTriage: true });
    await expect(call('DELETE', { query: { kind: 'team', id: TEAM } })).rejects.toMatchObject({ statusCode: 400 });
    mocks.teamFindById.mockResolvedValue({ name: 'Bugs', isTriage: false });
    mocks.ruleExists.mockResolvedValue({ _id: 'r' });
    await expect(call('DELETE', { query: { kind: 'team', id: TEAM } })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.teamDelete).not.toHaveBeenCalled();
  });
});
