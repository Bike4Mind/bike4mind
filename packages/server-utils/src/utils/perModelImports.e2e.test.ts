import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';
import { SessionEvents } from '@bike4mind/common';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { User } from '@bike4mind/database/models/auth/UserModel';
import { Session, sessionRepository } from '@bike4mind/database/models/auth/SessionModel';
import { CounterLog } from '@bike4mind/database/models/infra/ops/CounterLogModel';
import { SubscriptionOwnerType } from '../lib/subscriptions/types';
import { Subscription, subscriptionRepository } from '../models/Subscription';
import { logEvent } from './analyticsLog';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

/**
 * The API routes import models one file at a time (apps/client/server/middlewares/baseApi.importGraph.repo.test.ts
 * pins that), so only the models those files import are registered. These are the reads that depend on
 * another model or on a plugin the database root would otherwise have supplied. Organizations and quests
 * are seeded through the driver so this file registers neither model itself.
 */

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

describe('per-model imports without the @bike4mind/database root', () => {
  it('never loads the root, which registers every model and the global lean-virtuals plugin', () => {
    expect(mongoose.modelNames()).not.toContain('Agent');
    // Untyped in mongoose's declarations: the [plugin, options] pairs mongoose.plugin() registers.
    const globalPlugins = (mongoose as unknown as { plugins: Array<[unknown, unknown]> }).plugins;
    expect(globalPlugins.some(([plugin]) => plugin === mongooseLeanVirtuals)).toBe(false);
  });

  it("populates the user's organization when logging an event", async () => {
    const user = await User.create({ name: 'Member', username: 'member', email: 'member@example.com' });
    const { insertedId } = await mongoose.connection
      .collection('organizations')
      .insertOne({ name: 'Acme', userId: user.id, seats: 2 });
    await User.updateOne({ _id: user._id }, { $set: { organizationId: insertedId.toString() } });

    await logEvent({
      type: SessionEvents.CREATE_SESSION,
      userId: user.id,
      metadata: { sessionId: 'session-1', sessionName: 'Notebook', knowledgeIds: [], agentIds: [] },
    });

    const log = await CounterLog.findOne({ userId: user.id }).lean();
    expect(log?.userOrganization).toBe('Acme');
  });

  it('counts messages for a session that has no stored count', async () => {
    const user = await User.create({ name: 'Owner', username: 'owner', email: 'owner@example.com' });
    const session = await Session.create({
      name: 'Notebook',
      userId: user.id,
      firstCreated: new Date(),
      lastUpdated: new Date(),
    });
    await mongoose.connection
      .collection('quests')
      .insertOne({ sessionId: session.id, type: 'chat', timestamp: new Date() });

    const { data } = await sessionRepository.search(
      undefined,
      { userId: user.id },
      { page: 1, limit: 10 },
      { field: 'lastUpdated', direction: 'desc' }
    );

    expect(data.map(found => [found.id, found.messageCount])).toEqual([[session.id, 1]]);
  });

  it('keeps `id` on a lean Subscription read', async () => {
    const created = await Subscription.create({
      ownerType: SubscriptionOwnerType.User,
      ownerId: 'user_1',
      subscriptionId: 'sub_lean_virtuals',
      priceId: 'price_pro',
      status: 'active',
      source: 'stripe',
      periodStartsAt: new Date('2026-01-01T00:00:00Z'),
      periodEndsAt: new Date('2026-02-01T00:00:00Z'),
      quantity: 1,
    });

    const found = await subscriptionRepository.findByStripeSubscriptionId('sub_lean_virtuals');

    expect(found?.id).toBe(created.id);
  });
});
