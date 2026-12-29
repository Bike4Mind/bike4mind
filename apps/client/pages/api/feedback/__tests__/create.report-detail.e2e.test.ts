import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';
import { FeedbackModel } from '@bike4mind/database';
import { FEEDBACK_DIAGNOSTICS_LIMITS, FeedbackType } from '@bike4mind/common';
import errorHandler from '@server/middlewares/errorHandler';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const mockRefs = vi.hoisted(() => ({
  postHandler: null as null | ((req: unknown, res: unknown) => unknown),
}));

vi.mock('@server/middlewares/baseApi', () => {
  type Chain = { use: () => Chain; get: () => Chain; post: (fn: (req: unknown, res: unknown) => unknown) => Chain };
  const chain: Chain = {
    use: () => chain,
    get: () => chain,
    post: fn => {
      mockRefs.postHandler = fn;
      return chain;
    },
  };
  return { baseApi: () => chain };
});

vi.mock('@bike4mind/server-utils/integrations/slack/slack', () => ({
  postFeedbackToSlack: vi.fn().mockResolvedValue({ outcome: 'skipped', reason: 'disabled' }),
}));

vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({
  EmailEvents: { Send: { publish: vi.fn().mockResolvedValue(undefined) } },
}));

vi.mock('@bike4mind/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@bike4mind/utils')>();
  return {
    ...actual,
    getSettingsMap: vi.fn().mockResolvedValue({}),
    getSettingsValue: vi.fn(() => undefined),
  };
});

import '../index';

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
  vi.clearAllMocks();
});

async function submit(body: Record<string, unknown>) {
  const { req, res } = createMocks({
    method: 'POST',
    body: { userId: 'Unknown', username: 'someone', userEmail: 'someone@example.com', tags: [], content: '', ...body },
  });
  const logger: Record<string, unknown> = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  logger.withMetadata = vi.fn(() => logger);
  Object.assign(req, {
    isAuthenticated: () => false,
    ability: { can: () => true },
    logger,
    requestId: 'test-request-id',
  });
  try {
    await mockRefs.postHandler!(req, res);
  } catch (error) {
    errorHandler(error, req as Parameters<typeof errorHandler>[1], res as Parameters<typeof errorHandler>[2]);
  }
  expect(res._getStatusCode()).toBe(201);
  return (await FeedbackModel.findById(JSON.parse(res._getData())._id).lean())!;
}

describe('POST /api/feedback - bug reason, diagnostics and unsaved-turn state', () => {
  it('stores the reason of a Bug report', async () => {
    const saved = await submit({ type: FeedbackType.BUG, bugReason: 'wrong_answer' });
    expect(saved.bugReason).toBe('wrong_answer');
  });

  it('drops an unknown reason, and a reason on a non-Bug report, without failing the report', async () => {
    expect((await submit({ type: FeedbackType.BUG, bugReason: 'made_up' })).bugReason).toBeUndefined();
    expect((await submit({ type: FeedbackType.FEEDBACK, bugReason: 'slow' })).bugReason).toBeUndefined();
  });

  it('stores diagnostics capped to the newest entries, with query strings and unknown fields stripped', async () => {
    const entries = Array.from({ length: 40 }, (_, index) => ({
      kind: 'failed_request',
      at: index,
      method: 'GET',
      route: `/api/x/${index}?secret=1`,
      status: 500,
      requestId: `req-${index}`,
      body: { password: 'hunter2' },
    }));

    const saved = await submit({ type: FeedbackType.BUG, bugReason: 'other', diagnostics: entries });

    expect(saved.diagnostics).toHaveLength(FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries);
    expect(saved.diagnostics?.at(-1)).toMatchObject({ requestId: 'req-39', route: '/api/x/39' });
    expect(JSON.stringify(saved.diagnostics)).not.toMatch(/hunter2|secret/);
  });

  it('stores a desktop report: a reason with no text, its app errors and its context entries', async () => {
    const diagnostics = [
      { kind: 'app_error', at: 1, message: 'spawn error: could not start in ~/p' },
      { kind: 'context', at: 2, message: 'app_version: 1.8.0' },
    ];
    const saved = await submit({
      type: FeedbackType.BUG,
      bugReason: 'error_shown',
      content: '',
      tags: ['feedback', 'cs'],
      diagnostics,
    });

    expect(saved).toMatchObject({ type: 'Bug', bugReason: 'error_shown', status: 'New', contentStored: false });
    expect(saved.diagnostics).toEqual(diagnostics);
  });

  it('stores the client id and error state of an unsaved reply, and ignores a malformed one', async () => {
    const turnState = { clientId: 'optimistic-quest-1', errorText: 'boom', timedOut: false };
    expect((await submit({ type: FeedbackType.BUG, bugReason: 'other', turnState })).turnState).toMatchObject(
      turnState
    );
    expect(
      (await submit({ type: FeedbackType.BUG, bugReason: 'other', turnState: { clientId: 7 } })).turnState
    ).toBeUndefined();
  });
});
