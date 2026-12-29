// @vitest-environment node
/**
 * Integration test for GET /api/quests/[id] scope enforcement.
 *
 * Imports the REAL handler and drives the full next-connect chain that `baseApi`
 * assembles (see events.integration.test.ts for the rationale). Proves the
 * `baseApi({ requiredScopes: [READ_NOTEBOOKS, AI_CHAT, AI_GENERATE] })` wiring
 * reaches `apiKeyAuth` with OR semantics: a key holding none of those scopes is
 * rejected 403 before the handler runs; a key with any one of them (and JWT
 * callers) pass through to a 2xx response. The AI scopes are accepted because
 * quest-read is the documented poll step after POST /api/chat.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { createMocks } from 'node-mocks-http';

const {
  mockValidate,
  mockFindById,
  mockRateLimit,
  mockQuestFindById,
  mockQuestSettle,
  mockSessionFindById,
  mockDispatchQuestCallback,
} = vi.hoisted(() => ({
  mockValidate: vi.fn(),
  mockFindById: vi.fn(),
  mockRateLimit: vi.fn(),
  mockQuestFindById: vi.fn(),
  mockQuestSettle: vi.fn(),
  mockSessionFindById: vi.fn(),
  mockDispatchQuestCallback: vi.fn(),
}));

const RATE_LIMIT_HEADERS = {
  'X-RateLimit-Limit-Minute': '60',
  'X-RateLimit-Remaining-Minute': '59',
  'X-RateLimit-Reset-Minute': '0',
  'X-RateLimit-Limit-Day': '1000',
  'X-RateLimit-Remaining-Day': '999',
  'X-RateLimit-Reset-Day': '0',
};

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  // Keep the real (pure) extractApiKeyFromHeaders - apiKeyAuth imports it now; only
  // checkApiKeyRateLimit is stubbed.
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: (...a: unknown[]) => mockRateLimit(...a),
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getGeneratedImageStorage: () => ({ getSignedUrl: async (key: string) => `https://signed.example.invalid/${key}` }),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));

vi.mock('@bike4mind/server-utils/generationCallback/dispatchQuestCallback', () => ({
  dispatchQuestCallback: (...a: unknown[]) => mockDispatchQuestCallback(...a),
}));

vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));

vi.mock('@bike4mind/database', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    connectDB: vi.fn().mockResolvedValue(undefined),
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
    questRepository: {
      ...(actual.questRepository as object),
      findById: (...a: unknown[]) => mockQuestFindById(...a),
      settleIfUnfinished: (...a: unknown[]) => mockQuestSettle(...a),
    },
    sessionRepository: {
      ...(actual.sessionRepository as object),
      findById: (...a: unknown[]) => mockSessionFindById(...a),
    },
  };
});
vi.mock('@bike4mind/database/connect', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async orig => {
  const actual = await orig<Record<string, unknown>>();
  const RealUser = actual.User as Record<string, unknown>;
  return {
    ...actual,
    User: Object.assign(Object.create(RealUser), { findById: (...a: unknown[]) => mockFindById(...a) }),
  };
});

const JWT_USER = { id: 'jwt-user', _id: 'jwt-user', isBanned: false, disputePending: false };
vi.mock('@server/auth/auth', async orig => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    // any: node-mocks-http req/res aren't structurally the Express types this seam is typed for.
    auth: (req: any, _res: any, next: any) => {
      if (!req.user) req.user = JWT_USER;
      next();
    },
  };
});

import handler from '../index';
import { ApiKeyScope } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import {
  QUEST_TIMEOUT_THRESHOLD_MS,
  STUCK_QUEST_RECOVERED_LOG,
  UNFINISHED_REPLY_NOTICE,
} from '@bike4mind/server-utils/chatCompletion/questTimeoutRecovery';

// The real middleware chain attaches a real Logger to req (server/middlewares/logging.ts), so spy
// on the prototype to assert the applied-recovery alert. `vi.clearAllMocks()` in beforeEach wipes
// its call history between tests.
const loggerError = vi.spyOn(Logger.prototype, 'error');

const VALID_KEY = 'sk-test-valid-key';

function fire({ apiKey = VALID_KEY as string | null }: { apiKey?: string | null } = {}) {
  const { req, res } = createMocks(
    {
      method: 'GET',
      url: '/api/quests/quest-1',
      query: { id: 'quest-1' },
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}) },
    },
    { eventEmitter: EventEmitter }
  );
  // any: node-mocks-http mocks aren't structurally the Express Request/Response types.
  return { req: req as any, res: res as any };
}

function validateWithScopes(scopes: ApiKeyScope[] | string[]) {
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: 'user-1',
    scopes,
    rateLimit: { requestsPerMinute: 60, requestsPerDay: 1000 },
  });
}

describe('GET /api/quests/[id] (integration — scope enforcement via real middleware chain)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindById.mockReturnValue(
      Promise.resolve({ id: 'user-1', _id: 'user-1', isBanned: false, disputePending: false })
    );
    mockRateLimit.mockResolvedValue({ allowed: true, retryAfter: undefined, headers: RATE_LIMIT_HEADERS });
    mockQuestFindById.mockResolvedValue({
      id: 'quest-1',
      sessionId: 'sess-1',
      status: 'completed',
      reply: {},
      replies: [],
      promptMeta: {},
    });
    // Session grants access to both the api-key user and the JWT user.
    mockSessionFindById.mockResolvedValue({
      id: 'sess-1',
      userId: 'owner',
      users: [{ userId: 'user-1' }, { userId: 'jwt-user' }],
    });
  });

  it('rejects a key lacking notebooks:read (403)', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(403);
    expect(res._getJSONData().error).toMatch(/insufficient/i);
    expect(mockQuestFindById).not.toHaveBeenCalled();
  });

  it('accepts a key with notebooks:read (200)', async () => {
    validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: 'quest-1', status: 'completed' });
  });

  it('carries type unconditionally on a successful quest, matching the wait:true chat body', async () => {
    validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
    mockQuestFindById.mockResolvedValue({
      id: 'quest-1',
      sessionId: 'sess-1',
      status: 'done',
      type: 'message',
      reply: 'hi',
      replies: ['hi'],
      promptMeta: {},
    });
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    // Same field, same value POST /api/chat's wait:true body carries for a successful turn
    // (see the chat integration suite) - a caller uses one branch for both surfaces.
    expect(res._getJSONData().type).toBe('message');
  });

  it('accepts an ai:chat-only key (200) — the chat→poll happy path (OR widening)', async () => {
    validateWithScopes([ApiKeyScope.AI_CHAT]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: 'quest-1', status: 'completed' });
  });

  it('leaves JWT/browser callers unaffected (200, no api key)', async () => {
    const { req, res } = fire({ apiKey: null });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it('resolves quest.images basenames into typed presigned file descriptors', async () => {
    mockQuestFindById.mockResolvedValue({
      id: 'quest-1',
      sessionId: 'sess-1',
      status: 'done',
      reply: {},
      replies: [],
      promptMeta: {},
      images: ['a1b2c3.png', 'report.xlsx'],
    });
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    // Raw basenames preserved; files[] carries ready-to-use URLs and flags the non-image .xlsx.
    expect(res._getJSONData()).toMatchObject({
      images: ['a1b2c3.png', 'report.xlsx'],
      files: [
        { name: 'a1b2c3.png', url: 'https://signed.example.invalid/a1b2c3.png', isImage: true },
        { name: 'report.xlsx', url: 'https://signed.example.invalid/report.xlsx', isImage: false },
      ],
    });
  });

  // The completion callback carries this same body (toQuestPollBody), so a video poll and a video
  // callback must agree; parsing through the schema also proves the published spec keeps `videos`.
  it('returns quest.videos and resolves them into files[] alongside images', async () => {
    mockQuestFindById.mockResolvedValue({
      id: 'quest-1',
      sessionId: 'sess-1',
      status: 'done',
      reply: 'Here is your video.',
      replies: [],
      promptMeta: {},
      videos: ['clip.mp4'],
    });
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    const body = res._getJSONData();
    expect(body).toMatchObject({
      images: [],
      videos: ['clip.mp4'],
      files: [{ name: 'clip.mp4', url: 'https://signed.example.invalid/clip.mp4', isImage: false, isVideo: true }],
    });
    const { QuestPollResponseSchema } = await import('@bike4mind/common');
    expect(QuestPollResponseSchema.parse(body).videos).toEqual(['clip.mp4']);
  });

  it('returns empty images/files when the quest generated nothing', async () => {
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
    const { req, res } = fire();
    await handler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ images: [], files: [] });
  });

  describe('errorCode (why the turn failed)', () => {
    // A credit-exhausted turn is status done with the credit copy in `reply` - the
    // same field an answer uses - so without the classifier a polling caller can
    // only pattern-match prose.
    it('reports the classifier on a failed turn alongside the failure prose', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'error',
        errorCode: 'insufficient_credits',
        reply: "You're out of credits. This request needs about 12 credits, but only 3 are available.",
        promptMeta: {},
      });
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).toMatchObject({ type: 'error', errorCode: 'insufficient_credits' });
    });

    // QuestPollResponseSchema (b4m-core/common/src/schemas/quest.ts) is hand-maintained against
    // this handler's res.json shape, and the route only warns on drift outside production, so
    // parse the real response through it here.
    it('parses against the published QuestPollResponseSchema', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'error',
        errorCode: 'insufficient_credits',
        reply: "You're out of credits. This request needs about 12 credits, but only 3 are available.",
        promptMeta: {},
      });
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      const { QuestPollResponseSchema } = await import('@bike4mind/common');
      expect(() => QuestPollResponseSchema.parse(res._getJSONData())).not.toThrow();
    });

    it('omits it on a successful turn', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      // res.json() drops undefined properties, so `.errorCode` being undefined would
      // pass whether the handler emits the field or not - the field's absence is the point.
      expect('errorCode' in res._getJSONData()).toBe(false);
    });
  });

  describe('attachment report (#1576 ask 1: a caller can tell whether the corpus contributed)', () => {
    it('returns BOTH halves - the notices and the affirmative counts', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'completed',
        reply: {},
        replies: [],
        promptMeta: {},
        attachmentNotices: ['"a.md" was not sent: it could not be read.'],
        attachmentDelivery: { requested: 3, delivered: 2, fullyDelivered: 1, dropped: 1, droppedIds: ['f-a'] },
      });
      validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
      const { req, res } = fire();
      await handler(req, res);

      const body = res._getJSONData();
      expect(body.attachmentNotices).toEqual(['"a.md" was not sent: it could not be read.']);
      expect(body.attachmentDelivery).toEqual({
        requested: 3,
        delivered: 2,
        fullyDelivered: 1,
        dropped: 1,
        droppedIds: ['f-a'],
      });
    });

    // The case the whole ask turns on. Nothing failed, so there are no notices at all, and before
    // `attachmentDelivery` this response was byte-identical to a turn that attached nothing - which
    // is how a 600-answer eval ran in the wrong configuration without anyone noticing.
    it('reports a fully successful turn, which produces no notices to infer from', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'completed',
        reply: {},
        replies: [],
        promptMeta: {},
        attachmentDelivery: { requested: 4, delivered: 4, fullyDelivered: 4, dropped: 0, droppedIds: [] },
      });
      validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
      const { req, res } = fire();
      await handler(req, res);

      const body = res._getJSONData();
      expect(body.attachmentNotices).toBeUndefined();
      expect(body.attachmentDelivery).toMatchObject({ requested: 4, delivered: 4, dropped: 0 });
    });

    it("serves the report to a sharee - it describes the turn, not the owner's private corpus", async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'completed',
        reply: {},
        replies: [],
        promptMeta: {},
        attachmentDelivery: { requested: 1, delivered: 0, fullyDelivered: 0, dropped: 1, droppedIds: ['f-a'] },
      });
      // `userId: 'owner'` on the session and 'user-1' only in `users` - a share, not ownership.
      validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]);
      const { req, res } = fire();
      await handler(req, res);

      expect(res._getJSONData().attachmentDelivery).toMatchObject({ requested: 1, dropped: 1 });
    });
  });

  describe('fallbackInfo (which model actually answered)', () => {
    const storedFallback = {
      sessionId: 'sess-1',
      primaryModel: 'claude-opus-4-8',
      primaryModelName: 'Claude Opus 4.8',
      fallbackModel: 'gpt-5',
      fallbackModelName: 'GPT-5',
      primaryModelBackend: 'anthropic',
      fallbackModelBackend: 'openai',
      reason: '529 overloaded',
      timestamp: 1_760_000_000_000,
    };

    it('returns the requested model, the answering model and the reason on a fallback turn', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'message',
        reply: 'answered by the fallback',
        promptMeta: {},
        fallbackInfo: storedFallback,
      });
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);

      const body = res._getJSONData();
      // Exact match: the internal sessionId/backends/timestamp are not part of the published shape.
      expect(body.fallbackInfo).toEqual({
        primaryModel: 'claude-opus-4-8',
        primaryModelName: 'Claude Opus 4.8',
        fallbackModel: 'gpt-5',
        fallbackModelName: 'GPT-5',
        reason: '529 overloaded',
      });
      const { ChatQuestPollResultSchema } = await import('@bike4mind/common');
      expect(ChatQuestPollResultSchema.parse(body).fallbackInfo).toEqual(body.fallbackInfo);
    });

    it('still serves the quest when the persisted fallbackInfo is a partial record', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'message',
        reply: 'answered',
        promptMeta: {},
        fallbackInfo: { fallbackModel: 'gpt-5' },
      });
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);

      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().reply).toBe('answered');
      expect('fallbackInfo' in res._getJSONData()).toBe(false);
    });

    it('omits it on a turn the requested model answered', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      expect('fallbackInfo' in res._getJSONData()).toBe(false);
    });
  });

  describe('toolPayloads (structured tool output for programmatic callers)', () => {
    const PROBLEM = { name: 'shop', jobs: [], machines: [] };

    it('returns the structured payload ALONGSIDE the unchanged prose reply', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'completed',
        reply: 'Scheduled 3 jobs across 2 machines.',
        replies: ['Scheduled 3 jobs across 2 machines.'],
        promptMeta: {},
        uiSideEffects: [{ type: 'populateProblem', payload: PROBLEM }],
      });
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(body.reply).toBe('Scheduled 3 jobs across 2 machines.');
      expect(body.toolPayloads).toEqual([{ type: 'populateProblem', payload: PROBLEM }]);
    });

    it('returns an empty array when the turn fired no structured tool', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getJSONData().toolPayloads).toEqual([]);
    });

    it('publishes only type and payload, so a Mongoose subdocument _id never leaks', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'completed',
        reply: {},
        replies: [],
        promptMeta: {},
        uiSideEffects: [{ _id: '507f1f77bcf86cd799439011', type: 'populateProblem', payload: PROBLEM }],
      });
      validateWithScopes([ApiKeyScope.AI_CHAT]);
      const { req, res } = fire();
      await handler(req, res);
      expect(Object.keys(res._getJSONData().toolPayloads[0])).toEqual(['type', 'payload']);
    });

    it('serves them to a sharee too - the client already dispatches them off loaded quests', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'completed',
        reply: {},
        replies: [],
        promptMeta: {},
        uiSideEffects: [{ type: 'populateProblem', payload: PROBLEM }],
      });
      // jwt-user is in session.users but is not session.userId, i.e. a share holder.
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().toolPayloads).toEqual([{ type: 'populateProblem', payload: PROBLEM }]);
    });
  });

  describe('read-time timeout recovery (headless API clients)', () => {
    const staleDate = new Date(Date.now() - QUEST_TIMEOUT_THRESHOLD_MS - 5_000).toISOString();

    const stuckQuest = (overrides: Record<string, unknown> = {}) => ({
      id: 'quest-1',
      sessionId: 'sess-1',
      status: 'running',
      reply: null,
      replies: [],
      images: [],
      promptMeta: {},
      updatedAt: staleDate,
      ...overrides,
    });

    /** The JWT caller owns the session - recovery writes are owner-only. */
    const ownedByJwtUser = () => mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'jwt-user', users: [] });

    beforeEach(() => {
      mockQuestSettle.mockResolvedValue(true);
      mockDispatchQuestCallback.mockResolvedValue(undefined);
    });

    it('recovers a stuck quest on GET and returns terminal status', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest());
      ownedByJwtUser();

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(body.status).toBe('done');
      // `type` is what lets a headless client tell a recovered timeout from a real success.
      expect(body.type).toBe('error');
      expect(mockQuestSettle).toHaveBeenCalledWith(
        'quest-1',
        expect.objectContaining({ status: 'done', type: 'error' })
      );
      // The recovery that actually settles this quest must reach the LiveOps Slack channel; the
      // sweep never gets the chance once a poll has settled it.
      expect(loggerError).toHaveBeenCalledWith(STUCK_QUEST_RECOVERED_LOG, {
        questId: 'quest-1',
        via: 'v1-poll',
      });
      const recoveryLogs = loggerError.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG);
      expect(recoveryLogs).toHaveLength(1);
    });

    it('dispatches the generation callback once a recovery write is actually applied', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest());
      ownedByJwtUser();

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(mockDispatchQuestCallback).toHaveBeenCalledWith('quest-1', expect.anything());
    });

    it('preserves content on a stuck quest that has replies', async () => {
      mockQuestFindById.mockResolvedValue(
        stuckQuest({ type: 'message', reply: 'partial answer', replies: ['partial answer'] })
      );
      ownedByJwtUser();

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(body.status).toBe('done');
      // Content exists, so not an error - but the poll must still say the run never finished.
      expect(body.type).toBe('message');
      expect(body.promptMeta?.finishReason).toBe('timeout');
      expect(body.replies).toEqual(['partial answer', `\n\n${UNFINISHED_REPLY_NOTICE}`]);
      expect(body.reply).toBe(`partial answer\n\n${UNFINISHED_REPLY_NOTICE}`);
      expect(mockQuestSettle).toHaveBeenCalledWith('quest-1', {
        status: 'done',
        finishReason: 'timeout',
        replies: ['partial answer', `\n\n${UNFINISHED_REPLY_NOTICE}`],
        reply: `partial answer\n\n${UNFINISHED_REPLY_NOTICE}`,
        turnStop: { cause: 'worker_lost', at: expect.any(Date) },
      });
    });

    it('does not recover a fresh running quest (heartbeat still alive)', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest({ updatedAt: new Date().toISOString() }));
      ownedByJwtUser();

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().status).toBe('running');
      expect(mockQuestSettle).not.toHaveBeenCalled();
      expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
      expect(loggerError.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG)).toHaveLength(0);
    });

    it('does not re-recover an already-terminal quest', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest({ status: 'done', reply: 'complete', replies: ['complete'] }));
      ownedByJwtUser();

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().status).toBe('done');
      expect(mockQuestSettle).not.toHaveBeenCalled();
      expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
      expect(loggerError.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG)).toHaveLength(0);
    });

    it('works for API-key callers (the actual bug: headless API clients never got recovery)', async () => {
      validateWithScopes([ApiKeyScope.AI_CHAT]); // resolves to userId 'user-1'
      mockQuestFindById.mockResolvedValue(stuckQuest());
      mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'user-1', users: [] });

      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().status).toBe('done');
      expect(mockQuestSettle).toHaveBeenCalled();
    });

    it('returns the quest unchanged when the recovery write loses the race', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest());
      ownedByJwtUser();
      // The compare-and-set matched nothing: the run committed its real answer in the gap
      // between the read and this write, and must keep it.
      mockQuestSettle.mockResolvedValue(false);

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().status).toBe('running');
      expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
      // A lost race means another settle site won and logs for itself - logging here would
      // double every recovery.
      expect(loggerError.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG)).toHaveLength(0);
    });

    it('still answers with the quest when the recovery write throws', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest());
      ownedByJwtUser();
      // Writes fail for reasons reads do not (a primary stepdown, a write-concern timeout).
      // Turning a GET that can still answer into a 500 is worse than answering 'running'.
      mockQuestSettle.mockRejectedValue(new Error('not primary'));

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().status).toBe('running');
      expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
      // A failed write recovered nothing, so it must not alert either.
      expect(loggerError.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG)).toHaveLength(0);
    });

    it('does not let a sharee read write a terminal status onto the owner quest', async () => {
      mockQuestFindById.mockResolvedValue(stuckQuest());
      // jwt-user is a sharee here, not session.userId. Recovery for a quest only sharees ever
      // poll is the sweep cron's job, not a viewer's.
      mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'owner', users: [{ userId: 'jwt-user' }] });

      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().status).toBe('running');
      expect(mockQuestSettle).not.toHaveBeenCalled();
      expect(mockDispatchQuestCallback).not.toHaveBeenCalled();
      expect(loggerError.mock.calls.filter(([msg]) => msg === STUCK_QUEST_RECOVERED_LOG)).toHaveLength(0);
    });
  });

  describe('functionCalls redaction for non-owner viewers', () => {
    const questWithFunctionCalls = () => ({
      id: 'quest-1',
      sessionId: 'sess-1',
      status: 'completed',
      reply: {},
      replies: [],
      promptMeta: {
        functionCalls: [
          { name: 'web_search', parameters: {}, id: 'call_1', returnValue: 'PRIVATE TOOL OUTPUT', success: true },
        ],
      },
    });

    it('strips returnValue for a sharee (jwt-user is not session.userId)', async () => {
      mockQuestFindById.mockResolvedValue(questWithFunctionCalls());
      const { req, res } = fire({ apiKey: null }); // JWT_USER.id === 'jwt-user', a sharee not the owner
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      // Whole-response, not field-scoped: guards against the leak reappearing through a sibling
      // field (e.g. executionTracking) that also reads off the unredacted quest.promptMeta.
      expect(JSON.stringify(body)).not.toContain('PRIVATE TOOL OUTPUT');
      expect(body.promptMeta.functionCalls[0]).toMatchObject({ name: 'web_search', id: 'call_1', success: true });
    });

    it('strips returnValue for a sharee polling via an API key (not just JWT/browser callers)', async () => {
      validateWithScopes([ApiKeyScope.READ_NOTEBOOKS]); // resolves to userId 'user-1', a sharee per beforeEach
      mockQuestFindById.mockResolvedValue(questWithFunctionCalls());
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(JSON.stringify(body)).not.toContain('PRIVATE TOOL OUTPUT');
    });

    it('leaves returnValue untouched for the session owner', async () => {
      mockSessionFindById.mockResolvedValue({ id: 'sess-1', userId: 'jwt-user', users: [] });
      mockQuestFindById.mockResolvedValue(questWithFunctionCalls());
      const { req, res } = fire({ apiKey: null });
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(JSON.stringify(body.promptMeta.functionCalls)).toContain('PRIVATE TOOL OUTPUT');
    });
  });

  describe('errorCode classifier (a poller must be able to tell a credit failure from a real answer)', () => {
    it('is not echoed on a type: "message" quest, even when a stale errorCode is still on the document', async () => {
      // A retry does not necessarily clear errorCode at the storage layer in every path this
      // test's fixture models directly on the returned document - this is the negative control
      // for the gate itself: without `quest.type === 'error'` gating the field, this fixture
      // would report a credit failure on a turn that succeeded.
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'message',
        errorCode: 'insufficient_credits',
        reply: 'hi',
        replies: ['hi'],
        promptMeta: {},
      });
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData()).not.toHaveProperty('errorCode');
    });

    it('surfaces errorCode alongside type: "error" and the credit-copy reply, still as 200', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'error',
        errorCode: 'insufficient_credits',
        reply: "You're out of credits. This request needs about 10 credits, but only 2 are available.",
        replies: [],
        promptMeta: {},
      });
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(body.type).toBe('error');
      expect(body.errorCode).toBe('insufficient_credits');
      expect(body.reply).toMatch(/out of credits/i);
    });

    // No current throw site raises spend_cap_exceeded onto a quest on this endpoint (only
    // embedRoute's pre-flight 422 does, outside this process path) - this only confirms the
    // pass-through is not hardcoded to insufficient_credits, should that ever change.
    it('passes through errorCode: "spend_cap_exceeded" the same way, if the quest ever carried it', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'error',
        errorCode: 'spend_cap_exceeded',
        reply: 'This request would exceed the configured spend cap.',
        replies: [],
        promptMeta: {},
      });
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().errorCode).toBe('spend_cap_exceeded');
    });

    it('is a failure with no errorCode at all - never read its absence as success', async () => {
      mockQuestFindById.mockResolvedValue({
        id: 'quest-1',
        sessionId: 'sess-1',
        status: 'done',
        type: 'error',
        reply: 'The provider timed out.',
        replies: [],
        promptMeta: {},
      });
      const { req, res } = fire();
      await handler(req, res);
      expect(res._getStatusCode()).toBe(200);
      const body = res._getJSONData();
      expect(body.type).toBe('error');
      expect(body).not.toHaveProperty('errorCode');
    });
  });
});
