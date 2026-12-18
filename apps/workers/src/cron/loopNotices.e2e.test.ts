import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import {
  adminSettingsRepository,
  Inbox,
  inboxRepository,
  Loop,
  loopRepository,
  WorkItem,
  workItemRepository,
} from '@bike4mind/database';
import type { Logger } from '@bike4mind/observability';

/**
 * Real-Mongo tests for the loop notice sweep, driven through the scheduler tick so the
 * EnableLoops gate is covered too. Seeded loops are never due, so the tick dispatches nothing.
 */

vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('@bike4mind/server-utils/utils/config', () => ({ Config: {} }));
vi.mock('@bike4mind/server-utils/utils/startAgentExecution', () => ({ startAgentExecution: vi.fn() }));

import { runLoopSchedulerTick, USER_BUDGET_PAUSE_REASON } from './loopScheduler';
import {
  MAX_ALARMED_LOOPS_READ,
  MAX_BLOCKED_TICKETS_READ,
  MAX_NOTICE_LOOPS_READ,
  MAX_URGENT_TICKETS_READ,
} from './loopNotices';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const NOW = new Date('2026-10-29T12:00:00Z');
let loopsEnabled: boolean;

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
  await Inbox.syncIndexes();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
beforeEach(() => {
  loopsEnabled = true;
  vi.spyOn(adminSettingsRepository, 'getSettingsValue').mockImplementation(
    (async (key: string) => key === 'EnableLoops' && loopsEnabled) as never
  );
});
afterEach(async () => {
  await Promise.all([Loop.deleteMany({}), WorkItem.deleteMany({}), Inbox.collection.deleteMany({})]);
  vi.restoreAllMocks();
});

const createLoop = async (overrides: Record<string, unknown> = {}) =>
  (
    await Loop.create({
      userId: 'owner-1',
      name: 'Digest',
      goal: 'Summarize the inbox',
      model: 'claude-sonnet-5',
      sessionId: 'session-1',
      intervalMinutes: 15,
      tools: [],
      status: 'paused',
      ...overrides,
    })
  ).toJSON();

const blockedTicket = async (loopId: string, overrides: Record<string, unknown> = {}) =>
  (
    await WorkItem.create({
      userId: 'owner-1',
      loopId,
      stage: 'todo',
      title: 'Approve the spend',
      status: 'blocked',
      statusReason: 'needs a yes',
      dependencies: [],
      ...overrides,
    })
  ).toJSON();

const tick = () => runLoopSchedulerTick(NOW, logger);
const openNotices = () => Inbox.find({ deletedAt: null }).lean();

describe('loop notices', () => {
  it.each([
    ['paused', 'Out of credits', 'paused'],
    ['needs_you', 'The notebook is gone', 'needs you'],
    ['error', 'Run failed 3 times', 'stopped with an error'],
  ])('opens one notice for a %s loop with a reason', async (status, statusReason, phrase) => {
    const loop = await createLoop({ status, statusReason });
    await tick();
    const create = vi.spyOn(inboxRepository, 'createKeyedNotice');
    await tick();
    // A held key is skipped before any insert, not left to the unique index to refuse.
    expect(create).not.toHaveBeenCalled();

    const notices = await openNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      userId: 'SYSTEM',
      receiverId: 'owner-1',
      type: 'loop',
      sourceKey: `loop:${loop.id}:status:${status}`,
      link: `/loops/${loop.id}`,
      title: `Loop "Digest" ${phrase}`,
    });
    expect(notices[0].message).toContain(statusReason);
  });

  it('opens one notice per user for loops paused by the all-loops budget, and resolves it on resume', async () => {
    const paused = { status: 'paused', statusReason: USER_BUDGET_PAUSE_REASON, autoResume: 'budget' };
    await createLoop({ ...paused, nextRunAt: new Date(NOW.getTime() + 3_600_000) });
    await createLoop({ ...paused, nextRunAt: new Date(NOW.getTime() + 3_600_000) });
    await tick();

    const notices = await openNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ sourceKey: 'loop:user:owner-1:budget', receiverId: 'owner-1', link: '/loops' });

    await Loop.updateMany(
      {},
      {
        $set: { status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) },
        $unset: { statusReason: '', autoResume: '' },
      }
    );
    await tick();
    expect(await openNotices()).toHaveLength(0);
  });

  it('stays silent for an owner pause, a live loop and a draft', async () => {
    await createLoop({ status: 'paused' });
    await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
    await createLoop({ status: 'draft' });
    await tick();
    expect(await openNotices()).toHaveLength(0);
  });

  it('reads only loops needing their owner, newest first, so owner pauses never fill the read', async () => {
    const older = await createLoop({ status: 'needs_you', statusReason: 'Needs a look' });
    await createLoop({ status: 'paused' });
    const newer = await createLoop({ status: 'paused', statusReason: 'Out of credits' });
    await Loop.collection.updateOne({ _id: new mongoose.Types.ObjectId(older.id) }, { $set: { updatedAt: NOW } });
    await Loop.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(newer.id) },
      { $set: { updatedAt: new Date(NOW.getTime() + 1000) } }
    );
    const find = vi.spyOn(loopRepository, 'find');
    await tick();
    const read = find.mock.calls.findIndex(([, options]) => options?.limit === MAX_NOTICE_LOOPS_READ);
    const loops = await find.mock.results[read].value;
    expect(loops.map((loop: { id: string }) => loop.id)).toEqual([newer.id, older.id]);
  });

  it('keeps an open alarm notice while the alarmed-loop read is truncated', async () => {
    const future = new Date(NOW.getTime() + 60_000);
    const alarm = (executionId: string) => ({ kind: 'long_run', reason: 'Running long', since: NOW, executionId });
    const first = await createLoop({ status: 'live', nextRunAt: future, alarm: alarm('exec-1') });
    const other = await createLoop({ status: 'live', nextRunAt: future, alarm: alarm('exec-2') });
    await tick();
    expect((await openNotices()).map(n => n.sourceKey)).toContain(`loop:${first.id}:alarm:long_run`);

    vi.spyOn(loopRepository, 'listAlarmed').mockResolvedValue(Array(MAX_ALARMED_LOOPS_READ).fill(other));
    await tick();
    expect((await openNotices()).map(n => n.sourceKey)).toContain(`loop:${first.id}:alarm:long_run`);
  });

  it('leaves the notice sweep to the next tick when little Lambda time is left', async () => {
    await createLoop({ status: 'error', statusReason: 'Run failed 3 times' });
    await runLoopSchedulerTick(NOW, logger, () => 5_000);
    expect(await openNotices()).toHaveLength(0);
    await tick();
    expect(await openNotices()).toHaveLength(1);
  });

  it('writes nothing with EnableLoops off', async () => {
    loopsEnabled = false;
    const loop = await createLoop({ status: 'error', statusReason: 'x' });
    await blockedTicket(loop.id);
    await tick();
    expect(await Inbox.countDocuments({})).toBe(0);
  });

  it('opens one notice per blocked ticket, linking its run when it has one', async () => {
    const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
    const plain = await blockedTicket(loop.id);
    const ran = await blockedTicket(loop.id, { executionId: 'exec-9', title: 'Log in' });
    await tick();
    await tick();

    const notices = await openNotices();
    expect(notices).toHaveLength(2);
    const byKey = Object.fromEntries(notices.map(n => [n.sourceKey, n]));
    expect(byKey[`loop:${loop.id}:ticket:${plain.id}`]).toMatchObject({
      link: `/loops/${loop.id}`,
      title: 'Loop "Digest": ticket blocked - Approve the spend',
    });
    expect(byKey[`loop:${loop.id}:ticket:${plain.id}`].message).toContain('needs a yes');
    expect(byKey[`loop:${loop.id}:ticket:${ran.id}`].link).toBe(`/loops/${loop.id}?run=exec-9`);
  });

  it('sends no notice for a ticket parked on its dependencies, and resolves one when a block becomes a park', async () => {
    const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
    const dep = await blockedTicket(loop.id, { status: 'open', statusReason: undefined, title: 'Dep' });
    await blockedTicket(loop.id, { blockedOn: 'dependencies', dependencies: [dep.id] });
    const plain = await blockedTicket(loop.id, { dependencies: [dep.id] });
    await tick();
    expect((await openNotices()).map(n => n.sourceKey)).toEqual([`loop:${loop.id}:ticket:${plain.id}`]);

    await WorkItem.updateOne({ _id: plain.id }, { $set: { blockedOn: 'dependencies' } });
    await tick();
    expect(await openNotices()).toHaveLength(0);
  });

  it('resolves the notice when the loop goes live again, and reopens on recurrence', async () => {
    const loop = await createLoop({ status: 'paused', statusReason: 'Out of credits' });
    await tick();
    await Loop.updateOne(
      { _id: loop.id },
      { $set: { status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) }, $unset: { statusReason: '' } }
    );
    await tick();
    expect(await openNotices()).toHaveLength(0);

    await Loop.updateOne({ _id: loop.id }, { $set: { status: 'paused', statusReason: 'Out of credits' } });
    await tick();
    expect(await openNotices()).toHaveLength(1);
    expect(await Inbox.collection.countDocuments({})).toBe(2);
  });

  it('tells the owner what to do about a pause the scheduler lifts itself', async () => {
    await createLoop({ statusReason: 'Daily budget reached; resumes 00:00 UTC', autoResume: 'budget' });
    await createLoop({ name: 'Other', statusReason: 'Out of credits', autoResume: 'credits' });
    await tick();
    const messages = (await openNotices()).map(n => n.message.split('\n')[1]).sort();
    expect(messages).toEqual([
      'It resumes by itself once the account has credits.',
      'Raise the budget and set it live to run sooner.',
    ]);
  });

  it('replaces the notice when the status changes', async () => {
    const loop = await createLoop({ status: 'paused', statusReason: 'Out of credits' });
    await tick();
    await Loop.updateOne({ _id: loop.id }, { $set: { status: 'error', statusReason: 'Run failed' } });
    await tick();
    expect((await openNotices()).map(n => n.sourceKey)).toEqual([`loop:${loop.id}:status:error`]);
  });

  it('resolves ticket notices on unblock, close, ticket delete and loop delete', async () => {
    const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
    const other = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
    const unblocked = await blockedTicket(loop.id);
    const closed = await blockedTicket(loop.id);
    const deleted = await blockedTicket(loop.id);
    await blockedTicket(other.id);
    await tick();
    expect(await openNotices()).toHaveLength(4);

    await WorkItem.updateOne({ _id: unblocked.id }, { $set: { status: 'open' }, $unset: { statusReason: '' } });
    await WorkItem.updateOne({ _id: closed.id }, { $set: { status: 'closed', stage: 'done' } });
    await workItemRepository.softDeleteForUser(deleted.id, 'owner-1');
    await Loop.deleteOne({ _id: other.id });
    await tick();
    expect(await openNotices()).toHaveLength(0);
  });

  it('does not re-send a notice the owner deleted, until the cause clears and recurs', async () => {
    const loop = await createLoop({ status: 'paused', statusReason: 'Out of credits' });
    await tick();
    const [notice] = await openNotices();
    await inboxRepository.deleteByReceiverId('owner-1', notice._id.toString());
    await tick();
    expect(await openNotices()).toHaveLength(0);

    await Loop.updateOne(
      { _id: loop.id },
      { $set: { status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) }, $unset: { statusReason: '' } }
    );
    await tick();
    await Loop.updateOne({ _id: loop.id }, { $set: { status: 'paused', statusReason: 'Out of credits' } });
    await tick();
    expect(await openNotices()).toHaveLength(1);
  });

  it('keeps the open notice when only the reason text changes', async () => {
    const loop = await createLoop({ status: 'error', statusReason: 'Run failed' });
    await tick();
    await Loop.updateOne({ _id: loop.id }, { $set: { statusReason: 'Run failed again' } });
    await tick();
    const notices = await openNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('Run failed\n');
  });

  describe('service level', () => {
    // The sweep reads the wall clock, so ages are relative to it.
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
    const urgent = (loopId: string, overrides: Record<string, unknown> = {}) =>
      blockedTicket(loopId, {
        status: 'open',
        statusReason: undefined,
        title: 'Fix login',
        priority: 'p0',
        prioritySetAt: hoursAgo(5),
        ...overrides,
      });
    const staleKey = (loopId: string, ticketId: string) => `loop:${loopId}:ticket:${ticketId}:stale`;
    const keys = async () => (await openNotices()).map(notice => notice.sourceKey).sort();

    it('flags a p0 waiting past 4h but not one at 3h, and honours the loop override', async () => {
      const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
      const late = await urgent(loop.id);
      await urgent(loop.id, { prioritySetAt: hoursAgo(3) });
      const strict = await createLoop({ serviceLevelHours: { p0: 2 }, sessionId: 's-2' });
      const strictTicket = await urgent(strict.id, { prioritySetAt: hoursAgo(3) });
      await tick();

      expect(await keys()).toEqual([staleKey(loop.id, late.id), staleKey(strict.id, strictTicket.id)].sort());
      const notice = await Inbox.findOne({ sourceKey: staleKey(loop.id, late.id) }).lean();
      expect(notice).toMatchObject({
        title: 'Loop "Digest": p0 ticket waiting 5h - Fix login',
        link: `/loops/${loop.id}`,
        receiverId: 'owner-1',
      });
    });

    it('resolves the notice on a fresh priority, a drop to p2 and a close', async () => {
      const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
      const [a, b, c] = await Promise.all([urgent(loop.id), urgent(loop.id), urgent(loop.id)]);
      await tick();
      expect(await keys()).toHaveLength(3);

      await WorkItem.updateOne({ _id: a.id }, { $set: { prioritySetAt: new Date() } });
      await WorkItem.updateOne({ _id: b.id }, { $set: { priority: 'p2' } });
      await WorkItem.updateOne({ _id: c.id }, { $set: { status: 'closed', stage: 'done' } });
      await tick();
      expect(await keys()).toEqual([]);
    });

    it('gives an owner-blocked p0 only its blocked notice, and an epic none; a p0 parked on deps still counts', async () => {
      const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
      const blocked = await urgent(loop.id, { status: 'blocked', statusReason: 'needs a yes' });
      // An open dependency, so the reopen sweep leaves both parked.
      const dep = await urgent(loop.id, { priority: 'p2', title: 'Dep' });
      const waiting = { status: 'blocked', blockedOn: 'dependencies', dependencies: [dep.id] };
      await urgent(loop.id, { ...waiting, epic: true });
      const parked = await urgent(loop.id, waiting);
      await tick();

      expect(await keys()).toEqual([`loop:${loop.id}:ticket:${blocked.id}`, staleKey(loop.id, parked.id)].sort());
    });

    it('keeps an overdue notice while the urgent read is full, instead of resolving it', async () => {
      const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
      const late = await urgent(loop.id);
      await tick();
      expect(await keys()).toEqual([staleKey(loop.id, late.id)]);

      // A full read that leaves the breaching ticket out (others filled the window).
      const fresh = await urgent(loop.id, { prioritySetAt: new Date() });
      vi.spyOn(workItemRepository, 'listUrgentForLoops').mockResolvedValue(
        Array.from({ length: MAX_URGENT_TICKETS_READ }, () => fresh)
      );
      await tick();
      expect(await keys()).toEqual([staleKey(loop.id, late.id)]);
    });
  });

  it('keeps a blocked-ticket notice while the blocked read is full, instead of resolving it', async () => {
    const loop = await createLoop({ status: 'live', nextRunAt: new Date(NOW.getTime() + 60_000) });
    const first = await blockedTicket(loop.id);
    await tick();
    expect((await openNotices()).map(n => n.sourceKey)).toEqual([`loop:${loop.id}:ticket:${first.id}`]);

    const other = await blockedTicket(loop.id, { title: 'Other' });
    const find = workItemRepository.find.bind(workItemRepository);
    vi.spyOn(workItemRepository, 'find').mockImplementation(async (filter, options) =>
      filter.status === 'blocked' && options?.limit === MAX_BLOCKED_TICKETS_READ
        ? Array.from({ length: MAX_BLOCKED_TICKETS_READ }, () => other)
        : find(filter, options)
    );
    await tick();
    expect((await openNotices()).map(n => n.sourceKey).sort()).toEqual(
      [`loop:${loop.id}:ticket:${first.id}`, `loop:${loop.id}:ticket:${other.id}`].sort()
    );
  });

  it('a failed sync is logged and does not fail the tick', async () => {
    await createLoop({ status: 'error', statusReason: 'Run failed' });
    vi.spyOn(inboxRepository, 'listKeyed').mockRejectedValue(new Error('boom'));
    await tick();
    expect(logger.error).toHaveBeenCalledWith('[Loops] Notice sync failed', expect.any(Error));
  });
});
