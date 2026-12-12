import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { createMocks } from 'node-mocks-http';

const mocks = vi.hoisted(() => ({
  handler: null as null | ((req: Request, res: Response) => Promise<unknown>),
  guard: null as null | ((req: Request, res: Response, next: () => void) => void),
  findById: vi.fn(),
  updateOne: vi.fn(),
  teamFindOne: vi.fn(),
  teamSort: vi.fn(),
  staff: new Set<string>(),
  audit: vi.fn(),
  notify: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain = {
      use: (guard: (req: Request, res: Response, next: () => void) => void) => {
        mocks.guard = guard;
        return chain;
      },
      patch: (fn: (req: Request, res: Response) => Promise<unknown>) => {
        mocks.handler = fn;
        return chain;
      },
    };
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  FeedbackModel: { findById: mocks.findById, updateOne: mocks.updateOne },
  FeedbackRoutingTeamModel: {
    findOne: () => ({
      sort: (order: unknown) => {
        mocks.teamSort(order);
        return { lean: mocks.teamFindOne };
      },
    }),
  },
  staffUserIds: async (ids: string[]) => new Set(ids.filter(id => mocks.staff.has(id))),
  withTransaction: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  recordAdminActionFromRequest: mocks.audit,
  userAuditTarget: async (id: string) => ({ kind: 'user', id, displayName: id }),
}));
vi.mock('@bike4mind/server-utils/utils/feedbackOwnerRouting', () => ({ sendOwnerNotice: mocks.notify }));

await import('../assignee');

const FEEDBACK_ID = '507f1f77bcf86cd7994390fb';
const STAFF = '507f1f77bcf86cd799439011';
const NOT_STAFF = '507f1f77bcf86cd799439012';

const call = async (body: unknown, user: Record<string, unknown> = { id: 'admin1', isAdmin: true }) => {
  const { req, res } = createMocks({ method: 'PATCH', body, query: { id: FEEDBACK_ID } });
  const request = Object.assign(req, { user }) as unknown as Request;
  mocks.guard!(request, res as unknown as Response, () => {});
  await mocks.handler!(request, res as unknown as Response);
  return res;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.staff = new Set([STAFF]);
  mocks.findById.mockReturnValue({
    select: () => ({ lean: async () => ({ userId: 'reporter1', assigneeId: 'old' }) }),
  });
  mocks.updateOne.mockResolvedValue({ matchedCount: 1 });
  mocks.audit.mockResolvedValue({ id: 'audit1' });
  mocks.teamFindOne.mockResolvedValue({
    _id: 'team1',
    slackWebhookUrl: 'https://hooks.slack.com/services/x',
    members: [{ userId: STAFF, slackMemberId: 'U1', away: false }],
  });
});

describe('PATCH /api/admin/feedback/[id]/assignee', () => {
  it('reassigns, restarts the clock, audits and tells the new owner', async () => {
    const res = await call({ assigneeId: STAFF });
    expect(res._getStatusCode()).toBe(200);
    const [filter, update] = mocks.updateOne.mock.calls[0];
    expect(filter).toEqual({ _id: FEEDBACK_ID });
    expect(update.$set).toMatchObject({ assigneeId: STAFF, escalationLevel: 0, routingTeamId: 'team1' });
    expect(update.$set.assignedAt).toBeInstanceOf(Date);
    expect(update.$unset).toEqual({ lastEscalatedAt: '', routingRuleId: '' });
    // A member of several teams gets a non-triage team, picked the same way every time.
    expect(mocks.teamSort).toHaveBeenCalledWith({ isTriage: 1, name: 1 });
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({
      action: 'feedback.reassigned',
      changes: [{ field: 'assigneeId', before: 'old', after: STAFF }],
      details: { feedbackId: FEEDBACK_ID },
    });
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ recipients: [{ userId: STAFF, slackMemberId: 'U1' }] })
    );
  });

  it('hands the escalation ladder to triage when the new owner is on no team', async () => {
    mocks.teamFindOne.mockResolvedValue(null);
    await call({ assigneeId: STAFF });
    const [, update] = mocks.updateOne.mock.calls[0];
    expect(update.$set.routingTeamId).toBeUndefined();
    expect(update.$unset).toEqual({ lastEscalatedAt: '', routingRuleId: '', routingTeamId: '' });
  });

  it('refuses a non-staff assignee', async () => {
    await expect(call({ assigneeId: NOT_STAFF })).rejects.toMatchObject({ statusCode: 400 });
    expect(mocks.updateOne).not.toHaveBeenCalled();
  });

  it('does nothing when the owner is unchanged', async () => {
    mocks.findById.mockReturnValue({ select: () => ({ lean: async () => ({ userId: 'r', assigneeId: STAFF }) }) });
    await call({ assigneeId: STAFF });
    expect(mocks.updateOne).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });

  it('is 403 for an admin without users:moderate', async () => {
    await expect(
      call({ assigneeId: STAFF }, { id: 'u1', isAdmin: false, adminPermissions: ['support:read'] })
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
