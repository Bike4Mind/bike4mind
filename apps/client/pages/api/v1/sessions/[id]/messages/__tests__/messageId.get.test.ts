// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

// Same next-connect stand-in as messageId.delete.test.ts.
vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    type Mw = (req: unknown, res: unknown, next: () => void) => unknown;
    const used: Mw[] = [];
    const compose =
      (...handlers: Mw[]) =>
      async (req: unknown, res: unknown) => {
        for (const handler of [...used, ...handlers]) {
          let advanced = false;
          await handler(req, res, () => {
            advanced = true;
          });
          if (!advanced) return;
        }
      };
    const chain: Record<string, unknown> = {};
    chain.use = (mw: Mw) => {
      used.push(mw);
      return chain;
    };
    chain.get = compose;
    chain.put = compose;
    chain.delete = compose;
    return chain;
  },
  methodNotAllowedHandler: () => (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }) =>
    res.status(405).json({ error: 'Method not allowed' }),
}));

vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: <T>(fn: T) => fn,
}));

const mockFindSession = vi.fn();
const mockFindAccessible = vi.fn();
const mockFindMessage = vi.fn();
vi.mock('@bike4mind/database', () => ({
  sessionRepository: {
    findById: (...a: unknown[]) => mockFindSession(...a),
    shareable: { findAccessibleById: (...a: unknown[]) => mockFindAccessible(...a) },
  },
  questRepository: { findBySessionIdAndId: (...a: unknown[]) => mockFindMessage(...a) },
  withTransaction: async <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock('@bike4mind/services', () => ({ sessionService: {} }));
vi.mock('@bike4mind/server-utils/services/publish/purgeUserPublishedArtifacts', () => ({
  unpublishUserArtifactsBySource: vi.fn(),
}));
vi.mock('@server/sessions/purgeDeletedMessageMedia', () => ({ purgeDeletedMessageMedia: vi.fn() }));

const mockWithSpaceReach = vi.hoisted(() => vi.fn(async (u: unknown) => u));
vi.mock('@bike4mind/server-utils/auth/spaceReach', () => ({ withSpaceReach: mockWithSpaceReach }));

import handler from '@pages/api/v1/sessions/[id]/messages/[messageId]';

const OWNER = { id: 'owner-1', groups: [] };
const VIEWER = { id: 'viewer-1', groups: [] };

function fireGet(user: { id: string; groups: string[] }) {
  const { req, res } = createMocks({ method: 'GET', query: { id: 'sess-1', messageId: 'quest-1' } });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  Object.assign(req, { user, logger });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the contract router's param type carries prelude-only fields
  return { req: req as any, res: res as any };
}

describe('GET /api/v1/sessions/[id]/messages/[messageId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindSession.mockResolvedValue({ id: 'sess-1', userId: OWNER.id });
    mockFindMessage.mockResolvedValue({ id: 'quest-1', sessionId: 'sess-1', prompt: 'hi', reply: 'hello' });
  });

  it('lets the owner read without an accessible lookup', async () => {
    const { req, res } = fireGet(OWNER);
    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(mockFindAccessible).not.toHaveBeenCalled();
    expect(mockWithSpaceReach).not.toHaveBeenCalled();
  });

  it('lets a non-owner read when the Space-widened accessible lookup resolves the session', async () => {
    mockFindAccessible.mockResolvedValue({ id: 'sess-1' });
    const { req, res } = fireGet(VIEWER);
    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(mockWithSpaceReach).toHaveBeenCalledWith(VIEWER);
    expect(mockFindAccessible).toHaveBeenCalledWith(VIEWER, 'sess-1');
    expect(mockFindMessage).toHaveBeenCalledWith('sess-1', 'quest-1');
  });

  it('answers 403 when the accessible lookup resolves nothing, without reading the message', async () => {
    mockFindAccessible.mockResolvedValue(null);
    const { req, res } = fireGet(VIEWER);

    await expect(handler(req, res)).rejects.toMatchObject({ statusCode: 403 });
    expect(mockWithSpaceReach).toHaveBeenCalledWith(VIEWER);
    expect(mockFindMessage).not.toHaveBeenCalled();
  });
});
