// @vitest-environment node
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import { INCLUDE_TEMPORARY_SESSIONS_OPTION } from '@bike4mind/common';
import { Session, User } from '@bike4mind/database';
import type { IUserDocument } from '@bike4mind/database';
import defineAbilitiesFor from '@bike4mind/server-utils/auth/ability';
import { __resetResolvedPromptCache } from '@bike4mind/server-utils/utils/sessionSystemPromptResolver';

/**
 * POST /api/ai/llm with a real session from Mongo. llm.integration.test.ts mocks the session
 * manager and the authored-prompt check, so a change in what getOrCreateSession hands back (a
 * plain object instead of a hydrated document, a renamed field) would slip past it. Here only the
 * LLM and queue boundaries are stubbed; the session lookup, the identity-prompt skip
 * (sessionWillInjectAuthoredPrompt) and redactSessionForClient all run for real.
 */

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const { mockInvoke, mockLoadIdentityPrompts } = vi.hoisted(() => ({
  mockInvoke: vi.fn(),
  mockLoadIdentityPrompts: vi.fn(),
}));

// Auth, scope and rate-limit middleware are covered by llm.integration.test.ts; skip the chain
// and call the route body directly.
vi.mock('@server/middlewares/baseApi', () => {
  const chain = {
    use: () => chain,
    post: (handler: (...a: unknown[]) => unknown) => handler,
  };
  return { baseApi: () => chain };
});

vi.mock('@bike4mind/services/llm/ChatCompletionInvoke', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  ChatCompletionInvoke: class {
    invoke = (...a: unknown[]) => mockInvoke(...a);
  },
}));
vi.mock('@bike4mind/utils/queue', () => ({ SQSService: class {} }));
// Creating a session pushes session.created over the deployed websocket (no Resource in a test) and
// writes its analytics event in a transaction, which this standalone mongod cannot run.
vi.mock('../../../../../../packages/server-utils/src/managers/sessionSideEffects', async orig => ({
  ...(await orig<object>()),
  notifySessionCreated: vi.fn().mockResolvedValue(undefined),
  logSessionCreatedEvent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/server-utils/utils/chatCompletionDefaults', () => ({
  getDefaultChatCompletionOptions: () => ({}),
  getSharedTokenizer: () => ({}),
}));
vi.mock('@server/utils/dispatchQuest', () => ({ dispatchQuest: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({ getFilesStorage: () => ({}) }));

// Only the identity loader is stubbed, so its call is the observable for the skip. The rest of the
// module stays real: sessionWillInjectAuthoredPrompt resolves a systemPromptId through it.
vi.mock('@bike4mind/server-utils/utils/systemPrompts/loader', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  loadBaseIdentitySystemPromptMessages: (...a: unknown[]) => mockLoadIdentityPrompts(...a),
}));

import handler from '../llm';

const IDENTITY_MESSAGE = { role: 'system', content: 'identity-sentinel' };

type JsonResponse = { quest: unknown; session: Record<string, unknown> };

let mongoServer: MongoMemoryServer;
let owner: IUserDocument;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
  owner = (await User.create({
    name: 'owner',
    username: 'llm-route-owner',
    email: 'llm-route-owner@example.com',
  })) as unknown as IUserDocument;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(() => {
  vi.clearAllMocks();
  __resetResolvedPromptCache();
  mockInvoke.mockResolvedValue({ id: 'quest-1', status: 'pending' });
  mockLoadIdentityPrompts.mockResolvedValue([IDENTITY_MESSAGE]);
});

const createSession = (fields: Record<string, unknown> = {}) =>
  Session.create({ firstCreated: new Date(), lastUpdated: new Date(), userId: owner.id, name: 'nb', ...fields });

/** Calls the route and returns the JSON body as it would cross the wire. */
const post = async (sessionId: string | undefined, extraBody: Record<string, unknown> = {}): Promise<JsonResponse> => {
  const json = vi.fn((payload: unknown) => payload);
  const status = vi.fn(() => ({ json }));
  const req = {
    user: owner,
    ability: defineAbilitiesFor(owner),
    headers: {},
    body: {
      sessionId,
      message: 'Hello there',
      historyCount: 10,
      fabFileIds: [],
      params: { model: 'gpt-4o' },
      ...extraBody,
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
  await (handler as unknown as (req: unknown, res: unknown) => Promise<unknown>)(req, {
    json,
    status,
    setHeader: vi.fn(),
  });

  expect(status).not.toHaveBeenCalled();
  expect(json).toHaveBeenCalledTimes(1);
  return JSON.parse(JSON.stringify(json.mock.calls[0][0])) as JsonResponse;
};

const invokedContextMessages = (): unknown => {
  const [{ body }] = mockInvoke.mock.calls[0] as [{ body: { extraContextMessages?: unknown } }];
  return body.extraContextMessages;
};

describe('POST /api/ai/llm with a real session (Mongo)', () => {
  it('prepends the identity prompt for a session with no authored prompt', async () => {
    const session = await createSession();

    const response = await post(session.id);

    expect(mockLoadIdentityPrompts).toHaveBeenCalledTimes(1);
    expect(invokedContextMessages()).toEqual([IDENTITY_MESSAGE]);
    expect(response.session).toMatchObject({ id: session.id, name: 'nb' });
  });

  it('skips the identity prompt for a session with authored systemPromptText', async () => {
    const session = await createSession({ systemPromptText: 'You are the opti agent.' });

    await post(session.id);

    expect(mockLoadIdentityPrompts).not.toHaveBeenCalled();
    expect(invokedContextMessages()).toBeUndefined();
  });

  it('skips the identity prompt for a session bound to an activatable systemPromptId', async () => {
    // Resolved through the real registry lookup; with nothing seeded it falls back to the code default.
    const session = await createSession({ systemPromptId: 'triage_router' });

    await post(session.id);

    expect(mockLoadIdentityPrompts).not.toHaveBeenCalled();
    expect(invokedContextMessages()).toBeUndefined();
  });

  it('keeps the identity prompt when the bound systemPromptId is disabled in the registry', async () => {
    // Allowlisted but unresolvable: a membership-only check would skip the identity here while the
    // completion path injects nothing, leaving the session with no system prompt at all.
    await mongoose.model('SystemPrompt').create({
      promptId: 'triage_router',
      name: 'Triage router',
      description: 'Routes triage requests',
      content: 'Route the request',
      category: 'general',
      enabled: false,
      createdBy: owner.id,
      lastUpdatedBy: owner.id,
      lastUpdatedByName: 'owner',
    });
    const session = await createSession({ systemPromptId: 'triage_router' });

    try {
      await post(session.id);
    } finally {
      await mongoose.model('SystemPrompt').deleteMany({});
    }

    expect(mockLoadIdentityPrompts).toHaveBeenCalledTimes(1);
    expect(invokedContextMessages()).toEqual([IDENTITY_MESSAGE]);
  });

  it('redacts server-owned fields from the session it returns', async () => {
    const session = await createSession({
      systemPromptText: 'You are the opti agent.',
      preauthorizedLakeIds: ['lake-1'],
      origin: { channel: 'api', apiKeyId: 'key-1' },
    });

    const response = await post(session.id);

    expect(response.session).toMatchObject({ id: session.id, name: 'nb', origin: { channel: 'api' } });
    expect(response.session).not.toHaveProperty('systemPromptText');
    expect(response.session).not.toHaveProperty('preauthorizedLakeIds');
    expect(response.session.origin).not.toHaveProperty('apiKeyId');
  });

  it('creates a requested temporary session and keeps it out of an ordinary list read', async () => {
    const response = await post(undefined, { retentionMode: 'temporary' });

    const id = response.session.id as string;
    expect(response.session).toMatchObject({ retentionMode: 'temporary' });
    const stored = await Session.findById(id)
      .setOptions({ [INCLUDE_TEMPORARY_SESSIONS_OPTION]: true })
      .lean();
    expect(stored?.retentionMode).toBe('temporary');
    // A read pinning one _id opens the chat on purpose; a listing is what must not see it.
    const listed = await Session.find({ userId: owner.id }).lean();
    expect(listed.map(doc => String(doc._id))).not.toContain(id);
  });

  it('ignores retentionMode when the request names an existing session', async () => {
    const session = await createSession();

    await post(session.id, { retentionMode: 'temporary' });

    const stored = await Session.findById(session.id).lean();
    expect(stored?.retentionMode).toBeUndefined();
  });
});
