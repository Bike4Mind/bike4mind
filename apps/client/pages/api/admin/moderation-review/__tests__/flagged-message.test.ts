// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

const m = vi.hoisted(() => ({
  findUserById: vi.fn(),
  findQuestById: vi.fn(),
  findSessionById: vi.fn(),
  recordAudit: vi.fn(),
  baseApiOptions: vi.fn(),
}));

vi.mock('@bike4mind/database', () => ({
  userRepository: { findById: m.findUserById },
  questRepository: { findById: m.findQuestById },
  sessionRepository: { findById: m.findSessionById },
  adminSupportAccessAuditLogRepository: { record: m.recordAudit },
}));
// Runs the adminApi permission guard, then the handler, so the route's declared permission is tested too.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    m.baseApiOptions(options);
    return {
      use: (guard: (req: Request, res: Response, next: () => void) => void) => ({
        get: (h: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
          guard(req, res, () => {});
          return h(req, res);
        },
      }),
    };
  },
}));

import { AdminSupportAccessAction, ForbiddenError, NotFoundError } from '@bike4mind/common';
import { FLAGGED_MESSAGE_GONE } from '@client/shared/flaggedMessage';
import handler from '../[userId]/flagged-message';

const baseApiOptions = m.baseApiOptions.mock.calls[0]?.[0];
const runHandler = handler as unknown as (req: unknown, res: unknown) => Promise<void>;

const USER = '6650000000000000000000a1';
const OTHER_USER = '6650000000000000000000b2';
const QUEST = '6650000000000000000000c3';
const SESSION = '6650000000000000000000d4';
const SUPPORT_CASE = 'CASE-1042';

const flaggedUser = (questIds: string[] = [QUEST]) => ({
  id: USER,
  moderation: {
    status: 'throttled',
    hits: questIds.map(questId => ({ at: new Date(), categories: ['violence'], source: 'openai', questId })),
  },
});
const quest = {
  id: QUEST,
  sessionId: SESSION,
  timestamp: new Date('2026-12-01T00:00:00.000Z'),
  type: 'chat',
  status: 'done',
  prompt: 'the flagged prompt',
  reply: 'the reply',
  promptMeta: { model: { name: 'some-model' }, session: { userId: USER } },
  creditsUsed: 4,
};

const makeRes = () => {
  const res: Record<string, unknown> = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
};
const makeReq = (
  user: Record<string, unknown> = { isAdmin: false, adminPermissions: ['support:read'] },
  query: Record<string, unknown> = { userId: USER, questId: QUEST, supportCase: SUPPORT_CASE }
) => ({ method: 'GET', user: { id: 'admin-1', ...user }, query, headers: {} });

describe('GET /api/admin/moderation-review/[userId]/flagged-message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.findUserById.mockResolvedValue(flaggedUser());
    m.findQuestById.mockResolvedValue(quest);
    m.findSessionById.mockResolvedValue({ id: SESSION, userId: USER });
    m.recordAudit.mockResolvedValue({ id: 'audit-1' });
  });

  it('serves the flagged quest to a support:read delegate and audits the read first', async () => {
    const res = makeRes();
    m.recordAudit.mockImplementation(async () => {
      expect(res.json).not.toHaveBeenCalled();
      return { id: 'audit-1' };
    });

    await runHandler(makeReq(), res);

    expect(m.recordAudit).toHaveBeenCalledOnce();
    expect(m.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AdminSupportAccessAction.SessionQuestsRead,
        actorUserId: 'admin-1',
        targetUserId: USER,
        sessionId: SESSION,
        supportCase: SUPPORT_CASE,
        details: { source: 'moderation_review', questId: QUEST, returned: 1 },
      })
    );
    expect(m.findQuestById).toHaveBeenCalledWith(QUEST);
    expect(res.status).toHaveBeenCalledWith(200);
    const body = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(body).toMatchObject({
      sessionId: SESSION,
      message: { id: QUEST, prompt: 'the flagged prompt', reply: 'the reply', model: 'some-model' },
    });
    // Only the conversation fields leave the route, not the quest's promptMeta.
    expect(body.message).not.toHaveProperty('promptMeta');
  });

  it('is built for JWT sessions only', () => {
    expect(baseApiOptions).toMatchObject({ auth: 'jwtOnly', allowedMethods: ['GET'] });
  });

  it('refuses a delegate holding only users:moderate, which the review page itself admits', async () => {
    await expect(
      runHandler(makeReq({ isAdmin: false, adminPermissions: ['users:moderate'] }), makeRes())
    ).rejects.toThrow(ForbiddenError);
    expect(m.findUserById).not.toHaveBeenCalled();
    expect(m.findQuestById).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['too short', 'x'],
    ['blank', '   '],
  ])('refuses a %s support case before reading anything', async (_label, supportCase) => {
    await expect(
      runHandler(makeReq(undefined, { userId: USER, questId: QUEST, supportCase }), makeRes())
    ).rejects.toThrow();
    expect(m.findUserById).not.toHaveBeenCalled();
    expect(m.findQuestById).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it("refuses a quest that is not one of the user's moderation hits", async () => {
    m.findUserById.mockResolvedValue(flaggedUser(['6650000000000000000000ee']));

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(ForbiddenError);
    expect(m.findQuestById).not.toHaveBeenCalled();
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it('refuses a user with no moderation record', async () => {
    m.findUserById.mockResolvedValue({ id: USER });

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(ForbiddenError);
    expect(m.findQuestById).not.toHaveBeenCalled();
  });

  it("refuses a hit's quest that sits in another user's notebook", async () => {
    m.findSessionById.mockResolvedValue({ id: SESSION, userId: OTHER_USER });

    const res = makeRes();
    await expect(runHandler(makeReq(), res)).rejects.toThrow(ForbiddenError);
    expect(m.recordAudit).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown user', async () => {
    m.findUserById.mockResolvedValue(null);

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(NotFoundError);
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it('answers the gone message when the quest was deleted', async () => {
    m.findQuestById.mockResolvedValue(null);

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(FLAGGED_MESSAGE_GONE);
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it('answers the gone message when the notebook was deleted', async () => {
    m.findSessionById.mockResolvedValue(null);

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(NotFoundError);
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it('does not serve the message when the audit write fails', async () => {
    m.recordAudit.mockRejectedValue(new Error('audit down'));

    const res = makeRes();
    await expect(runHandler(makeReq(), res)).rejects.toThrow('audit down');
    expect(res.json).not.toHaveBeenCalled();
  });

  it('refuses a delegate reading a user who holds admin access', async () => {
    // The owner lookup in assertSupportReadableOwner resolves an admin account.
    m.findUserById.mockResolvedValue({ ...flaggedUser(), isAdmin: true });

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(ForbiddenError);
    expect(m.recordAudit).not.toHaveBeenCalled();
  });

  it('gives a delegate the same admin-target refusal whether or not the quest is a hit', async () => {
    m.findUserById.mockResolvedValue({ ...flaggedUser(['6650000000000000000000ee']), isAdmin: true });

    await expect(runHandler(makeReq(), makeRes())).rejects.toThrow(/read the content of/);
    expect(m.findQuestById).not.toHaveBeenCalled();
  });
});
