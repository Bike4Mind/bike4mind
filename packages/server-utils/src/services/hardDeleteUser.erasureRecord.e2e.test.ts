import { AsyncResource } from 'node:async_hooks';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  ActivityCounterFence,
  ErasureRecordModel,
  AccountDeletionNoticeModel,
  accountDeletionNoticeRepository,
  OrgAdminNotificationPrefModel,
  OrgAlertNotificationModel,
  Inbox,
  FeedbackNoteModel,
  FeedbackModel,
  FeedbackAiModel,
  OrganizationGeneratedObject,
  OrganizationRetentionEstimate,
  User,
  CounterLog,
  counterLogRepository,
} from '@bike4mind/database';
import { erasureIdHash } from '../privacy/erasureHash';
import { readAccountSubscriptionCustomerIds } from '../billing/cancelAccountSubscriptions';
import { logEvent } from '../utils/analyticsLog';
import { FeedbackStatus, UserApiKeyEvents } from '@bike4mind/common';
import { withTransaction, UserActivityCounter } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { claimAccountFilePurgeLease } from '../users/accountFilePurgeLease';
import { deletePersonaAccount } from '../personas/personaAccounts';
import { admitActivityReportSubjects } from './activityInsightsReportAdmission';
import { DELETED_USER_ID, DELETED_USER_EMAIL, DELETED_USER_NAME } from '../dataSubject/placeholder';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.mock('../utils/config', () => ({ Config: { JWT_SECRET: 'test-jwt-secret' } }));
vi.mock('../analytics/signupEvents', () => ({ emitBillingEvent: vi.fn() }));
vi.mock('../utils/adminAudit', () => ({ recordAdminActionFromRequest: vi.fn() }));
vi.mock('@bike4mind/services/userService/revokeSessions', () => ({ revokeUserSessions: vi.fn() }));
vi.mock('../billing/cancelAccountSubscriptions', () => ({
  cancelAccountSubscriptions: vi.fn(async () => ({ canceled: [], failed: [] })),
  readAccountSubscriptionCustomerIds: vi.fn(async () => []),
  SINGLE_USER_CANCEL_BUDGET_MS: 1000,
  NO_SUBSCRIPTIONS_CANCELED: { canceled: [], failed: [] },
}));
vi.mock('./purgeDeletedUserData', () => ({
  readUserIntegrationGrants: vi.fn(async () => null),
  purgeDeletedUserData: vi.fn(),
}));

import { hardDeleteUser } from './hardDeleteUser';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let database: MongoMemoryReplSet;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const userId = new mongoose.Types.ObjectId();
const id = String(userId);

beforeAll(async () => {
  database = await createMongoReplSet();
  await mongoose.connect(database.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await AccountDeletionNoticeModel.createCollection();
  await AccountDeletionNoticeModel.createIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await database?.stop();
});
afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  await User.collection.deleteMany({});
  await ActivityCounterFence.collection.deleteMany({});
  await CounterLog.collection.deleteMany({});
  await UserActivityCounter.collection.deleteMany({});
  await OrgAdminNotificationPrefModel.collection.deleteMany({});
  await OrgAlertNotificationModel.collection.deleteMany({});
  await Inbox.collection.deleteMany({});
  await ErasureRecordModel.deleteMany({});
  await AccountDeletionNoticeModel.deleteMany({});
  await FeedbackNoteModel.deleteMany({});
  await FeedbackAiModel.deleteMany({});
  await FeedbackModel.deleteMany({});
  await OrganizationGeneratedObject.collection.deleteMany({});
  await OrganizationRetentionEstimate.collection.deleteMany({});
  await OrganizationGeneratedObject.create({
    key: '12345678-1234-1234-1234-123456789abc.png',
    organizationId: 'abcdefabcdefabcdefabcdef',
    userId: id,
    sessionId: 'fedcbafedcbafedcbafedcba',
    createdAt: new Date(),
  });
  await OrganizationRetentionEstimate.create({
    token: '12345678-1234-1234-1234-123456789abc',
    actorUserId: id,
    organizationId: 'abcdefabcdefabcdefabcdef',
    version: 1,
    policy: { chats: 1, files: null, media: null },
    counts: { chats: 1, files: 0, media: 0 },
    estimatedAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000),
  });
  await User.collection.insertOne({ _id: userId, username: 'erase-me', email: 'erase-me@example.test' });
  await OrgAdminNotificationPrefModel.collection.insertOne({ organizationId: 'team', userId: id, kinds: {} });
  await OrgAlertNotificationModel.collection.insertOne({
    organizationId: 'team',
    subjectUserId: id,
    scope: `user:${id}`,
    kind: 'member_cap',
    periodKey: '2026-11',
  });
  await Inbox.collection.insertMany([
    { receiverId: id, organizationAlert: true },
    { receiverId: id, message: 'ordinary retained' },
  ]);
  const report = await FeedbackModel.create({ userId: id, username: 'Reporter', status: FeedbackStatus.New });
  await FeedbackAiModel.create({
    feedbackId: report.id,
    inputHash: 'hash',
    model: 'test-embedding',
    vector: [1],
    similar: [],
    reportCreatedAt: report.createdAt,
    expiresAt: new Date(Date.now() + 86400000),
  });
  await FeedbackNoteModel.create({
    feedbackId: String(new mongoose.Types.ObjectId()),
    userId: id,
    author: { id: 'admin', name: 'Admin' },
    body: 'Private note',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86400000),
  });
});

// Bound before any transaction starts, so work run through it does not join an ambient one.
const outsideTransaction = AsyncResource.bind(<T>(work: () => Promise<T>) => work());

const erase = (recordInTransaction?: () => Promise<void>) =>
  hardDeleteUser(id, { deletedBy: id, initiatedBy: 'self', logger, recordInTransaction }, users => users.delete(id));

describe('hardDeleteUser erasure record transaction', () => {
  const analyticsEvent = () =>
    ({ userId: id, type: UserApiKeyEvents.REVOKED, metadata: { keyId: 'test-key', name: 'Test key' } }) as const;

  it('joins the ambient transaction so counter writes and the private fence roll back together', async () => {
    await expect(
      withTransaction(async () => {
        await logEvent(analyticsEvent());
        throw new Error('outer operation rolled back');
      })
    ).rejects.toThrow('outer operation rolled back');
    expect(await CounterLog.countDocuments()).toBe(0);
    expect(await UserActivityCounter.countDocuments()).toBe(0);
    expect(await ActivityCounterFence.countDocuments()).toBe(0);
  });

  it('serializes concurrent analytics and preserves every successful event', async () => {
    await Promise.all(Array.from({ length: 6 }, () => logEvent(analyticsEvent())));
    expect(await CounterLog.countDocuments({ userId: id })).toBe(6);
    expect(await UserActivityCounter.findOne({ userId: id }).lean()).toMatchObject({ count: 6 });
    expect(await ActivityCounterFence.findById(userId).lean()).toMatchObject({ sequence: 6 });
    expect(await User.collection.findOne({ _id: userId })).not.toHaveProperty('activityCounterWriteFence');
    await erase();
    expect(await CounterLog.countDocuments({ userId: DELETED_USER_ID })).toBe(6);
  });

  /** Holds the first event's transaction open once its counter row is written. */
  function holdFirstEvent() {
    const insertOne = CounterLog.collection.insertOne.bind(CounterLog.collection);
    const inserted = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    vi.spyOn(CounterLog.collection, 'insertOne').mockImplementationOnce(async (...args) => {
      const result = await insertOne(...args);
      inserted.resolve();
      await gate.promise;
      return result;
    });
    return { inserted: inserted.promise, release: gate.resolve };
  }

  it('makes deletion retry behind a held real counter writer, then anonymizes the committed counter', async () => {
    const hold = holdFirstEvent();
    let deletionConflicted = false;
    const updateOne = ActivityCounterFence.collection.updateOne.bind(ActivityCounterFence.collection);
    vi.spyOn(ActivityCounterFence.collection, 'updateOne').mockImplementation(async (...args) => {
      try {
        return await updateOne(...args);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 112)
          deletionConflicted = true;
        throw error;
      }
    });
    const writer = logEvent(analyticsEvent());
    let removing: ReturnType<typeof erase> | undefined;
    try {
      await Promise.race([hold.inserted, writer]);
      removing = erase();
      await vi.waitFor(() => expect(deletionConflicted).toBe(true), { timeout: 5000 });
      hold.release();
      await writer;
      await removing;
      expect(await User.exists({ _id: userId })).toBeNull();
      expect(await CounterLog.countDocuments({ userId: id })).toBe(0);
      expect(await CounterLog.countDocuments({ userId: DELETED_USER_ID })).toBe(1);
      expect(await ActivityCounterFence.countDocuments()).toBe(0);
    } finally {
      hold.release();
      await Promise.allSettled([writer, ...(removing ? [removing] : [])]);
    }
  });

  it.each([
    ['an earlier event left a fence', true],
    ['the account never had a fence', false],
  ])('refuses an event whose transaction still sees the account after deletion: %s', async (_case, earlierEvent) => {
    if (earlierEvent) await logEvent(analyticsEvent());
    let attempts = 0;
    await expect(
      withTransaction(async session => {
        attempts += 1;
        const visible = await User.exists({ _id: userId }).session(session);
        // The deletion runs outside this transaction, which keeps its earlier snapshot of the account.
        if (attempts === 1) {
          expect(visible).not.toBeNull();
          await outsideTransaction(() => erase());
        }
        await logEvent(analyticsEvent(), { session });
      })
    ).rejects.toThrow('User is unavailable for analytics');
    expect(attempts).toBe(2);
    expect(await CounterLog.countDocuments({ userId: id })).toBe(0);
    expect(await UserActivityCounter.countDocuments({ userId: id })).toBe(earlierEvent ? 1 : 0);
    expect(await ActivityCounterFence.countDocuments()).toBe(0);
  });

  it.each(['deletion.purgeStartedAt', 'accountFilePurge.startedAt'])(
    'refuses an event and writes nothing once %s is set',
    async marker => {
      await User.collection.updateOne({ _id: userId }, { $set: { [marker]: new Date() } });
      await expect(logEvent(analyticsEvent())).rejects.toThrow('User is unavailable for analytics');
      expect(await CounterLog.countDocuments({ userId: id })).toBe(0);
      expect(await UserActivityCounter.countDocuments({ userId: id })).toBe(0);
      expect(await ActivityCounterFence.countDocuments()).toBe(0);
    }
  );

  it('starts a file purge only after a held counter writer commits, then refuses later events', async () => {
    const hold = holdFirstEvent();
    const writer = logEvent(analyticsEvent());
    let claiming: ReturnType<typeof claimAccountFilePurgeLease> | undefined;
    try {
      await Promise.race([hold.inserted, writer]);
      let claimed = false;
      claiming = claimAccountFilePurgeLease(id, async () => {}, logger);
      void claiming.then(() => (claimed = true));
      await vi.waitFor(
        async () =>
          expect(await User.exists({ _id: userId, 'accountFilePurge.startedAt': { $ne: null } })).toBeTruthy(),
        { timeout: 5000 }
      );
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(claimed).toBe(false);
      hold.release();
      await writer;
      await claiming;
      expect(await CounterLog.countDocuments({ userId: id })).toBe(1);
      await expect(logEvent(analyticsEvent())).rejects.toThrow('User is unavailable for analytics');
      expect(await CounterLog.countDocuments({ userId: id })).toBe(1);
    } finally {
      hold.release();
      await Promise.allSettled([writer, ...(claiming ? [claiming] : [])]);
    }
  });

  it('deletes a real persona while retaining anonymous counters that real reports can admit', async () => {
    const personaName = 'persona-counter-1234567890';
    const personaEmail = 'persona-counter@example.test';
    await User.collection.updateOne(
      { _id: userId },
      { $set: { username: personaName, email: personaEmail, isPersona: true, isAdmin: false } }
    );
    const otherId = new mongoose.Types.ObjectId();
    await User.collection.insertOne({ _id: otherId, username: 'remaining-person', email: 'remaining@example.test' });
    await CounterLog.collection.insertMany([
      {
        userId: id,
        userName: personaName,
        counterName: 'Model Started',
        counterValue: 1,
        datetime: new Date('2026-12-02T12:00:00Z'),
        metadata: { userId: id, email: personaEmail },
      },
      {
        userId: String(otherId),
        userName: 'remaining-person',
        counterName: 'Model Started',
        counterValue: 1,
        datetime: new Date('2026-12-02T12:00:00Z'),
      },
    ]);
    const request = {
      logger: new Logger(),
      user: { id: String(otherId), username: 'admin', name: 'Admin', isAdmin: true },
      headers: {},
      url: '/api/v1/personas/' + id,
    } as unknown as Parameters<typeof deletePersonaAccount>[0];
    await deletePersonaAccount(request, { id, username: personaName, email: personaEmail }, 'Remove test persona');

    expect(await User.exists({ _id: userId })).toBeNull();
    const retained = await CounterLog.findOne({ userId: DELETED_USER_ID }).lean();
    expect(retained).toMatchObject({
      counterName: 'Model Started',
      counterValue: 1,
      metadata: { userId: DELETED_USER_ID, email: DELETED_USER_EMAIL },
    });
    expect(retained?.userName).toBe(DELETED_USER_NAME);
    expect(await CounterLog.countDocuments()).toBe(2);
    const [metrics] = await counterLogRepository.metricsByDate('2026-12-02', undefined, 3);
    expect(metrics.privacySubjectIds).toEqual([String(otherId)]);
    await expect(
      admitActivityReportSubjects(String(new mongoose.Types.ObjectId()), metrics.privacySubjectIds ?? [])
    ).resolves.toBeUndefined();
    expect(await User.exists({ _id: otherId })).not.toBeNull();
  });

  it('erases the current counter email when it changed after the billing snapshot', async () => {
    const currentEmail = 'changed-before-delete@example.test';
    await CounterLog.collection.insertOne({
      userId: id,
      userName: 'erase-me',
      counterName: 'Model Started',
      counterValue: 1,
      datetime: new Date(),
      metadata: { email: currentEmail },
    });
    vi.mocked(readAccountSubscriptionCustomerIds).mockImplementationOnce(async () => {
      await User.collection.updateOne({ _id: userId }, { $set: { email: currentEmail } });
      return [];
    });
    await erase();
    expect(await CounterLog.findOne().lean()).toMatchObject({
      userId: DELETED_USER_ID,
      metadata: { email: DELETED_USER_EMAIL },
    });
  });

  it('rolls counter anonymization back with a failed User deletion and safely retries', async () => {
    await CounterLog.collection.insertOne({
      userId: id,
      userName: 'erase-me',
      counterName: 'Model Started',
      counterValue: 1,
      datetime: new Date(),
    });
    await expect(
      erase(async () => {
        throw new Error('audit failed after counter erasure');
      })
    ).rejects.toThrow('audit failed after counter erasure');
    expect(await User.exists({ _id: userId })).not.toBeNull();
    expect(await CounterLog.findOne().lean()).toMatchObject({ userId: id, userName: 'erase-me', counterValue: 1 });
    await erase();
    expect(await User.exists({ _id: userId })).toBeNull();
    expect(await CounterLog.findOne().lean()).toMatchObject({ userId: DELETED_USER_ID, counterValue: 1 });
  });

  it('commits the stored confirmation with the actual user deletion transaction', async () => {
    const idHash = erasureIdHash(id);
    await erase(() =>
      accountDeletionNoticeRepository.record({ idHash, email: 'erase-me@example.test', now: new Date() })
    );
    expect(await User.collection.countDocuments({ _id: userId })).toBe(0);
    expect(await accountDeletionNoticeRepository.find(idHash)).toMatchObject({
      email: 'erase-me@example.test',
      attempts: 0,
    });
    expect(await accountDeletionNoticeRepository.claimDue(idHash, new Date())).not.toBeNull();
    expect(JSON.stringify(await ErasureRecordModel.find().lean())).not.toContain('erase-me@example.test');
  });

  it('rolls the confirmation back with the actual delete if a later audit step fails', async () => {
    const idHash = erasureIdHash(id);
    await expect(
      erase(async () => {
        await accountDeletionNoticeRepository.record({ idHash, email: 'erase-me@example.test', now: new Date() });
        throw new Error('audit failed after notice');
      })
    ).rejects.toThrow('audit failed after notice');
    expect(await User.collection.countDocuments({ _id: userId })).toBe(1);
    expect(await accountDeletionNoticeRepository.find(idHash)).toBeNull();
    expect(await ErasureRecordModel.countDocuments()).toBe(0);
  });

  it('commits the hash-only record with the delete', async () => {
    await erase();
    expect(await User.collection.countDocuments({ _id: userId })).toBe(0);
    expect(await FeedbackNoteModel.countDocuments()).toBe(0);
    expect(await OrganizationRetentionEstimate.countDocuments({ actorUserId: id })).toBe(0);
    expect((await OrganizationGeneratedObject.findOne({}).lean())?.userId).toBe('deleted-account');
    expect(await FeedbackAiModel.countDocuments()).toBe(0);
    expect(await OrgAdminNotificationPrefModel.countDocuments()).toBe(0);
    expect(await OrgAlertNotificationModel.countDocuments()).toBe(0);
    expect(await Inbox.collection.countDocuments({ organizationAlert: true })).toBe(0);
    expect(await Inbox.collection.countDocuments({ message: 'ordinary retained' })).toBe(1);
    const records = await ErasureRecordModel.find().lean();
    expect(records).toHaveLength(1);
    expect(records[0].idHash).toBe(erasureIdHash(id));
    const stored = JSON.stringify(records[0]);
    expect(stored).not.toContain(id);
    expect(stored).not.toContain('erase-me');
  });

  it('rolls the record back with the delete when a later step throws', async () => {
    await expect(
      erase(async () => {
        throw new Error('audit failed');
      })
    ).rejects.toThrow('audit failed');
    expect(await User.collection.countDocuments({ _id: userId })).toBe(1);
    expect(await ErasureRecordModel.countDocuments()).toBe(0);
    expect(await FeedbackNoteModel.countDocuments()).toBe(1);
    expect(await FeedbackAiModel.countDocuments()).toBe(1);
    expect(await OrgAdminNotificationPrefModel.countDocuments()).toBe(1);
    expect(await OrgAlertNotificationModel.countDocuments()).toBe(1);
    expect(await Inbox.collection.countDocuments({ organizationAlert: true })).toBe(1);
    expect(await OrganizationRetentionEstimate.countDocuments({ actorUserId: id })).toBe(1);
    expect((await OrganizationGeneratedObject.findOne({}).lean())?.userId).toBe(id);
  });
  it('keeps the user and erasure retry anchor when AI deletion fails, then retries', async () => {
    const failure = vi.spyOn(FeedbackAiModel, 'deleteMany').mockImplementationOnce(() => {
      throw new Error('AI cleanup failed');
    });
    try {
      await expect(erase()).rejects.toThrow('AI cleanup failed');
    } finally {
      failure.mockRestore();
    }
    expect(await User.collection.countDocuments({ _id: userId })).toBe(1);
    expect(await FeedbackAiModel.countDocuments()).toBe(1);
    expect(await ErasureRecordModel.countDocuments()).toBe(0);
    await erase();
    expect(await User.collection.countDocuments({ _id: userId })).toBe(0);
    expect(await FeedbackAiModel.countDocuments()).toBe(0);
    expect(await ErasureRecordModel.countDocuments()).toBe(1);
  });
  it('removes only alert-owned references during the actual admin deletion path', async () => {
    await hardDeleteUser(id, { deletedBy: 'admin', initiatedBy: 'admin', logger }, users => users.delete(id));
    expect(await User.collection.countDocuments({ _id: userId })).toBe(0);
    expect(await OrgAdminNotificationPrefModel.countDocuments()).toBe(0);
    expect(await OrgAlertNotificationModel.countDocuments()).toBe(0);
    expect(await Inbox.collection.countDocuments({ organizationAlert: true })).toBe(0);
    expect(await Inbox.collection.countDocuments({ message: 'ordinary retained' })).toBe(1);
  });
  it('aborts User and token deletion when immutable creator redaction fails, then retries', async () => {
    const failure = vi
      .spyOn(OrganizationGeneratedObject.collection, 'updateMany')
      .mockRejectedValueOnce(new Error('retention cleanup failed'));
    try {
      await expect(erase()).rejects.toThrow('retention cleanup failed');
    } finally {
      failure.mockRestore();
    }
    expect(await User.exists({ _id: userId })).not.toBeNull();
    expect(await OrganizationRetentionEstimate.countDocuments({ actorUserId: id })).toBe(1);
    expect((await OrganizationGeneratedObject.findOne({}).lean())?.userId).toBe(id);
    await erase();
    expect(await User.exists({ _id: userId })).toBeNull();
    expect((await OrganizationGeneratedObject.findOne({}).lean())?.userId).toBe('deleted-account');
  });
});
