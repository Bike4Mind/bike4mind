/**
 * What the two single-session publishers ASK the credit pre-flight for. The helper's own
 * behaviour is covered by packages/server-utils/src/utils/sessionOperationalCreditPreflight.test.ts; this file
 * covers the arguments, which the helper cannot check for itself and which a reader cannot infer
 * from a green unit suite.
 *
 * The load-bearing one is the holder: `userId` must be the CALLER, the payer the queued job bills,
 * never the session owner on a sharee's behalf.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockAssertCredits, mockFindOne, mockPublishTag, mockPublishSummarize } = vi.hoisted(() => ({
  mockAssertCredits: vi.fn(),
  mockFindOne: vi.fn(),
  mockPublishTag: vi.fn(),
  mockPublishSummarize: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const chain: Record<string, unknown> = {};
    chain.use = () => chain;
    chain.post = (handler: (...a: unknown[]) => unknown) => handler;
    return chain;
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({
  asyncHandler: (handler: (...a: unknown[]) => unknown) => handler,
}));
vi.mock('@bike4mind/database/auth', () => ({
  Session: {
    findOne: mockFindOne,
    // The tag route looks sessions up in a batch (queueSessionTags); same lookup, list-shaped.
    find: async (...a: unknown[]) => [await mockFindOne(...a)].filter(Boolean),
  },
}));
vi.mock('@casl/mongoose', () => ({ accessibleBy: () => ({ ofType: () => ({}) }) }));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  SessionEvents: { Tag: { publish: mockPublishTag }, Summarize: { publish: mockPublishSummarize } },
}));
// Only the pre-flight itself is mocked. OPERATIONS_PER_SUMMARIZE_WITH_TAGGING lives in its own
// unmocked module precisely so the `operationCount: 2` assertion below reads the real constant -
// re-declaring it in this factory would pin the test to its own copy instead.
vi.mock('@bike4mind/server-utils/utils/sessionOperationalCreditPreflight', () => ({
  assertSessionOperationalCredits: mockAssertCredits,
}));

import tagHandler from '../tag';
import summaryHandler from '../summary';

const OWNER_ID = 'owner-1';
const REQUESTER_ID = 'requester-2';
// Must be ObjectId-shaped: both routes narrow on `isValidObjectId(sessionId)` before they query
// (queueSessionTags, summary.ts), so a non-hex id short-circuits the lookup to null and the handler
// throws "Cannot update session" without ever reaching the pre-flight these tests assert on.
const SESSION_ID = '65a1f2c3d4e5f60718293a4b';

const run = async (handler: unknown, user: { id: string; isAdmin?: boolean } = { id: REQUESTER_ID }) => {
  const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
  await (handler as (req: unknown, res: unknown) => Promise<void>)(
    {
      user,
      query: { id: SESSION_ID },
      ability: {},
      logger: undefined,
    },
    res
  );
  return res;
};

describe('session operational credit pre-flight wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // A session shared into the requester with update permission: the owner is someone else,
    // which is the case that tells the two ids apart.
    mockFindOne.mockResolvedValue({ id: SESSION_ID, userId: OWNER_ID });
    mockAssertCredits.mockResolvedValue(undefined);
    mockPublishTag.mockResolvedValue('req-1');
    mockPublishSummarize.mockResolvedValue('req-2');
  });

  describe('POST /api/sessions/[id]/tag', () => {
    it('bills the requester, not the session owner, sized to the single tag it queues', async () => {
      await run(tagHandler);

      expect(mockAssertCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: REQUESTER_ID,
          operationCount: 1,
          operation: 'session tagging',
        })
      );
    });

    it('queues nothing when the pre-flight refuses', async () => {
      mockAssertCredits.mockRejectedValue(new Error('insufficient credits'));

      await expect(run(tagHandler)).rejects.toThrow('insufficient credits');
      expect(mockPublishTag).not.toHaveBeenCalled();
    });

    it('answers 404 for a session the caller cannot update', async () => {
      mockFindOne.mockResolvedValue(null);

      await expect(run(tagHandler)).rejects.toMatchObject({ statusCode: 404 });
      expect(mockPublishTag).not.toHaveBeenCalled();
    });

    it('reports a failed publish as a queueing failure, not an access denial', async () => {
      mockPublishTag.mockRejectedValue(new Error('queue down'));

      await expect(run(tagHandler)).rejects.toThrow('Could not queue tagging');
    });

    it('names the requester on the queued job so the write re-checks their access', async () => {
      await run(tagHandler);

      expect(mockPublishTag).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        requesterId: REQUESTER_ID,
        payerId: REQUESTER_ID,
      });
    });

    it('names no requester for an admin, so the job re-checks as the owner, but bills the admin', async () => {
      await run(tagHandler, { id: REQUESTER_ID, isAdmin: true });

      expect(mockPublishTag).toHaveBeenCalledWith({
        sessionId: SESSION_ID,
        requesterId: undefined,
        payerId: REQUESTER_ID,
      });
    });

    it('checks credits before publishing, not after', async () => {
      await run(tagHandler);

      expect(mockAssertCredits.mock.invocationCallOrder[0]).toBeLessThan(mockPublishTag.mock.invocationCallOrder[0]);
    });
  });

  describe('POST /api/sessions/[id]/summary', () => {
    // Summarize publishes with `callTagging`, so it must be priced at the summary PLUS the tag it
    // cascades to - pricing it at 1 would under-charge every manual summary on the platform.
    it('bills the requester, not the session owner, for both the summary and the tag it cascades to', async () => {
      await run(summaryHandler);

      expect(mockAssertCredits).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: REQUESTER_ID,
          operationCount: 2,
          operation: 'session summarization',
        })
      );
    });

    it('queues nothing when the pre-flight refuses', async () => {
      mockAssertCredits.mockRejectedValue(new Error('insufficient credits'));

      await expect(run(summaryHandler)).rejects.toThrow('insufficient credits');
      expect(mockPublishSummarize).not.toHaveBeenCalled();
    });

    it('checks credits before publishing, not after', async () => {
      await run(summaryHandler);

      expect(mockAssertCredits.mock.invocationCallOrder[0]).toBeLessThan(
        mockPublishSummarize.mock.invocationCallOrder[0]
      );
    });

    it('names the requester on the queued job so the write re-checks their access', async () => {
      await run(summaryHandler);

      expect(mockPublishSummarize).toHaveBeenCalledWith(
        expect.objectContaining({ requesterId: REQUESTER_ID, payerId: REQUESTER_ID })
      );
    });

    it('names no requester for an admin, so the job re-checks as the owner, but bills the admin', async () => {
      await run(summaryHandler, { id: REQUESTER_ID, isAdmin: true });

      expect(mockPublishSummarize).toHaveBeenCalledWith(
        expect.objectContaining({ requesterId: undefined, payerId: REQUESTER_ID })
      );
    });
  });
});
