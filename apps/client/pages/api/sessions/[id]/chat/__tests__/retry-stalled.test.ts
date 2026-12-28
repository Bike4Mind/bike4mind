import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
const refs = vi.hoisted(() => ({ handler: null as Handler | null, requestStalledRetry: vi.fn() }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({
    post: (handler: Handler) => {
      refs.handler = handler;
      return handler;
    },
  }),
}));
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({ requestStalledRetry: refs.requestStalledRetry }));

import '@pages/api/sessions/[id]/chat/retry-stalled';

const QUEST_ID = '64b7f0c2a1b2c3d4e5f60718';
const post = (body: Record<string, unknown>) => {
  const { req, res } = createMocks({ method: 'POST', query: { id: 'session-1' }, body });
  return { req: Object.assign(req, { ability: 'the-ability' }), res };
};

describe('POST /api/sessions/[id]/chat/retry-stalled', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([true, false])('reports whether the running turn was asked to retry (%s)', async requested => {
    refs.requestStalledRetry.mockResolvedValue(requested);
    const { req, res } = post({ questId: QUEST_ID });
    await refs.handler!(req, res);
    expect(refs.requestStalledRetry).toHaveBeenCalledWith('session-1', 'the-ability', QUEST_ID);
    expect(res._getJSONData()).toEqual({ requested });
  });

  it.each([{}, { questId: 'nope' }, { questId: { $ne: null } }])('rejects %j', async body => {
    const { req, res } = post(body);
    await expect(refs.handler!(req, res)).rejects.toThrow('Invalid questId');
    expect(refs.requestStalledRetry).not.toHaveBeenCalled();
  });
});
