import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

/**
 * GET/POST /api/sessions/[id]/chat: both return chat messages through chatMessageResponseSchema,
 * which withholds server-only keys (embedding, slackNotification, callback) and drops anything
 * undeclared. The session manager is mocked, so these pin only the route's response boundary.
 */

type RouteHandler = (req: unknown, res: unknown) => unknown;

const mockRefs = vi.hoisted(() => ({
  getHandler: null as null | RouteHandler,
  postHandler: null as null | RouteHandler,
}));

const mockWithSpaceReach = vi.hoisted(() => vi.fn(async (u: unknown) => u));
vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: mockWithSpaceReach }));

vi.mock('@server/middlewares/baseApi', () => {
  const chain: Record<string, (fn: RouteHandler) => unknown> = {
    use: () => chain,
    patch: () => chain,
    delete: () => chain,
    get: fn => {
      mockRefs.getHandler = fn;
      return chain;
    },
    post: fn => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (fn: RouteHandler) => fn,
}));

const getMessagesFromSession = vi.hoisted(() => vi.fn());
const addMessageToSession = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({ getMessagesFromSession, addMessageToSession }));

const findQuests = vi.hoisted(() => vi.fn());
const findAccessibleById = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/database/models/content/QuestModel', () => ({ Quest: { find: findQuests } }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({
  Session: {},
  sessionRepository: { shareable: { findAccessibleById } },
}));

import '@pages/api/sessions/[id]/chat/index';

const SERVER_ONLY_KEYS = ['embedding', 'slackNotification', 'callback', '__v'];

const storedMessage = () => ({
  id: 'quest-1',
  sessionId: 'sess-1',
  prompt: 'hello',
  reply: 'hi there',
  embedding: [0.1, 0.2, 0.3],
  slackNotification: { channel: 'C123', threadTs: '1.2' },
  callback: { url: 'https://hook.example.test', apiKeyId: 'key-1' },
  __v: 5,
});

const expectStripped = (message: Record<string, unknown>) => {
  for (const key of SERVER_ONLY_KEYS) expect(message).not.toHaveProperty(key);
  expect(message).toMatchObject({ id: 'quest-1', prompt: 'hello', reply: 'hi there' });
};

const call = (method: 'GET' | 'POST', body?: object) => {
  const { req, res } = createMocks({ method, query: { id: 'sess-1' }, body });
  Object.assign(req, { user: { id: 'user-1' }, ability: {} });
  const handler = method === 'GET' ? mockRefs.getHandler! : mockRefs.postHandler!;
  return { res, promise: handler(req, res) };
};

describe('/api/sessions/[id]/chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET withholds server-only and undeclared keys from every message in the page', async () => {
    getMessagesFromSession.mockResolvedValue({ data: [storedMessage()], hasMore: false });
    const { res, promise } = call('GET');
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expect(mockWithSpaceReach).toHaveBeenCalledWith({ id: 'user-1' });
    const body = res._getJSONData();
    expect(body.hasMore).toBe(false);
    expect(body.data).toHaveLength(1);
    expectStripped(body.data[0]);
  });

  it.each([
    ['the owner', 'user-1', { name: 'report.pdf', type: 'application/pdf', size: 10 }],
    ['a shared reader', 'owner-2', { type: 'application/pdf', size: 10 }],
  ])('GET returns attached file details to %s', async (_viewer, sessionOwnerId, expected) => {
    const actual = await vi.importActual<typeof import('@bike4mind/server-utils/managers/sessionOperations')>(
      '@bike4mind/server-utils/managers/sessionOperations'
    );
    getMessagesFromSession.mockImplementation(actual.getMessagesFromSession);
    findAccessibleById.mockResolvedValue({ userId: sessionOwnerId });
    const attachedFiles = [{ name: 'report.pdf', type: 'application/pdf', size: 10 }];
    findQuests.mockReturnValue(
      Object.assign(
        Promise.resolve([{ toJSON: () => ({ id: 'quest-1', promptMeta: { context: { attachedFiles } } }) }]),
        {
          sort: vi.fn(),
          skip: vi.fn().mockReturnThis(),
          limit: vi.fn(),
        }
      )
    );
    const { res, promise } = call('GET');
    await promise;

    expect(res._getJSONData().data[0].promptMeta.context.attachedFiles).toStrictEqual([expected]);
  });

  it('POST withholds server-only and undeclared keys from the created message', async () => {
    addMessageToSession.mockResolvedValue({ toJSON: () => storedMessage() });
    const { res, promise } = call('POST', {
      timestamp: '2026-01-01T00:00:00.000Z',
      type: 'message',
      prompt: 'hello',
    });
    await promise;

    expect(res._getStatusCode()).toBe(200);
    expectStripped(res._getJSONData());
  });
});
