import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../../../../../../../packages/database/src/__test__/createMongoServer';
import { AdminSettings, CreditTransaction, UsageEvent, User } from '@bike4mind/database';
import { AdminAuditLogModel, adminAuditLogRepository } from '@bike4mind/database/models/infra/admin/AdminAuditLogModel';
import { HeldCreditRewardModel } from '@bike4mind/database/models/billing/HeldCreditRewardModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// The claim and both admin routes against a real replica set, with the real audit writer.
// baseApi is replaced by a recorder, so every guard a route adds still runs.

type Middleware = (req: unknown, res: unknown, next: () => void) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<unknown>;
type Route = { middleware: Middleware[]; handler?: Handler };
const mocks = vi.hoisted(() => ({ routes: [] as Route[] }));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const route: Route = { middleware: [] };
    mocks.routes.push(route);
    const chain = {
      use: (fn: Middleware) => (route.middleware.push(fn), chain),
      get: (fn: Handler) => ((route.handler = fn), chain),
      post: (fn: Handler) => ((route.handler = fn), chain),
    };
    return chain;
  },
}));

const GEAR_CREDITS = 250;
let replSet: MongoMemoryReplSet;
let claimRoute: Route;
let listRoute: Route;
let resetRoute: Route;
let admin: { id: string };

const load = async (importRoute: () => Promise<unknown>) => {
  await importRoute();
  return mocks.routes.at(-1)!;
};

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  claimRoute = await load(() => import('../../../../gears/claim'));
  listRoute = await load(() => import('../gear-claims/index'));
  resetRoute = await load(() => import('../gear-claims/reset'));
  await settleAutoIndexBuilds(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
beforeEach(async () => {
  await Promise.all([
    CreditTransaction.createIndexes(),
    HeldCreditRewardModel.createIndexes(),
    AdminAuditLogModel.createCollection(),
  ]);
  await AdminSettings.create({ settingName: 'signupGrantTricklePoolDaily', settingValue: '1000000000' });
  admin = await User.create({ name: 'Admin', username: 'admin', email: 'admin@example.com', isAdmin: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});

const call = async (route: Route, user: object, { userId, body }: { userId?: string; body?: object } = {}) => {
  const { req, res } = createMocks({
    method: body ? 'POST' : 'GET',
    url: '/api/test',
    query: { userId },
    body: body as Record<string, unknown>,
    headers: { authorization: 'Bearer a.b.c' },
  });
  Object.assign(req, { user, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  try {
    for (const middleware of route.middleware) await middleware(req, res, () => undefined);
    await route.handler!(req, res);
  } catch (error) {
    const { statusCode, message } = error as { statusCode?: number; message: string };
    return { status: statusCode ?? 500, body: { error: message } };
  }
  return { status: res._getStatusCode(), body: res._getJSONData() };
};

/** An account old enough to claim, with the voice gear unlocked. */
const seedUser = async (currentCredits: number) => {
  const user = await User.create({
    name: 'Recipient',
    username: `recipient-${randomUUID().slice(0, 8)}`,
    email: `user-${randomUUID()}@example.com`,
    currentCredits,
    emailVerified: true,
    createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
  });
  // Raw: the model's write validator wants a full billing record.
  await UsageEvent.collection.insertOne({
    userId: user.id,
    feature: 'voice',
    provider: 'elevenlabs',
    model: 'conversational',
    creditsCharged: 20,
    status: 'ok',
    createdAt: new Date(),
  });
  return user;
};

const claim = (userId: string) => call(claimRoute, { id: userId }, { body: { key: 'voice' } });
const list = async (userId: string) => (await call(listRoute, admin, { userId })).body.claims;
const reset = (userId: string) =>
  call(resetRoute, admin, { userId, body: { kind: 'gear', key: 'voice', reason: 'QA retest' } });
const balanceOf = async (userId: string) => (await User.findById(userId).lean())?.currentCredits;
const resetEntries = () => AdminAuditLogModel.find({ action: 'user.gear_claim.reset' }).lean();

describe('gear claim reset routes', () => {
  it('resets a claim once, audits it, and lets the user claim it once more', async () => {
    const { id } = await seedUser(40);
    expect((await claim(id)).status).toBe(200);
    expect(await list(id)).toMatchObject([{ key: 'voice', status: 'paid', credits: GEAR_CREDITS, resettable: true }]);

    expect(await reset(id)).toEqual({
      status: 200,
      body: { outcome: 'reset', was: 'paid', creditsTakenBack: GEAR_CREDITS, balance: 40 },
    });
    expect(await balanceOf(id)).toBe(40);
    expect(await list(id)).toMatchObject([{ key: 'voice', status: 'reset', resettable: false }]);

    const reversal = await CreditTransaction.findOne({ ownerId: id, type: 'generic_deduct' }).lean();
    const [entry] = await resetEntries();
    expect(entry).toMatchObject({
      severity: 'critical',
      category: 'credits',
      reason: 'QA retest',
      actor: { userId: admin.id },
      target: { kind: 'user', id },
      details: { kind: 'gear', key: 'voice', was: 'paid', creditsTakenBack: GEAR_CREDITS },
      related: { creditTransactionId: String(reversal!._id) },
    });

    expect(await reset(id)).toEqual({ status: 200, body: { outcome: 'nothing_to_reset' } });
    expect(await balanceOf(id)).toBe(40);
    expect(await resetEntries()).toHaveLength(1);

    await claim(id);
    await claim(id);
    expect(await balanceOf(id)).toBe(40 + GEAR_CREDITS);
    expect(await list(id)).toMatchObject([{ key: 'voice', status: 'paid' }]);
  });

  it('fails and changes nothing when the audit entry cannot be written', async () => {
    const { id } = await seedUser(0);
    await claim(id);
    const ledger = await CreditTransaction.find({ ownerId: id }).lean();
    vi.spyOn(adminAuditLogRepository, 'append').mockRejectedValue(new Error('audit store is down'));

    expect((await reset(id)).status).toBe(500);

    expect(await balanceOf(id)).toBe(GEAR_CREDITS);
    expect(await CreditTransaction.find({ ownerId: id }).lean()).toEqual(ledger);
    expect(await list(id)).toMatchObject([{ status: 'paid', resettable: true }]);
  });

  it('answers 409 with the balance when the credits were already spent', async () => {
    const { id } = await seedUser(0);
    await claim(id);
    await User.updateOne({ _id: id }, { $set: { currentCredits: GEAR_CREDITS - 1 } });

    const blockedReason = 'Balance is 249, below the 250 credits this claim paid. Adjust credits first, then reset.';
    expect(await list(id)).toMatchObject([{ resettable: false, blockedReason }]);
    expect(await reset(id)).toEqual({ status: 409, body: { error: blockedReason } });
    expect(await balanceOf(id)).toBe(GEAR_CREDITS - 1);
  });

  it('audits a refused attempt on the admin own account', async () => {
    expect((await reset(admin.id)).status).toBe(403);
    expect(await AdminAuditLogModel.find({ action: 'user.credits.denied' }).lean()).toMatchObject([
      { details: { attemptedAction: 'user.gear_claim.reset' }, target: { id: admin.id } },
    ]);
  });
});
