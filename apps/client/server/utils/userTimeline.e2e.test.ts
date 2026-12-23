import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose, { Types } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';
import {
  AdminAuditLogModel,
  ApiKeyUsageLog,
  CreditTransaction,
  Session,
  UserApiKeyAuditLog,
  UserAuthAuditLogModel,
} from '@bike4mind/database';
import type { AuditLogCursor, UserTimelineEntry, UserTimelineType } from '@bike4mind/common';
import { creditEventsFilter, listUserTimeline, type TimelineRange, type TimelineSubject } from './userTimeline';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const USER_ID = '650000000000000000000001';
const OTHER_USER_ID = '650000000000000000000009';
const ADMIN_ID = '650000000000000000000002';
const subject: TimelineSubject = {
  id: USER_ID,
  name: 'Ada',
  email: 'ada@example.com',
  isAdmin: false,
  account: { createdAt: new Date(Date.UTC(2026, 9, 20)), currentCredits: 0, email: 'ada@example.com' },
};

// Whole seconds, so a notebook (second-precision ObjectId time) can tie with rows in other stores.
const T = (second: number) => new Date(Date.UTC(2026, 9, 20, 12, 0, second));
const idAt = (second: number, suffix: string) =>
  new Types.ObjectId(Math.floor(T(second).getTime() / 1000).toString(16) + suffix);
const WEB_NOTEBOOK_ID = idAt(50, 'ffffffffffffffd1');
const AGENT_NOTEBOOK_ID = idAt(12, '00000000000000d2');

let server: MongoMemoryServer;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await Promise.all([CreditTransaction.createIndexes(), Session.createIndexes(), ApiKeyUsageLog.createIndexes()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Promise.all(
    [AdminAuditLogModel, ApiKeyUsageLog, CreditTransaction, Session, UserApiKeyAuditLog, UserAuthAuditLogModel].map(
      model => model.collection.deleteMany({})
    )
  );

  // Raw inserts keep each createdAt exactly as written (mongoose timestamps would overwrite it).
  await UserAuthAuditLogModel.collection.insertMany([
    {
      _id: idAt(50, '00000000000000a1'),
      userId: USER_ID,
      event: 'login_success',
      strategy: 'google',
      actorIp: '198.51.100.4',
      userAgent: 'ua',
      createdAt: T(50),
    },
    {
      _id: idAt(30, '00000000000000a2'),
      userId: USER_ID,
      event: 'step_up_failed',
      actorIp: '198.51.100.4',
      userAgent: 'ua',
      createdAt: T(30),
    },
    {
      _id: idAt(10, '00000000000000a3'),
      userId: USER_ID,
      event: 'logout',
      actorIp: '198.51.100.4',
      userAgent: 'ua',
      createdAt: T(10),
    },
    {
      _id: idAt(45, '00000000000000a4'),
      userId: OTHER_USER_ID,
      event: 'login_success',
      actorIp: '203.0.113.1',
      userAgent: 'ua',
      createdAt: T(45),
    },
  ]);
  await UserApiKeyAuditLog.collection.insertMany([
    {
      _id: idAt(40, '00000000000000b1'),
      action: 'mint',
      keyId: 'key-1',
      actorUserId: USER_ID,
      details: { name: 'CI key' },
      createdAt: T(40),
    },
    { _id: idAt(5, '00000000000000b2'), action: 'revoke', keyId: 'key-1', actorUserId: USER_ID, createdAt: T(5) },
  ]);
  await CreditTransaction.collection.insertMany([
    // Same instant as the step_up_failed row: the id decides the order.
    {
      _id: idAt(30, '00000000000000c1'),
      ownerId: USER_ID,
      ownerType: 'User',
      type: 'purchase',
      credits: 5000,
      status: 'completed',
      createdAt: T(30),
    },
    {
      _id: idAt(20, '00000000000000c2'),
      ownerId: USER_ID,
      ownerType: 'User',
      type: 'subscription',
      credits: 10000,
      createdAt: T(20),
    },
    // Usage and admin adjustments never appear as credit events.
    {
      _id: idAt(25, '00000000000000c3'),
      ownerId: USER_ID,
      ownerType: 'User',
      type: 'text_generation_usage',
      credits: -12,
      createdAt: T(25),
    },
    {
      _id: idAt(15, '00000000000000c4'),
      ownerId: USER_ID,
      ownerType: 'User',
      type: 'generic_add',
      reason: 'admin_adjustment',
      credits: 2000,
      createdAt: T(15),
    },
    {
      _id: idAt(35, '00000000000000c5'),
      ownerId: OTHER_USER_ID,
      ownerType: 'User',
      type: 'purchase',
      credits: 1,
      createdAt: T(35),
    },
  ]);
  await Session.collection.insertMany([
    // Ties with the login at T(50); its id is larger, so it sorts first.
    {
      _id: WEB_NOTEBOOK_ID,
      name: 'Quarterly plan',
      userId: USER_ID,
      lastUpdated: T(50),
      firstCreated: T(50),
      origin: { channel: 'web' },
    },
    {
      _id: AGENT_NOTEBOOK_ID,
      name: 'Nightly job',
      userId: USER_ID,
      lastUpdated: T(12),
      firstCreated: T(12),
      origin: { channel: 'agent' },
    },
    {
      _id: idAt(48, '00000000000000d3'),
      name: 'Not theirs',
      userId: OTHER_USER_ID,
      lastUpdated: T(48),
      firstCreated: T(48),
    },
  ]);
  await AdminAuditLogModel.collection.insertMany([
    {
      _id: idAt(15, '00000000000000e1'),
      occurredAt: T(15),
      action: 'user.credits.adjusted',
      category: 'credits',
      severity: 'notice',
      actor: { kind: 'user', scope: 'platform', userId: ADMIN_ID, name: 'Root', wasAdmin: true },
      target: { kind: 'user', id: USER_ID, displayName: 'Ada' },
      summary: 'adjusted credits',
      changes: [{ field: 'currentCredits', before: 100, after: 2100 }],
      context: { source: 'admin_ui' },
    },
  ]);
});

// Newest first, ties broken by id descending.
const EXPECTED = [
  `session:${WEB_NOTEBOOK_ID}`,
  'signin:login_success',
  'key:mint',
  'credit:purchase',
  'signin:step_up_failed',
  'credit:subscription',
  'admin:user.credits.adjusted',
  `session:${AGENT_NOTEBOOK_ID}`,
  'signin:logout',
  'key:revoke',
];

const label = (entry: UserTimelineEntry): string => {
  switch (entry.type) {
    case 'usage':
      return `session:${entry.notebookId}`;
    case 'credit':
      return `credit:${entry.transactionType}`;
    case 'signin':
      return `signin:${entry.audit.action.replace('auth.', '')}`;
    case 'key':
      return `key:${entry.audit.action.replace('api_key.', '')}`;
    case 'admin':
      return `admin:${entry.audit.action}`;
  }
};

const ALL: UserTimelineType[] = ['signin', 'usage', 'credit', 'key', 'admin'];

/** Pages to the end (bounded, so a cursor bug fails the test instead of hanging it). */
const readAll = async (types: UserTimelineType[], limit: number, range: TimelineRange = {}) => {
  const seen: UserTimelineEntry[] = [];
  let cursor: AuditLogCursor | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await listUserTimeline(subject, { types, limit, cursor, range });
    expect(result.entries.length).toBeLessThanOrEqual(limit);
    seen.push(...result.entries);
    if (!result.nextCursor) return seen;
    cursor = result.nextCursor;
  }
  throw new Error('timeline did not terminate');
};

describe('listUserTimeline against a real database', () => {
  it('merges every source newest first in one page', async () => {
    const entries = await readAll(ALL, 100);
    expect(entries.map(label)).toEqual(EXPECTED);
  });

  it.each([1, 2, 3, 4])('pages with limit %i to the same order with no gaps or repeats', async limit => {
    const entries = await readAll(ALL, limit);
    expect(entries.map(label)).toEqual(EXPECTED);
  });

  it('filters by source', async () => {
    expect((await readAll(['credit'], 1)).map(label)).toEqual(['credit:purchase', 'credit:subscription']);
    expect((await readAll(['usage', 'key'], 2)).map(label)).toEqual([
      `session:${WEB_NOTEBOOK_ID}`,
      'key:mint',
      `session:${AGENT_NOTEBOOK_ID}`,
      'key:revoke',
    ]);
  });

  it('lists hold decisions on the registrable domain for an address on a subdomain', async () => {
    await AdminAuditLogModel.collection.insertOne({
      _id: idAt(55, '00000000000000e9'),
      occurredAt: T(55),
      action: 'config.updated',
      category: 'config',
      severity: 'notice',
      actor: { kind: 'user', scope: 'platform', userId: ADMIN_ID, name: 'Root', wasAdmin: true },
      target: { kind: 'system', id: 'signup-domain-hold:held-co.test', displayName: 'held-co.test' },
      summary: 'confirmed the hold',
      context: { source: 'admin_ui' },
    });
    const page = await listUserTimeline(
      { ...subject, account: { ...subject.account, email: 'ada@sub.held-co.test' } },
      { types: ['admin'], range: {}, limit: 100 }
    );
    expect(page.entries.map(entry => entry.id)).toContain(idAt(55, '00000000000000e9').toString());
  });

  it('bounds every source by an inclusive date range', async () => {
    const entries = await readAll(ALL, 2, { from: T(15), to: T(40) });
    expect(entries.map(label)).toEqual([
      'key:mint',
      'credit:purchase',
      'signin:step_up_failed',
      'credit:subscription',
      'admin:user.credits.adjusted',
    ]);
  });

  it('summarises entries in plain language', async () => {
    const entries = await readAll(ALL, 100);
    const summaries = Object.fromEntries(entries.map(entry => [label(entry), entry.summary]));
    expect(summaries['signin:login_success']).toBe('Signed in with Google');
    expect(summaries['key:mint']).toBe('Created API key CI key');
    expect(summaries['credit:purchase']).toBe('Bought credits: +5,000 credits');
    expect(summaries[`session:${WEB_NOTEBOOK_ID}`]).toBe('Started a notebook');
    expect(summaries[`session:${AGENT_NOTEBOOK_ID}`]).toBe('Started an agent run');
    expect(JSON.stringify(entries)).not.toMatch(/Quarterly plan|Nightly job|Not theirs/);
  });

  it('serves credit events from the partial index', async () => {
    const plan = await CreditTransaction.find(creditEventsFilter(USER_ID, { range: {} }))
      .sort({ createdAt: -1, _id: -1 })
      .limit(11)
      .explain('queryPlanner');
    // Scoped to the winning plan so a rejected plan using the index cannot satisfy it.
    const { queryPlanner } = (Array.isArray(plan) ? plan[0] : plan) as { queryPlanner: { winningPlan: unknown } };
    expect(JSON.stringify(queryPlanner.winningPlan)).toContain('credit_tx_owner_balance_events');
  });

  it('pages API requests on timestamp/id ties and isolates both user and key', async () => {
    const keyId = 'a'.repeat(24);
    const anotherKey = 'b'.repeat(24);
    const rows = [
      { _id: idAt(20, '00000000000000e1'), userId: USER_ID, keyId, timestamp: T(40) },
      { _id: idAt(20, '00000000000000e2'), userId: USER_ID, keyId, timestamp: T(40) },
      { _id: idAt(20, '00000000000000e3'), userId: USER_ID, keyId: anotherKey, timestamp: T(45) },
      { _id: idAt(20, '00000000000000e4'), userId: OTHER_USER_ID, keyId, timestamp: T(50) },
    ];
    await ApiKeyUsageLog.collection.insertMany(
      rows.map(row => ({
        ...row,
        endpoint: '/api/v1/me?private=hidden',
        method: 'GET',
        statusCode: 200,
        responseTime: 12,
        ipAddress: '203.0.113.1',
        createdAt: T(10),
      }))
    );
    const options = { types: ['api_request'] as const, limit: 1, range: { from: T(35), to: T(45) }, apiKeyId: keyId };
    const first = await listUserTimeline(subject, options);
    expect(first.entries.map(entry => entry.id)).toEqual([rows[1]._id.toString()]);
    expect(first.entries[0].summary).toBe('GET /api/v1/me - 200');
    const second = await listUserTimeline(subject, { ...options, cursor: first.nextCursor ?? undefined });
    expect(second.entries.map(entry => entry.id)).toEqual([rows[0]._id.toString()]);
    expect(second.nextCursor).toBeNull();
    expect((await listUserTimeline(subject, { ...options, range: { from: T(41) } })).entries).toEqual([]);
  });
});
