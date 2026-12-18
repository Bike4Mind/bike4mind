import { describe, it, expect, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * GET /api/feedback/[id]/read is a sibling of GET /api/feedback: both serve a reporter's full
 * promptMeta to any admin able to read the model, so both must redact functionCalls[].returnValue
 * the same way admin/model-logs.ts does.
 */

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | ((req: unknown, res: unknown) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain: any = {
    get: (fn: unknown) => {
      mockRefs.getHandler = fn as (req: unknown, res: unknown) => unknown;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

const { feedbackDoc } = vi.hoisted(() => ({
  feedbackDoc: {
    id: '507f1f77bcf86cd7994390fb',
    promptMeta: {
      functionCalls: [
        { name: 'web_search', parameters: {}, id: 'call_1', returnValue: 'PRIVATE TOOL OUTPUT', success: true },
      ],
    },
    toJSON: () => ({
      id: '507f1f77bcf86cd7994390fb',
      assigneeId: 'staff-owner',
      routingTeamId: 'team-1',
      escalationLevel: 2,
      promptMeta: {
        functionCalls: [
          { name: 'web_search', parameters: {}, id: 'call_1', returnValue: 'PRIVATE TOOL OUTPUT', success: true },
        ],
      },
    }),
  },
}));

// The audit write pulls the admin audit chain; read.audit.test.ts covers it.
vi.mock('@server/utils/feedbackReadAudit', () => ({ recordFeedbackRead: vi.fn().mockResolvedValue(undefined) }));

vi.mock('@bike4mind/database', () => ({
  FeedbackModel: { findById: vi.fn().mockResolvedValue(feedbackDoc) },
  FeedbackTextModel: { find: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue([]) }) },
}));

import '../read';

describe('GET /api/feedback/[id]/read - redacts tool output before returning it to an admin', () => {
  it('strips returnValue from functionCalls', async () => {
    const { req, res } = createMocks({ method: 'GET', query: { id: '507f1f77bcf86cd7994390fb' } });
    (req as unknown as { ability: { can: () => boolean } }).ability = { can: () => true };

    await mockRefs.getHandler!(req, res);

    const body = JSON.stringify(res._getJSONData());
    expect(body).not.toContain('PRIVATE TOOL OUTPUT');
    expect(body).toContain('web_search');
  });

  it('hides the owner and escalation fields from the reporter, but not from an admin', async () => {
    const read = async (user: { id: string; isAdmin?: boolean }) => {
      const { req, res } = createMocks({ method: 'GET', query: { id: '507f1f77bcf86cd7994390fb' } });
      Object.assign(req, { ability: { can: () => true }, user });
      await mockRefs.getHandler!(req, res);
      return res._getJSONData();
    };

    const reporter = await read({ id: 'reporter' });
    expect(reporter).not.toHaveProperty('assigneeId');
    expect(reporter).not.toHaveProperty('routingTeamId');
    expect(reporter).not.toHaveProperty('escalationLevel');

    const admin = await read({ id: 'admin', isAdmin: true });
    expect(admin).toMatchObject({ assigneeId: 'staff-owner', routingTeamId: 'team-1', escalationLevel: 2 });
  });
});
