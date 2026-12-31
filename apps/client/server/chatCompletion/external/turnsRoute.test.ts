import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import express from 'express';

vi.mock('@bike4mind/observability', () => ({
  Logger: class {
    info = vi.fn();
    warn = vi.fn();
    error = vi.fn();
    debug = vi.fn();
    updateMetadata = vi.fn();
  },
  describeErrorCause: () => undefined,
}));

const db = vi.hoisted(() => ({
  findUser: vi.fn(),
  findQuest: vi.fn(),
  updateUser: vi.fn().mockResolvedValue(undefined),
  cacheRepository: {
    tryIncrementWithinLimitFixedWindow: vi.fn(async () => ({ success: true, expiresAt: new Date() })),
  },
}));
vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn(),
  mongoose: {
    connection: { readyState: 1 },
    isValidObjectId: (id: string) => /^[0-9a-f]{24}$/.test(id),
  },
  User: { findById: db.findUser },
  questRepository: { findById: db.findQuest },
  spendFreezeRepository: {},
  usageEventRepository: {},
  userRepository: { update: db.updateUser },
  cacheRepository: db.cacheRepository,
}));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: db.cacheRepository }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ userRepository: { update: db.updateUser } }));
vi.mock('@bike4mind/database/models/billing/SpendFreezeModel', () => ({ spendFreezeRepository: {} }));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', () => ({ usageEventRepository: {} }));

const resolveUserRateLimitPerMin = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/utils/userRateTier', () => ({ resolveUserRateLimitPerMin }));

vi.mock('@bike4mind/services/creditService', () => ({ assertSpendNotFrozen: vi.fn() }));
const assertKeyMonthlySpendWithinCap = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/services/billing/keyMonthlySpendCap', () => ({ assertKeyMonthlySpendWithinCap }));
const sessions = vi.hoisted(() => ({ findById: vi.fn(), delete: vi.fn() }));
vi.mock('@bike4mind/database/models/auth/SessionModel', () => ({ sessionRepository: sessions }));
const projects = vi.hoisted(() => ({ shareable: { findAccessibleById: vi.fn() } }));
vi.mock('@bike4mind/database/models/content/ProjectModel', () => ({ projectRepository: projects }));
const createSession = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/services/sessionService', () => ({ createSession }));

type InvokeArgs = { body: Record<string, unknown>; userId: string };
const invoke = vi.hoisted(() => ({
  options: undefined as undefined | { invokeLambda: (params: unknown) => Promise<void> },
  fn: vi.fn(),
}));
vi.mock('@bike4mind/services/llm/ChatCompletionInvoke', () => ({
  ChatCompletionInvoke: class {
    constructor(options: { invokeLambda: (params: unknown) => Promise<void> }) {
      invoke.options = options;
    }
    invoke(args: InvokeArgs) {
      return invoke.fn(args);
    }
  },
}));

const forwardSend = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils')>()),
  ClientMessageSender: class {
    sendToClient = forwardSend;
  },
  SQSService: class {},
}));
vi.mock('@bike4mind/utils/queue', () => ({ SQSService: class {} }));

vi.mock('@bike4mind/server-utils/auth/ability', () => ({ default: () => ({}) }));
vi.mock('@bike4mind/server-utils/auth/adminRoles', () => ({ resolveRoleAdminPermissions: vi.fn() }));
vi.mock('@bike4mind/server-utils/auth/assertAiAccessAllowed', () => ({ assertAiAccessAllowed: vi.fn() }));
vi.mock('@bike4mind/server-utils/billing/freeTierDailyCapGate', () => ({
  checkFreeTierDailySpendCap: vi.fn(),
  isFreeTierDailyCapError: () => true,
}));
const admitCheapLaneTurn = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/cheapLane', () => ({
  admitCheapLaneTurn,
  pickCheapLaneSwitchModel: async () => 'fixture-cheap',
}));
const admitModelTrial = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/billing/modelTrial', () => ({ admitModelTrial }));
vi.mock('@bike4mind/server-utils/cli/auth', () => ({
  checkRateLimit: vi.fn().mockResolvedValue(undefined),
  checkApiKeyRateLimitOrThrow: vi.fn().mockResolvedValue(undefined),
}));
const resolveContractAuth = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/cli/resolveContractAuth', () => ({ resolveContractAuth }));
const getOrCreateSession = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/server-utils/managers/sessionManager', () => ({ getOrCreateSession }));
vi.mock('@bike4mind/server-utils/middlewares/clientVersionGate', () => ({
  checkClientVersion: vi.fn().mockResolvedValue(null),
}));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getDefaultChatCompletionOptions: () => ({}),
  getSharedTokenizer: () => ({}),
}));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: { MONGODB_URI: 'x', STAGE: 'test' } }));
vi.mock('@bike4mind/server-utils/utils/sessionSystemPromptResolver', () => ({
  sessionWillInjectAuthoredPrompt: vi.fn().mockResolvedValue(true),
}));
vi.mock('@bike4mind/server-utils/utils/systemPrompts/loader', () => ({
  loadBaseIdentitySystemPromptMessages: vi.fn().mockResolvedValue([]),
}));
const quotaRelease = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/utils/untrustedCompletionQuota', () => ({
  NO_COMPLETION_QUOTA: { release: () => Promise.resolve() },
  admitRequestCompletion: vi.fn(async () => ({ release: quotaRelease })),
}));
vi.mock('@server/billing/apiKeyBillingOrg', () => ({ resolveRequestBillingOrgId: vi.fn().mockResolvedValue(null) }));
vi.mock('@server/managers/sessionOrigin', () => ({ resolveSessionOrigin: () => ({ channel: 'api' }) }));
const processQuest = vi.hoisted(() => vi.fn());
vi.mock('@server/queueHandlers/questProcessor', () => ({
  getStaticOptions: () => ({ db: {} }),
  processQuest,
}));
const handleQuestProcessingFailure = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../internal/route', () => ({ handleQuestProcessingFailure }));
const recordRequestFeatureAttempt = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@server/analytics/featureOperationAttempt', () => ({ recordRequestFeatureAttempt }));
const recordCompletionUsed = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('@bike4mind/server-utils/analytics/featureOperations', () => ({ recordCompletionUsed }));
vi.mock('./apiKeyUsageLog', () => ({ logApiKeyUsageOnResponse: vi.fn().mockResolvedValue(undefined) }));

import {
  ApiKeyScope,
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  CLIENT_UNLIMITED_HISTORY_VALUE,
  B4MLLMToolsList,
  BadRequestError,
  CreditHolderType,
  FILE_READ_TOOL_NAMES,
  ForbiddenError,
  HOSTED_MCP_DENIED_TOOL_NAMES,
  MEDIA_GENERATION_TOOL_NAMES,
  NotFoundError,
  PROJECT_NOT_FOUND_ERROR_CODE,
  SessionTurnStreamEventSchema,
  TooManyRequestsError,
  UnauthorizedError,
} from '@bike4mind/common';
import type { ClientFrameSender } from '@bike4mind/services/llm';
import { premiumLlmToolNames } from '@bike4mind/server-utils/premiumLlmToolNames';
import { recommendTools } from '@client/app/utils/toolRecommender';
import { checkFreeTierDailySpendCap } from '@bike4mind/server-utils/billing/freeTierDailyCapGate';
import { checkRateLimit } from '@bike4mind/server-utils/cli/auth';
import { resolveRequestBillingOrgId } from '@server/billing/apiKeyBillingOrg';
import { registerTurnsRoutes } from './turnsRoute';

const SESSION_ID = 'a'.repeat(24);
const QUEST_ID = 'b'.repeat(24);
const USER = { id: 'user-1' };
const NEW_SESSION_ID = 'd'.repeat(24);
const VALID_BODY = { session_id: SESSION_ID, message: 'hi', model: 'claude-opus-4-8' };

let server: Server;
let baseUrl: string;
let tracked: Promise<void>[] = [];
// Resolves when the server side of the latest request closes.
let serverClosed: Promise<void> = Promise.resolve();

beforeAll(async () => {
  const app = express();
  app.use((_req, res, next) => {
    serverClosed = new Promise(resolve => res.on('close', () => resolve()));
    next();
  });
  registerTurnsRoutes(app, promise => tracked.push(promise));
  await new Promise<void>(resolve => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
});
afterAll(() => server?.close());

function frame(quest: Record<string, unknown>) {
  return { action: 'streamed_chat_completion' as const, quest: { id: QUEST_ID, ...quest } };
}

function sendFrame(sender: ClientFrameSender, quest: Record<string, unknown>) {
  // The frame union is wide; the route only reads this one action.
  return sender.sendToClient(USER.id, 'wss://x', frame(quest) as Parameters<ClientFrameSender['sendToClient']>[2]);
}

function post(body: unknown) {
  return fetch(`${baseUrl}/api/v1/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer token' },
    body: JSON.stringify(body),
  });
}

function apiKeyAuth(scopes: ApiKeyScope[]) {
  return { method: 'apiKey', apiKeyInfo: { keyId: 'key-1', userId: USER.id, scopes } };
}

/** The reply text a client rebuilds from the slot events: `delta` appends, `replace` overwrites. */
function replyText(events: { type: string; slot?: number; text?: string }[], slot = 0) {
  return events.reduce((text, event) => {
    if (event.slot !== slot) return text;
    if (event.type === 'delta') return text + (event.text ?? '');
    if (event.type === 'replace') return event.text ?? '';
    return text;
  }, '');
}

function parseEvents(text: string) {
  return text
    .split('\n\n')
    .map(chunk => chunk.trim())
    .filter(chunk => chunk.startsWith('data: '))
    .map(chunk => chunk.slice('data: '.length));
}

beforeEach(() => {
  vi.clearAllMocks();
  tracked = [];
  admitCheapLaneTurn.mockReset();
  admitCheapLaneTurn.mockResolvedValue({ turn: undefined, inLane: false, capped: false });
  resolveUserRateLimitPerMin.mockResolvedValue(Infinity);
  resolveContractAuth.mockResolvedValue({ method: 'jwt', userId: USER.id, user: { user: USER } });
  getOrCreateSession.mockResolvedValue({ session: { id: SESSION_ID }, sessionId: SESSION_ID, asyncPromises: [] });
  assertKeyMonthlySpendWithinCap.mockResolvedValue(undefined);
  sessions.findById.mockResolvedValue({ id: SESSION_ID, userId: USER.id });
  sessions.delete.mockResolvedValue(undefined);
  createSession.mockResolvedValue({ id: NEW_SESSION_ID });
  invoke.fn.mockImplementation(async () => {
    await invoke.options?.invokeLambda({ questId: QUEST_ID, sessionId: SESSION_ID, userId: USER.id });
    return { id: QUEST_ID };
  });
  db.findQuest.mockResolvedValue({ status: 'done', replies: ['Hello world'], creditsUsed: 3 });
});

describe('POST /api/v1/turns', () => {
  it('answers a bad credential with a JSON 401 before any stream', async () => {
    resolveContractAuth.mockRejectedValue(new UnauthorizedError('nope'));

    const res = await post(VALID_BODY);

    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(getOrCreateSession).not.toHaveBeenCalled();
    expect(processQuest).not.toHaveBeenCalled();
  });

  it('answers an inaccessible session with 404 and never creates one', async () => {
    getOrCreateSession.mockRejectedValue(new NotFoundError('Session not found'));

    const res = await post(VALID_BODY);

    expect(res.status).toBe(404);
    expect(await res.json()).not.toHaveProperty('errorCode');
    expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION_ID }));
    expect(invoke.fn).not.toHaveBeenCalled();
  });

  it('skips the hourly session limit for a native app session and still applies the tier limit', async () => {
    resolveContractAuth.mockResolvedValue({
      method: 'jwt',
      userId: USER.id,
      user: { user: USER, nativeAppSession: true },
    });

    await post(VALID_BODY);

    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(resolveUserRateLimitPerMin).toHaveBeenCalledWith(USER);
  });

  it('keeps the hourly session limit for a plain JWT', async () => {
    await post(VALID_BODY);

    expect(checkRateLimit).toHaveBeenCalledWith(USER.id, expect.anything(), expect.anything());
    expect(resolveUserRateLimitPerMin).toHaveBeenCalledWith(USER);
  });

  it('answers a user whose tier limit resolves to 0 with a JSON 429 before any stream', async () => {
    resolveUserRateLimitPerMin.mockResolvedValue(0);

    const res = await post(VALID_BODY);

    expect(res.status).toBe(429);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('retry-after')).toBe('60');
    expect(resolveUserRateLimitPerMin).toHaveBeenCalledWith(USER);
    expect(getOrCreateSession).not.toHaveBeenCalled();
    expect(processQuest).not.toHaveBeenCalled();
  });

  it('answers a malformed session id with 404 without a lookup', async () => {
    const res = await post({ ...VALID_BODY, session_id: 'not-an-id' });

    expect(res.status).toBe(404);
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it('answers a body that fails validation with 422', async () => {
    const res = await post({ session_id: SESSION_ID, model: 'claude-opus-4-8' });

    expect(res.status).toBe(422);
    expect(resolveContractAuth).not.toHaveBeenCalled();
  });

  it('streams meta, turn, slot events and settled, then [DONE], in order', async () => {
    processQuest.mockImplementation(async (_params, _logger, { clientMessageSender }) => {
      await sendFrame(clientMessageSender, { status: 'running', replies: ['Hello'] });
      await sendFrame(clientMessageSender, { status: 'running', replies: ['Hello wor'] });
      await sendFrame(clientMessageSender, { status: 'done', replies: ['Hello world'] });
    });

    const res = await post(VALID_BODY);
    const events = parseEvents(await res.text());

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(events.at(-1)).toBe('[DONE]');
    const parsed = events.slice(0, -1).map(event => SessionTurnStreamEventSchema.parse(JSON.parse(event)));
    expect(parsed.map(event => event.type)).toEqual(['meta', 'turn', 'delta', 'delta', 'delta', 'settled']);
    expect(parsed[1]).toEqual({ type: 'turn', quest_id: QUEST_ID, session_id: SESSION_ID });
    expect(parsed.slice(2, 5).map(event => ('text' in event ? event.text : ''))).toEqual(['Hello', ' wor', 'ld']);
    expect(parsed[5]).toEqual({ type: 'settled', quest_id: QUEST_ID, status: 'done', failed: false, credits_used: 3 });
    // The web app keeps getting every frame over the websocket.
    expect(forwardSend).toHaveBeenCalledTimes(3);
    expect(invoke.fn).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          sessionId: SESSION_ID,
          message: 'hi',
          historyCount: 10,
          params: { model: 'claude-opus-4-8' },
        }),
      })
    );
    expect(quotaRelease).toHaveBeenCalledTimes(1);
  });

  it('forwards the door admission to the process running the stream', async () => {
    const model = 'fixture-cheap';
    const queuedAdmission = { model, requestsPerMinute: 10 };
    const turn = { model, webSession: true, laneModels: [model] };
    admitCheapLaneTurn.mockResolvedValue({ turn, queuedAdmission, inLane: true, capped: true });
    processQuest.mockResolvedValueOnce(undefined);

    const res = await post({ ...VALID_BODY, model });
    await res.text();

    expect(res.status).toBe(200);
    expect(processQuest).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ questId: QUEST_ID, cheapLaneAdmission: queuedAdmission }),
      expect.anything(),
      expect.anything()
    );
  });

  describe('a free try', () => {
    const MODEL = VALID_BODY.model;
    const processOptions = { grantedModelId: MODEL, cheapLane: { capped: true } };
    const cancel = vi.fn();
    const settle = vi.fn();
    const postTry = (body: Record<string, unknown> = {}, composer: Record<string, unknown> = {}) =>
      post({ ...VALID_BODY, ...body, composer: { modelTrial: true, ...composer } });
    const expectRefused = async (res: Response) => {
      expect(res.status).toBe(403);
      expect(admitModelTrial).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      admitModelTrial.mockReset();
      admitModelTrial.mockResolvedValue({ modelId: MODEL, processOptions, cancel, settle });
      processQuest.mockResolvedValue(undefined);
    });

    it('runs a plain capped turn on the grant and settles it after the answer', async () => {
      const res = await postTry(
        { max_tokens: 60_000, temperature: 1, tool_mode: 'smart' },
        {
          questId: QUEST_ID,
          tools: ['web_search'],
          agentIds: ['a'.repeat(24)],
          params: { max_tokens: 60_000 },
          historyCount: 4,
        }
      );
      await res.text();
      await Promise.all(tracked);

      expect(res.status).toBe(200);
      expect(admitModelTrial).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ user: USER, viaApiKey: false, requestedModel: MODEL, billingOrganizationId: null })
      );
      expect(invoke.options).toMatchObject({ grantedModelId: MODEL });
      const { body } = invoke.fn.mock.calls[0]![0];
      expect(body).toMatchObject({
        historyCount: 4,
        skipAutoOffers: true,
        disableUserIntegrations: true,
        params: { model: MODEL, max_tokens: 8_000 },
      });
      expect(body.params).not.toHaveProperty('temperature');
      for (const key of ['questId', 'agentIds', 'modelTrial']) expect(body).not.toHaveProperty(key);
      expect(body.tools ?? []).toEqual([]);
      expect(body.deniedTools).toEqual(expect.arrayContaining(['web_search', 'image_generation']));
      expect(processQuest.mock.calls[0]![2]).toMatchObject({ modelTrial: processOptions });
      expect(processQuest.mock.calls[0]![0]).not.toHaveProperty('modelTrial');
      expect(settle).toHaveBeenCalledExactlyOnceWith(QUEST_ID);
      expect(cancel).not.toHaveBeenCalled();
    });

    it('grants nothing to a turn that did not ask', async () => {
      await (await post({ ...VALID_BODY, composer: {} })).text();
      expect(admitModelTrial).not.toHaveBeenCalled();
      expect(processQuest.mock.calls[0]![2]).not.toHaveProperty('modelTrial');
      expect(invoke.options).not.toHaveProperty('grantedModelId');
    });

    it.each([
      ['a native app session', { nativeAppSession: true }],
      ['a session issued to a client', { sessionClientId: 'some-client' }],
    ])('refuses %s', async (_label, session) => {
      resolveContractAuth.mockResolvedValue({ method: 'jwt', userId: USER.id, user: { user: USER, ...session } });
      await expectRefused(await postTry());
    });

    it('refuses an API key', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));
      await expectRefused(await postTry());
    });

    it('refuses a new notebook and research mode', async () => {
      await expectRefused(await postTry({ session_id: undefined, new_session: true }));
      await expectRefused(await postTry({}, { researchMode: { enabled: true, configurations: [] } }));
    });

    it('passes a refusal on without running an ordinary turn', async () => {
      admitModelTrial.mockRejectedValue(new ForbiddenError('no', { errorCode: 'model_trial_unavailable' }));
      const res = await postTry();
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ errorCode: 'model_trial_unavailable' });
      expect(invoke.fn).not.toHaveBeenCalled();
      expect(quotaRelease).toHaveBeenCalledTimes(1);
    });

    it('does not take a try from a turn another gate refuses, or move it to another model', async () => {
      admitCheapLaneTurn.mockImplementation(async ({ request }: { request: { model: string } }) => {
        const inLane = request.model === 'fixture-cheap';
        return { turn: { ...request, laneModels: ['fixture-cheap'] }, inLane, capped: inLane };
      });
      vi.mocked(checkFreeTierDailySpendCap).mockRejectedValueOnce(
        new TooManyRequestsError('cap', { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE })
      );
      const res = await postTry({}, { allowModelSwitch: true });
      expect(res.status).toBe(429);
      expect(admitModelTrial).not.toHaveBeenCalled();
    });

    it('gives the try back when the turn is not dispatched', async () => {
      invoke.fn.mockRejectedValue(new BadRequestError('bad'));
      await (await postTry()).text();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(settle).not.toHaveBeenCalled();
    });

    it('settles a turn whose processing threw', async () => {
      processQuest.mockRejectedValue(new Error('boom'));
      await (await postTry()).text();
      await Promise.all(tracked);
      expect(settle).toHaveBeenCalledExactlyOnceWith(QUEST_ID);
    });
  });

  describe('at the daily cap', () => {
    const queuedAdmission = { model: 'fixture-cheap', requestsPerMinute: 10 };
    const postAtCap = (composer?: Record<string, unknown>) => {
      admitCheapLaneTurn.mockImplementation(async ({ request }: { request: { model: string } }) =>
        request.model === 'fixture-cheap'
          ? { turn: { ...request, laneModels: ['fixture-cheap'] }, queuedAdmission, inLane: true, capped: true }
          : { turn: { ...request, laneModels: ['fixture-cheap'] }, inLane: false, capped: false }
      );
      vi.mocked(checkFreeTierDailySpendCap).mockRejectedValueOnce(
        new TooManyRequestsError('cap', { errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE })
      );
      return post({ ...VALID_BODY, ...(composer ? { composer } : {}) });
    };

    it('runs an opted-in composer turn on the lane model and reports the switch', async () => {
      processQuest.mockResolvedValueOnce(undefined);
      const res = await postAtCap({ allowModelSwitch: true });
      const events = parseEvents(await res.text());

      expect(res.status).toBe(200);
      expect(SessionTurnStreamEventSchema.parse(JSON.parse(events[1]!))).toMatchObject({
        type: 'turn',
        model_switch: { from: VALID_BODY.model, to: 'fixture-cheap' },
      });
      const invoked = invoke.fn.mock.calls[0]![0] as { body: Record<string, unknown> };
      expect(invoked.body.params).toEqual({ model: 'fixture-cheap' });
      expect(invoked.body).not.toHaveProperty('allowModelSwitch');
      expect(processQuest).toHaveBeenCalledWith(
        expect.objectContaining({ cheapLaneAdmission: queuedAdmission }),
        expect.anything(),
        expect.anything()
      );
    });

    it('answers 429 without the opt-in', async () => {
      const res = await postAtCap();
      expect(res.status).toBe(429);
      expect(invoke.fn).not.toHaveBeenCalled();
    });
  });

  it('settles from the stored quest when invoke refused the turn without dispatching it', async () => {
    invoke.fn.mockResolvedValue({ id: QUEST_ID, status: 'done', type: 'error', reply: 'No credits' });
    db.findQuest.mockResolvedValue({
      status: 'done',
      type: 'error',
      reply: 'No credits',
      errorCode: 'insufficient_credits',
    });

    const res = await post(VALID_BODY);
    const events = parseEvents(await res.text())
      .slice(0, -1)
      .map(event => SessionTurnStreamEventSchema.parse(JSON.parse(event)));

    expect(processQuest).not.toHaveBeenCalled();
    expect(db.findQuest).toHaveBeenCalledTimes(1);
    expect(events[1]).toEqual({
      type: 'turn',
      quest_id: QUEST_ID,
      session_id: SESSION_ID,
      refusal: { message: 'No credits', error_code: 'insufficient_credits' },
    });
    expect(events.at(-1)).toEqual({
      type: 'settled',
      quest_id: QUEST_ID,
      status: 'done',
      failed: true,
      error_code: 'insufficient_credits',
    });
  });

  it('reports an unclassified refusal in the first turn event', async () => {
    invoke.fn.mockResolvedValue({ id: QUEST_ID, status: 'done', type: 'error', reply: 'Model not available' });
    db.findQuest.mockResolvedValue({ status: 'done', type: 'error', reply: 'Model not available' });

    const res = await post(VALID_BODY);
    const events = parseEvents(await res.text());
    expect(SessionTurnStreamEventSchema.parse(JSON.parse(events[1]!))).toEqual({
      type: 'turn',
      quest_id: QUEST_ID,
      session_id: SESSION_ID,
      refusal: { message: 'Model not available' },
    });
    expect(processQuest).not.toHaveBeenCalled();
  });

  it.each([
    { capabilities: {}, viaKey: false, tools: [] },
    { capabilities: { desktop_shell: true }, viaKey: false, tools: ['desktop_shell'] },
    {
      capabilities: { desktop_shell: true, desktop_directory: true },
      viaKey: false,
      tools: ['desktop_shell', 'request_directory'],
    },
    { capabilities: { desktop_shell: true, desktop_directory: true }, viaKey: true, tools: [] },
  ])(
    'offers desktop tools $tools for capabilities $capabilities and API key $viaKey',
    async ({ capabilities, viaKey, tools }) => {
      processQuest.mockResolvedValueOnce(undefined);
      if (viaKey) {
        db.findUser.mockResolvedValue({ id: USER.id });
        resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));
      }
      const res = await post({ ...VALID_BODY, ...capabilities });
      await res.text();

      expect(res.status).toBe(200);
      const options = processQuest.mock.calls[0][2];
      const desktopTools = (options.desktopTools ?? []) as Array<
        (getSignal: () => undefined) => { toolSchema: { name: string } }
      >;
      expect(desktopTools.map(create => create(() => undefined).toolSchema.name)).toEqual(tools);
    }
  );

  describe('composer options', () => {
    const COMPOSER = {
      questId: QUEST_ID,
      historyCount: CLIENT_UNLIMITED_HISTORY_VALUE,
      messageOnlyFileIds: ['file-9'],
      enableMementos: true,
      tools: ['web_search'],
      timezone: 'Asia/Manila',
      projectId: 'project-1',
      params: { temperature: 0.4 },
    };

    it('carries the web composer fields into the invoke body and the session lookup for a signed-in caller', async () => {
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post({ ...VALID_BODY, composer: COMPOSER });
      await res.text();

      expect(res.status).toBe(200);
      const { body } = invoke.fn.mock.calls[0][0] as InvokeArgs;
      expect(body).toMatchObject({
        questId: QUEST_ID,
        historyCount: CLIENT_UNLIMITED_HISTORY_VALUE,
        enableMementos: true,
        tools: ['web_search'],
        timezone: 'Asia/Manila',
        projectId: 'project-1',
        params: { model: 'claude-opus-4-8', temperature: 0.4 },
      });
      expect(body).not.toHaveProperty('messageOnlyFileIds');
      expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ messageOnlyFileIds: ['file-9'] }));
    });

    it('accepts a workbench over the public 100-file cap and uses it for the invoke body and the lookup', async () => {
      processQuest.mockResolvedValueOnce(undefined);
      const fabFileIds = Array.from({ length: 150 }, (_, index) => `fab-${index}`);

      const res = await post({ ...VALID_BODY, fab_file_ids: ['ignored'], composer: { fabFileIds } });
      await res.text();

      expect(res.status).toBe(200);
      expect((invoke.fn.mock.calls[0][0] as InvokeArgs).body.fabFileIds).toEqual(fabFileIds);
      expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ fabFileIds }));
    });

    it('still caps the public fab_file_ids at 100', async () => {
      const res = await post({
        ...VALID_BODY,
        fab_file_ids: Array.from({ length: 101 }, (_, index) => `fab-${index}`),
      });

      expect(res.status).toBe(422);
    });

    it('keeps the request model and top-level params over the composer params', async () => {
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post({
        ...VALID_BODY,
        temperature: 1,
        composer: { params: { temperature: 0.4, model: 'other-model', top_p: 0.5 } },
      });
      await res.text();

      const { body } = invoke.fn.mock.calls[0][0] as InvokeArgs;
      expect(body.params).toEqual({ model: 'claude-opus-4-8', temperature: 1, top_p: 0.5 });
    });

    it('records the chat attempt for a composer turn only', async () => {
      processQuest.mockResolvedValue(undefined);

      await (await post(VALID_BODY)).text();
      expect(recordRequestFeatureAttempt).not.toHaveBeenCalled();

      await (await post({ ...VALID_BODY, composer: {} })).text();
      expect(recordRequestFeatureAttempt).toHaveBeenCalledWith(expect.objectContaining({ user: USER }), {
        feature: 'chat',
        operationId: QUEST_ID,
        outcomeSource: 'quest',
      });
    });

    it('counts a succeeded turn under its client, leaving a composer turn to its attempt', async () => {
      await (await post({ ...VALID_BODY, composer: {} })).text();
      expect(recordCompletionUsed).not.toHaveBeenCalled();

      await (await post(VALID_BODY)).text();
      expect(invoke.fn).toHaveBeenLastCalledWith(expect.objectContaining({ client: 'web' }));
      db.findUser.mockResolvedValue({ ...USER });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));
      await (await post(VALID_BODY)).text();
      expect(recordCompletionUsed.mock.calls.map(([input]) => input)).toEqual([
        { userId: USER.id, client: 'web' },
        { userId: USER.id, client: 'api' },
      ]);
    });

    it.each([
      ['failed', { status: 'done', type: 'error', replies: ['no'] }],
      ['stopped', { status: 'stopped', replies: ['par'] }],
    ])('does not count a %s turn', async (_name, quest) => {
      db.findQuest.mockResolvedValue(quest);
      await (await post(VALID_BODY)).text();
      expect(recordCompletionUsed).not.toHaveBeenCalled();
    });

    it('refuses an API key that sends composer options with a JSON 403 before anything runs', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

      const res = await post({ ...VALID_BODY, composer: COMPOSER });

      expect(res.status).toBe(403);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(getOrCreateSession).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it('does not record a chat attempt for the refused API key', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

      await post({ ...VALID_BODY, composer: COMPOSER });

      expect(recordRequestFeatureAttempt).not.toHaveBeenCalled();
    });

    it('refuses an API key with 403 even when its composer object is malformed', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

      const res = await post({ ...VALID_BODY, composer: { enableMementos: 'yes' } });

      expect(res.status).toBe(403);
      expect(getOrCreateSession).not.toHaveBeenCalled();
    });

    it('answers a malformed composer object from a signed-in caller with 422 before any session lookup', async () => {
      const res = await post({ ...VALID_BODY, composer: { enableMementos: 'yes' } });

      expect(res.status).toBe(422);
      expect(getOrCreateSession).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it.each([null, [], 'text'])('answers a non-object composer (%j) with 422', async composer => {
      const res = await post({ ...VALID_BODY, composer });

      expect(res.status).toBe(422);
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'public attachments', composer: { enableMementos: false }, messageFileIds: ['public-1'] },
      { label: 'composer attachments', composer: { messageFileIds: ['composer-1'] }, messageFileIds: ['composer-1'] },
      { label: 'an explicitly empty composer list', composer: { messageFileIds: [] }, messageFileIds: [] },
    ])('uses $label for both the invoke body and lookup', async ({ composer, messageFileIds }) => {
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post({ ...VALID_BODY, message_file_ids: ['public-1'], composer });
      await res.text();

      expect(res.status).toBe(200);
      expect((invoke.fn.mock.calls[0][0] as InvokeArgs).body.messageFileIds).toEqual(messageFileIds);
      expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ messageFileIds }));
    });

    it('still refuses the reserved unlimited mark on the public history_count', async () => {
      const res = await post({ ...VALID_BODY, history_count: CLIENT_UNLIMITED_HISTORY_VALUE });

      expect(res.status).toBe(422);
    });
  });

  it('keeps the turn running when the client disconnects', async () => {
    let finish: () => void = () => {};
    let sender: ClientFrameSender | undefined;
    let options: object | undefined;
    const started = new Promise<void>(resolveStarted => {
      processQuest.mockImplementation(async (_params, _logger, opts) => {
        options = opts;
        sender = opts.clientMessageSender;
        resolveStarted();
        await new Promise<void>(resolve => {
          finish = resolve;
        });
      });
    });

    const res = await post(VALID_BODY);
    await started;
    const closed = serverClosed;
    await res.body?.cancel();
    await closed;

    // After the close: the frame still reaches the websocket and the route's write is a no-op.
    await sendFrame(sender!, { status: 'running', replies: ['still going'] });
    finish();
    await Promise.all(tracked);

    // Only the frame sender is handed over: nothing ties the run to the request.
    expect(Object.keys(options ?? {})).toEqual(['clientMessageSender']);
    expect(forwardSend).toHaveBeenCalledTimes(1);
    expect(db.findQuest).toHaveBeenCalled();
    expect(handleQuestProcessingFailure).not.toHaveBeenCalled();
    expect(quotaRelease).toHaveBeenCalledTimes(1);
  });

  it('settles the quest and still closes the stream when processing throws', async () => {
    const failure = new Error('boom');
    processQuest.mockRejectedValue(failure);
    db.findQuest.mockResolvedValue({ status: 'stopped', replies: ['Something went wrong'] });

    const res = await post(VALID_BODY);
    const events = parseEvents(await res.text());

    expect(handleQuestProcessingFailure).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ questId: QUEST_ID, surface: 'session-turns' })
    );
    expect(JSON.parse(events.at(-2)!)).toEqual({
      type: 'settled',
      quest_id: QUEST_ID,
      status: 'stopped',
      failed: true,
    });
    expect(events.at(-1)).toBe('[DONE]');
  });

  it('settles once, from the saved quest, when a stale stopped frame arrives before the final text', async () => {
    // Until processing returns, the stored quest is the stopped reload frozen at the last heartbeat.
    let finalTextSaved = false;
    db.findQuest.mockImplementation(async () =>
      finalTextSaved
        ? { status: 'stopped', replies: ['Hello world, stopped'], creditsUsed: 2 }
        : { status: 'stopped', replies: ['Hello'] }
    );
    processQuest.mockImplementation(async (_params, _logger, { clientMessageSender }) => {
      await sendFrame(clientMessageSender, { status: 'running', replies: ['Hello wor'] });
      // The cancellation watcher's frame, sent from that frozen reload.
      await sendFrame(clientMessageSender, { status: 'stopped', replies: ['Hello'] });
      await new Promise(resolve => setTimeout(resolve, 20));
      finalTextSaved = true;
      await sendFrame(clientMessageSender, { status: 'stopped', replies: ['Hello world, stopped'] });
    });

    const res = await post(VALID_BODY);
    const events = parseEvents(await res.text())
      .slice(0, -1)
      .map(event => SessionTurnStreamEventSchema.parse(JSON.parse(event)));

    expect(replyText(events)).toBe('Hello world, stopped');
    expect(events.filter(event => event.type === 'settled')).toHaveLength(1);
    expect(events.at(-1)).toEqual({
      type: 'settled',
      quest_id: QUEST_ID,
      status: 'stopped',
      failed: true,
      credits_used: 2,
    });
  });

  it('runs an API-key turn as the key owner with the admin role withheld', async () => {
    db.findUser.mockResolvedValue({ id: USER.id, isAdmin: true });
    resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES]));

    const res = await post({ ...VALID_BODY, message_file_ids: ['m1'] });
    await res.text();

    expect(res.status).toBe(200);
    const sessionArgs = getOrCreateSession.mock.calls[0][0];
    expect(sessionArgs.user.isAdmin).toBe(false);
    // An API-key turn keeps its message files per-run, out of the session.
    expect(sessionArgs).not.toHaveProperty('messageFileIds');
    expect(invoke.fn).toHaveBeenCalledWith(
      expect.objectContaining({ authOrigin: 'apiKey', apiKeyId: 'key-1', adminRoleWithheld: true })
    );
  });

  it('resolves the billing organization against a request that still carries the transport and the caller', async () => {
    const res = await post({ ...VALID_BODY, organization_id: 'c'.repeat(24) });
    await res.text();

    expect(res.status).toBe(200);
    const [billingReq, requestedOrgId] = vi.mocked(resolveRequestBillingOrgId).mock.calls[0];
    expect(requestedOrgId).toBe('c'.repeat(24));
    expect(billingReq).toMatchObject({
      user: USER,
      url: '/api/v1/turns',
      headers: expect.objectContaining({ authorization: 'Bearer token' }),
    });
  });

  it('answers an API key whose owner no longer exists with a JSON 401', async () => {
    db.findUser.mockResolvedValue(null);
    resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

    const res = await post(VALID_BODY);

    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });

  it('withholds file inputs and file-reading tools from a key without files:read', async () => {
    db.findUser.mockResolvedValue({ id: USER.id });
    resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

    const res = await post({ ...VALID_BODY, fab_file_ids: ['f1'] });
    await res.text();

    expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ fabFileIds: [] }));
    const [{ body, fileInputsAllowed }] = invoke.fn.mock.calls[0];
    expect(fileInputsAllowed).toBe(false);
    expect(body.deniedTools).toEqual(expect.arrayContaining([...FILE_READ_TOOL_NAMES]));
  });

  it('keeps file inputs and file-reading tools for a key holding files:read', async () => {
    db.findUser.mockResolvedValue({ id: USER.id });
    resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_FILES]));

    const res = await post({ ...VALID_BODY, fab_file_ids: ['f1'] });
    await res.text();

    expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ fabFileIds: ['f1'] }));
    const [{ body, fileInputsAllowed }] = invoke.fn.mock.calls[0];
    expect(fileInputsAllowed).toBe(true);
    for (const tool of FILE_READ_TOOL_NAMES) expect(body.deniedTools ?? []).not.toContain(tool);
  });

  it('keeps every file input and tool for a signed-in caller', async () => {
    const res = await post({ ...VALID_BODY, fab_file_ids: ['f1'] });
    await res.text();

    expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ fabFileIds: ['f1'] }));
    const [{ body, fileInputsAllowed }] = invoke.fn.mock.calls[0];
    expect(fileInputsAllowed).toBe(true);
    expect(body).not.toHaveProperty('deniedTools');
  });

  it.each([
    ['defaults an API key to all', true, undefined, 'all'],
    ['carries an API key followed', true, 'followed', 'followed'],
    ['leaves a signed-in caller unset', false, 'all', undefined],
  ] as const)('public lake scope: %s', async (_, viaKey, requested, expected) => {
    db.findUser.mockResolvedValue({ id: USER.id });
    if (viaKey) resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

    const res = await post({ ...VALID_BODY, ...(requested ? { public_lakes: requested } : {}) });
    await res.text();

    expect(invoke.fn.mock.calls[0][0].publicLakeScope).toBe(expected);
  });

  it('answers a body over the 25 MB limit with a JSON 413 before the handler runs', async () => {
    const res = await post({ ...VALID_BODY, message: 'x'.repeat(26 * 1024 * 1024) });

    expect(res.status).toBe(413);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(resolveContractAuth).not.toHaveBeenCalled();
  });

  it('sends the daily allowance headers on an accepted turn', async () => {
    vi.mocked(checkFreeTierDailySpendCap).mockResolvedValueOnce({
      limitCredits: 2500,
      remainingCredits: 640,
      resetAt: new Date('2026-11-25T00:00:00.000Z'),
    });

    const res = await post(VALID_BODY);
    await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('x-daily-credits-limit')).toBe('2500');
    expect(res.headers.get('x-daily-credits-remaining')).toBe('640');
    expect(res.headers.get('x-daily-credits-reset')).toBe(String(Date.parse('2026-11-25T00:00:00.000Z') / 1000));
  });

  it('sends the refusal headers on a daily cap 429', async () => {
    vi.mocked(checkFreeTierDailySpendCap).mockRejectedValueOnce(
      new TooManyRequestsError('Daily free usage limit reached.', {
        errorCode: DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
        retryAfter: 3600,
        rateLimitHeaders: { 'X-Daily-Credits-Limit': 2500, 'X-Daily-Credits-Remaining': 0 },
      })
    );

    const res = await post(VALID_BODY);

    expect(res.status).toBe(429);
    expect(res.headers.get('x-daily-credits-remaining')).toBe('0');
    expect(await res.json()).not.toHaveProperty('rateLimitHeaders');
  });

  it('sends no allowance headers when the cap does not apply', async () => {
    const res = await post(VALID_BODY);
    await res.text();

    expect(res.headers.get('x-daily-credits-remaining')).toBeNull();
  });

  it('answers another verb with 405', async () => {
    const res = await fetch(`${baseUrl}/api/v1/turns`, { method: 'GET' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });

  describe('project_id', () => {
    const PROJECT_ID = 'e'.repeat(24);

    it('admits a project the caller can read and runs the turn in it', async () => {
      projects.shareable.findAccessibleById.mockResolvedValue({ id: PROJECT_ID });
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post({ ...VALID_BODY, project_id: PROJECT_ID });
      await res.text();

      expect(res.status).toBe(200);
      expect(projects.shareable.findAccessibleById).toHaveBeenCalledWith(USER, PROJECT_ID);
      const { body } = invoke.fn.mock.calls[0][0] as InvokeArgs;
      expect(body).toMatchObject({ projectId: PROJECT_ID });
    });

    it('lets project_id win over a composer projectId, so the checked project is the one used', async () => {
      projects.shareable.findAccessibleById.mockResolvedValue({ id: PROJECT_ID });
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post({ ...VALID_BODY, project_id: PROJECT_ID, composer: { projectId: 'f'.repeat(24) } });
      await res.text();

      const { body } = invoke.fn.mock.calls[0][0] as InvokeArgs;
      expect(body).toMatchObject({ projectId: PROJECT_ID });
    });

    it.each([
      ['the caller cannot read', null],
      ['was deleted', { id: PROJECT_ID, deletedAt: new Date() }],
    ])('answers a project %s with a JSON 404 before any turn or notebook', async (_case, project) => {
      projects.shareable.findAccessibleById.mockResolvedValue(project);

      const res = await post({ new_session: true, message: 'hi', model: 'claude-opus-4-8', project_id: PROJECT_ID });

      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toMatchObject({ error: expect.any(String), errorCode: PROJECT_NOT_FOUND_ERROR_CODE });
      expect(createSession).not.toHaveBeenCalled();
      expect(getOrCreateSession).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it('answers a project id that does not exist with the same 404', async () => {
      // findAccessibleById returns null for a malformed id without a query, as for an unknown one.
      projects.shareable.findAccessibleById.mockResolvedValue(null);

      const res = await post({ ...VALID_BODY, project_id: 'not-a-project' });

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ errorCode: PROJECT_NOT_FOUND_ERROR_CODE });
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it('refuses a project from an API key without projects:read with a JSON 403 before any lookup', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

      const res = await post({ ...VALID_BODY, project_id: PROJECT_ID });

      expect(res.status).toBe(403);
      expect(projects.shareable.findAccessibleById).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it('refuses a project from an API key without files:read, which could not load its context', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_PROJECTS]));

      const res = await post({ ...VALID_BODY, project_id: PROJECT_ID });

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining('files:read') });
      expect(projects.shareable.findAccessibleById).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    });

    it('admits a project from an API key holding projects:read and files:read', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(
        apiKeyAuth([ApiKeyScope.AI_CHAT, ApiKeyScope.READ_PROJECTS, ApiKeyScope.READ_FILES])
      );
      projects.shareable.findAccessibleById.mockResolvedValue({ id: PROJECT_ID });
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post({ ...VALID_BODY, project_id: PROJECT_ID });
      await res.text();

      expect(res.status).toBe(200);
      const { body } = invoke.fn.mock.calls[0][0] as InvokeArgs;
      expect(body).toMatchObject({ projectId: PROJECT_ID });
    });

    it('sends no project and looks none up for a turn without project_id', async () => {
      processQuest.mockResolvedValueOnce(undefined);

      const res = await post(VALID_BODY);
      await res.text();

      expect(res.status).toBe(200);
      expect(projects.shareable.findAccessibleById).not.toHaveBeenCalled();
      const { body } = invoke.fn.mock.calls[0][0] as InvokeArgs;
      expect(body).not.toHaveProperty('projectId');
    });
  });

  describe('session selection', () => {
    it.each([
      ['both', { new_session: true }],
      ['neither', { session_id: undefined }],
    ])('answers %s of session_id and new_session with 422 before authenticating', async (_label, override) => {
      const res = await post({ ...VALID_BODY, ...override });

      expect(res.status).toBe(422);
      expect(resolveContractAuth).not.toHaveBeenCalled();
      expect(createSession).not.toHaveBeenCalled();
    });

    it('asks the contract auth to admit MCP keys and native app sessions', async () => {
      const res = await post(VALID_BODY);
      await res.text();

      expect(resolveContractAuth).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        allowMcpKeys: true,
        allowNativeAppSession: true,
      });
    });

    describe.each([
      ['a JWT', () => ({ method: 'jwt', userId: USER.id, user: { user: USER } })],
      ['an ai:chat key', () => apiKeyAuth([ApiKeyScope.AI_CHAT])],
      ['an ai:generate key', () => apiKeyAuth([ApiKeyScope.AI_GENERATE])],
    ])('%s', (_label, auth) => {
      beforeEach(() => {
        db.findUser.mockResolvedValue({ id: USER.id });
        resolveContractAuth.mockResolvedValue(auth());
      });

      it('adds a turn to the named session without creating a notebook', async () => {
        const res = await post(VALID_BODY);
        await res.text();

        expect(res.status).toBe(200);
        expect(createSession).not.toHaveBeenCalled();
        expect(invoke.fn.mock.calls[0][0].body.sessionId).toBe(SESSION_ID);
        expect(getOrCreateSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: SESSION_ID }));
      });

      it('opens a placeholder-named notebook for new_session and leaves the web reopen cursor alone', async () => {
        getOrCreateSession.mockResolvedValue({
          session: { id: NEW_SESSION_ID },
          sessionId: NEW_SESSION_ID,
          asyncPromises: [],
        });
        const res = await post({ ...VALID_BODY, session_id: undefined, new_session: true });
        const events = parseEvents(await res.text())
          .slice(0, -1)
          .map(event => JSON.parse(event));

        expect(res.status).toBe(200);
        const [, input] = createSession.mock.calls[0];
        expect(input.name).toMatch(/^(API chat|New chat) - \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
        expect(input.autoNamePlaceholder).toBe(input.name);
        expect(invoke.fn.mock.calls[0][0].body.sessionId).toBe(NEW_SESSION_ID);
        expect(events.find(event => event.type === 'turn').session_id).toBe(NEW_SESSION_ID);
        expect(db.updateUser).not.toHaveBeenCalled();
      });
    });

    it('points the web reopen cursor at the session for a signed-in turn on a named session', async () => {
      const res = await post(VALID_BODY);
      await res.text();

      expect(db.updateUser).toHaveBeenCalledWith({ id: USER.id, lastNotebookId: SESSION_ID });
    });

    it('removes the new notebook when invoke rejects the turn', async () => {
      invoke.fn.mockRejectedValue(new BadRequestError('Unknown model'));

      const res = await post({ ...VALID_BODY, session_id: undefined, new_session: true });

      expect(res.status).toBe(400);
      expect(sessions.delete).toHaveBeenCalledWith(NEW_SESSION_ID);
      expect(quotaRelease).toHaveBeenCalledTimes(1);
    });

    it('answers with the original error when removing the new notebook fails too', async () => {
      invoke.fn.mockRejectedValue(new BadRequestError('Unknown model'));
      sessions.delete.mockRejectedValue(new Error('db down'));

      const res = await post({ ...VALID_BODY, session_id: undefined, new_session: true });

      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('Unknown model');
    });

    it('does not remove a named session when invoke rejects the turn', async () => {
      invoke.fn.mockRejectedValue(new BadRequestError('Unknown model'));

      await post(VALID_BODY);

      expect(sessions.delete).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the daily free cap',
        () => vi.mocked(checkFreeTierDailySpendCap).mockRejectedValueOnce(new TooManyRequestsError('cap')),
      ],
      ['the key monthly cap', () => assertKeyMonthlySpendWithinCap.mockRejectedValueOnce(new ForbiddenError('cap'))],
    ])('creates no notebook when %s refuses a new_session turn', async (_label, refuse) => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));
      refuse();

      const res = await post({ ...VALID_BODY, session_id: undefined, new_session: true });

      expect([403, 429]).toContain(res.status);
      expect(createSession).not.toHaveBeenCalled();
      expect(invoke.fn).not.toHaveBeenCalled();
    });
  });

  describe('key monthly spend cap', () => {
    it('checks the cap of the key making the turn', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

      const res = await post(VALID_BODY);
      await res.text();

      expect(assertKeyMonthlySpendWithinCap).toHaveBeenCalledWith('key-1', expect.anything());
    });
  });

  describe('billing', () => {
    it('bills the resolved organization, and nobody when it resolves to none', async () => {
      vi.mocked(resolveRequestBillingOrgId).mockResolvedValueOnce('c'.repeat(24));
      await (await post(VALID_BODY)).text();
      await (await post(VALID_BODY)).text();

      expect(invoke.fn.mock.calls[0][0].body.organizationId).toBe('c'.repeat(24));
      expect(invoke.fn.mock.calls[1][0].body.organizationId).toBeNull();
    });
  });

  describe('tool_mode and skip_auto_offers', () => {
    const SEARCH = 'search the web for the latest news about the moon landing';

    it('runs fast with no tools and the optional capabilities off', async () => {
      await (await post({ ...VALID_BODY, tool_mode: 'fast' })).text();

      expect(invoke.fn.mock.calls[0][0].body).toMatchObject({
        toolMode: 'fast',
        tools: [],
        enableMementos: false,
        enableAgents: false,
        enableArtifacts: false,
      });
    });

    it('offers the recommended tools in smart mode, as /api/chat does', async () => {
      const recommended = recommendTools(SEARCH).map(recommendation => recommendation.tool);
      expect(recommended.length).toBeGreaterThan(0);

      await (await post({ ...VALID_BODY, message: SEARCH, tool_mode: 'smart' })).text();

      expect(invoke.fn.mock.calls[0][0].body).toMatchObject({
        toolMode: 'smart',
        tools: recommended,
        enableMementos: false,
        enableAgents: false,
        enableArtifacts: false,
      });
    });

    it('omits tools in smart mode when none are recommended', async () => {
      await (await post({ ...VALID_BODY, message: 'hello', tool_mode: 'smart' })).text();

      const { body } = invoke.fn.mock.calls[0][0];
      expect(body.toolMode).toBe('smart');
      expect(body).not.toHaveProperty('tools');
    });

    it('leaves the tool fields out when tool_mode is unset for a signed-in caller', async () => {
      await (await post(VALID_BODY)).text();

      const { body } = invoke.fn.mock.calls[0][0];
      for (const key of ['toolMode', 'tools', 'enableMementos', 'enableAgents', 'enableArtifacts', 'skipAutoOffers']) {
        expect(body).not.toHaveProperty(key);
      }
    });

    it('passes skip_auto_offers through', async () => {
      await (await post({ ...VALID_BODY, skip_auto_offers: true })).text();

      expect(invoke.fn.mock.calls[0][0].body.skipAutoOffers).toBe(true);
    });

    it('lets top-level tool_mode and skip_auto_offers win over the composer fields', async () => {
      await (
        await post({
          ...VALID_BODY,
          tool_mode: 'fast',
          skip_auto_offers: true,
          composer: { tools: ['web_search'], enableMementos: true, enableAgents: true, skipAutoOffers: false },
        })
      ).text();

      expect(invoke.fn.mock.calls[0][0].body).toMatchObject({
        tools: [],
        enableMementos: false,
        enableAgents: false,
        skipAutoOffers: true,
      });
    });

    it('offers no desktop tools to a fast turn', async () => {
      processQuest.mockResolvedValueOnce(undefined);

      await (await post({ ...VALID_BODY, tool_mode: 'fast', desktop_shell: true, desktop_directory: true })).text();

      expect(processQuest.mock.calls[0][2].desktopTools).toBeUndefined();
    });
  });

  describe('MCP keys', () => {
    const ORG_ID = 'e'.repeat(24);
    const MCP_KEYS = [
      ['a personal MCP key', {}],
      ['an org-billed MCP key', { billingOwnerType: CreditHolderType.Organization, organizationId: ORG_ID }],
    ] as const;

    function mcpAuth(scopes: ApiKeyScope[], billing: object) {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue({
        method: 'apiKey',
        apiKeyInfo: { keyId: 'key-1', userId: USER.id, scopes, explicitScopeOnly: true, ...billing },
      });
    }

    describe.each(MCP_KEYS)('%s', (_label, billing) => {
      it('runs tools-off by default with the shared denied tools, no auto offers and no user integrations', async () => {
        mcpAuth([ApiKeyScope.AI_CHAT], billing);

        const res = await post(VALID_BODY);
        await res.text();

        expect(res.status).toBe(200);
        const { body } = invoke.fn.mock.calls[0][0];
        expect(body).toMatchObject({
          toolMode: 'fast',
          tools: [],
          skipAutoOffers: true,
          disableUserIntegrations: true,
        });
        expect(body.deniedTools).toEqual(
          expect.arrayContaining([
            ...HOSTED_MCP_DENIED_TOOL_NAMES,
            ...MEDIA_GENERATION_TOOL_NAMES,
            ...B4MLLMToolsList,
            ...premiumLlmToolNames,
          ])
        );
        expect(db.updateUser).not.toHaveBeenCalled();
      });

      it('keeps forced tools available in smart mode and frees media tools for ai:generate', async () => {
        mcpAuth([ApiKeyScope.AI_CHAT, ApiKeyScope.AI_GENERATE, ApiKeyScope.READ_FILES], billing);

        await (await post({ ...VALID_BODY, tool_mode: 'smart' })).text();

        const { body } = invoke.fn.mock.calls[0][0];
        expect(body).toMatchObject({ toolMode: 'smart', skipAutoOffers: true, disableUserIntegrations: true });
        expect(body.deniedTools).toEqual(expect.arrayContaining([...HOSTED_MCP_DENIED_TOOL_NAMES]));
        expect(body.deniedTools).not.toEqual(expect.arrayContaining([...B4MLLMToolsList]));
        for (const tool of MEDIA_GENERATION_TOOL_NAMES) expect(body.deniedTools).not.toContain(tool);
      });

      it('refuses a notebook it does not own with notebook_not_owned before anything is created', async () => {
        mcpAuth([ApiKeyScope.AI_CHAT], billing);
        sessions.findById.mockResolvedValue({ id: SESSION_ID, userId: 'someone-else' });

        const res = await post(VALID_BODY);

        expect(res.status).toBe(403);
        expect((await res.json()).errorCode).toBe('notebook_not_owned');
        expect(sessions.findById).toHaveBeenCalledWith(SESSION_ID);
        expect(invoke.fn).not.toHaveBeenCalled();
        expect(createSession).not.toHaveBeenCalled();
        expect(quotaRelease).toHaveBeenCalledTimes(1);
      });

      it('refuses a missing notebook the same way', async () => {
        mcpAuth([ApiKeyScope.AI_CHAT], billing);
        sessions.findById.mockResolvedValue(null);

        const res = await post(VALID_BODY);

        expect(res.status).toBe(403);
        expect(invoke.fn).not.toHaveBeenCalled();
      });

      it('starts a new notebook with new_session under the same policy', async () => {
        mcpAuth([ApiKeyScope.AI_CHAT], billing);

        const res = await post({ ...VALID_BODY, session_id: undefined, new_session: true });
        await res.text();

        expect(res.status).toBe(200);
        expect(sessions.findById).not.toHaveBeenCalled();
        expect(createSession).toHaveBeenCalledTimes(1);
        expect(invoke.fn.mock.calls[0][0].body).toMatchObject({ skipAutoOffers: true, disableUserIntegrations: true });
      });
    });

    it('does not apply the MCP policy to an ordinary key', async () => {
      db.findUser.mockResolvedValue({ id: USER.id });
      resolveContractAuth.mockResolvedValue(apiKeyAuth([ApiKeyScope.AI_CHAT]));

      await (await post(VALID_BODY)).text();

      const { body } = invoke.fn.mock.calls[0][0];
      expect(sessions.findById).not.toHaveBeenCalled();
      for (const key of ['skipAutoOffers', 'disableUserIntegrations', 'toolMode', 'tools']) {
        expect(body).not.toHaveProperty(key);
      }
    });
  });
});
