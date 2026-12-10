import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { LOOPS_PER_USER_MAX } from '@bike4mind/common';
import { Loop, loopRepository } from './LoopModel';

const USER = 'user-1';
const LEASE_MS = 5 * 60 * 1000;

const later = (at: Date) => new Date(at.getTime() + 60_000);

const create = async (overrides: Record<string, unknown> = {}) => {
  const doc = await Loop.create({
    userId: USER,
    name: 'Digest',
    goal: 'Summarize the inbox',
    model: 'claude-sonnet-5',
    sessionId: 'session-1',
    intervalMinutes: 15,
    ...overrides,
  });
  return doc.toJSON();
};

describe('LoopRepository', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await createMongoServer();
    await mongoose.connect(mongoServer.getUri());
    await Loop.syncIndexes();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer?.stop();
  });

  afterEach(async () => {
    await Loop.deleteMany({});
  });

  it('applies defaults', async () => {
    const loop = await create();
    expect(loop).toMatchObject({
      status: 'draft',
      stages: ['todo', 'doing', 'done'],
      tools: [],
      memory: { notes: '', nextAction: '' },
      runCount: 0,
      consecutiveFailures: 0,
    });
  });

  it('loads a loop with no stageConfig and rejects an unknown runner', async () => {
    expect((await create()).stageConfig).toBeUndefined();
    const withConfig = await create({ stageConfig: [{ stage: 'doing', runner: 'desktop', tools: ['web_search'] }] });
    expect(withConfig.stageConfig).toEqual([{ stage: 'doing', runner: 'desktop', tools: ['web_search'] }]);
    await expect(create({ stageConfig: [{ stage: 'doing', runner: 'laptop' }] })).rejects.toThrow(/runner/);
  });

  it('keeps a stage agentId and skills', async () => {
    const stageConfig = [{ stage: 'doing', agentId: 'a1', skills: ['s1', 's2'] }];
    const created = await create({ stageConfig });
    expect((await Loop.findById(created.id))?.toJSON().stageConfig).toEqual(stageConfig);
  });

  it('rejects an interval under 5 minutes or a fractional one', async () => {
    await expect(create({ intervalMinutes: 4 })).rejects.toThrow(/intervalMinutes/);
    await expect(create({ intervalMinutes: 5.5 })).rejects.toThrow(/intervalMinutes/);
  });

  it('rejects a budget of 0 or below', async () => {
    await expect(create({ budgetCreditsPerDay: 0 })).rejects.toThrow(/budgetCreditsPerDay/);
    await expect(create({ budgetCreditsPerDay: -1 })).rejects.toThrow(/budgetCreditsPerDay/);
    expect((await create({ budgetCreditsPerDay: 0.5 })).budgetCreditsPerDay).toBe(0.5);
  });

  it('lists at most LOOPS_PER_USER_MAX loops for a user, newest first', async () => {
    const base = Date.parse('2026-10-30T00:00:00Z');
    await Loop.collection.insertMany(
      Array.from({ length: LOOPS_PER_USER_MAX + 1 }, (_, i) => ({
        userId: USER,
        name: `Loop ${i}`,
        updatedAt: new Date(base + i * 1000),
      }))
    );
    const listed = await loopRepository.listForUser(USER);
    expect(listed).toHaveLength(LOOPS_PER_USER_MAX);
    expect(listed[0].name).toBe(`Loop ${LOOPS_PER_USER_MAX}`);
  });

  it('counts every loop a user has, past the list limit', async () => {
    await Loop.collection.insertMany(
      Array.from({ length: LOOPS_PER_USER_MAX + 1 }, (_, i) => ({ userId: USER, name: `Loop ${i}` }))
    );
    await create({ userId: 'user-2' });
    expect(await loopRepository.countForUser(USER)).toBe(LOOPS_PER_USER_MAX + 1);
  });

  describe('auto-paused loops', () => {
    const now = new Date('2026-10-30T00:00:00Z');

    it('lists due budget-paused and credit-paused loops, least recently checked first, up to the limit', async () => {
      const budget = await create({
        status: 'paused',
        autoResume: 'budget',
        statusReason: 'Daily budget reached',
        nextRunAt: now,
      });
      await create({ status: 'paused', autoResume: 'budget', nextRunAt: new Date(now.getTime() + 1) });
      const creditsA = await create({
        status: 'paused',
        autoResume: 'credits',
        nextRunAt: new Date(now.getTime() - 2),
      });
      const creditsB = await create({
        status: 'paused',
        autoResume: 'credits',
        nextRunAt: new Date(now.getTime() - 1),
      });
      await create({ status: 'paused' });
      await create({ status: 'live' });
      const ids = async (limit: number) => (await loopRepository.listAutoPaused(now, limit)).map(loop => loop.id);
      expect(await ids(10)).toEqual([budget.id, creditsA.id, creditsB.id]);
      expect(await ids(1)).toEqual([budget.id, creditsA.id]);

      await loopRepository.deferCreditsResumeCheck(creditsA.id, now);
      expect(await ids(1)).toEqual([budget.id, creditsB.id]);
    });

    it('resumeAutoPaused only matches a paused loop with the same autoResume', async () => {
      const loop = await create({ status: 'paused', autoResume: 'budget', statusReason: 'Daily budget reached' });
      const owner = await create({ status: 'paused' });

      expect(await loopRepository.resumeAutoPaused(loop.id, 'credits', now)).toBe(false);
      expect(await loopRepository.resumeAutoPaused(owner.id, 'budget', now)).toBe(false);
      expect(await loopRepository.resumeAutoPaused(loop.id, 'budget', now)).toBe(true);
      expect(await loopRepository.resumeAutoPaused(loop.id, 'budget', now)).toBe(false);

      const resumed = await loopRepository.findById(loop.id);
      expect(resumed).toMatchObject({ status: 'live', nextRunAt: now });
      expect(resumed?.autoResume).toBeUndefined();
      expect(resumed?.statusReason).toBeUndefined();

      const tickets = await create({ status: 'paused', autoResume: 'budget', nextRunAt: now });
      expect(await loopRepository.resumeAutoPaused(tickets.id, 'budget', null)).toBe(true);
      const notDue = await loopRepository.findById(tickets.id);
      expect(notDue?.status).toBe('live');
      expect(notDue?.nextRunAt).toBeUndefined();
      expect((await loopRepository.findById(owner.id))?.status).toBe('paused');
    });
  });

  it('declares the scheduler and list indexes', async () => {
    const keys = (await Loop.collection.indexes()).map(index => index.key);
    expect(keys).toEqual(
      expect.arrayContaining([{ status: 1, nextRunAt: 1 }, { activeExecutionIds: 1 }, { userId: 1, updatedAt: -1 }])
    );
  });

  describe('claimDue', () => {
    const now = new Date('2026-10-29T12:00:00Z');
    const past = new Date(now.getTime() - 1000);

    it('lets exactly one of two parallel claims win', async () => {
      await create({ status: 'live', nextRunAt: past });
      const [a, b] = await Promise.all([
        loopRepository.claimDue(now, LEASE_MS),
        loopRepository.claimDue(now, LEASE_MS),
      ]);
      expect([a, b].filter(Boolean)).toHaveLength(1);
    });

    it('claims a loop with a free lane and skips one with every lane busy', async () => {
      const free = await create({ status: 'live', nextRunAt: past, maxConcurrent: 2, activeExecutionIds: ['a'] });
      await create({ status: 'live', nextRunAt: past, maxConcurrent: 2, activeExecutionIds: ['b', 'c'] });
      await create({ status: 'live', nextRunAt: past, maxConcurrent: 1, activeExecutionIds: ['d'] });
      expect((await loopRepository.claimDue(now, LEASE_MS))?.id).toBe(free.id);
      expect(await loopRepository.claimDue(now, LEASE_MS)).toBeNull();
    });

    it('skips loops that are not live, not due, leased or have a run in flight', async () => {
      await create({ status: 'paused', nextRunAt: past });
      await create({ status: 'live', nextRunAt: new Date(now.getTime() + 1000) });
      await create({ status: 'live', nextRunAt: past, leaseUntil: new Date(now.getTime() + 1000) });
      await create({ status: 'live', nextRunAt: past, activeExecutionIds: ['exec-1'] });
      expect(await loopRepository.claimDue(now, LEASE_MS)).toBeNull();
    });

    it('skips the ids it is told to', async () => {
      const loop = await create({ status: 'live', nextRunAt: past });
      expect(await loopRepository.claimDue(now, LEASE_MS, [loop.id])).toBeNull();
    });

    it('reclaims a loop whose lease has expired', async () => {
      await create({ status: 'live', nextRunAt: past, leaseUntil: past });
      expect(await loopRepository.claimDue(now, LEASE_MS)).not.toBeNull();
    });
  });

  it('folds a run once and pulls it from activeExecutionIds', async () => {
    const loop = await create({ status: 'live', activeExecutionIds: ['exec-1'] });
    const update = { $inc: { runCount: 1 } };

    expect(await loopRepository.foldRun(loop.id, 'exec-1', update)).toBe(true);
    expect(await loopRepository.foldRun(loop.id, 'exec-1', update)).toBe(false);

    const after = await loopRepository.findByIdAndUserId(loop.id, USER);
    expect(after?.runCount).toBe(1);
    expect(after?.activeExecutionIds).toEqual([]);
  });

  it('foldRun pulls only its own lane', async () => {
    const loop = await create({ status: 'live', maxConcurrent: 2, activeExecutionIds: ['a', 'b'] });
    expect(await loopRepository.foldRun(loop.id, 'a', {})).toBe(true);
    expect(await loopRepository.foldRun(loop.id, 'a', {})).toBe(false);
    expect((await loopRepository.findById(loop.id))?.activeExecutionIds).toEqual(['b']);
  });

  describe('foldRun on a loop paused while another lane ran', () => {
    const now = new Date('2026-10-29T12:00:00Z');
    const midnight = new Date('2026-10-30T00:00:00Z');

    // Lane B's claim hit the loop budget while lane A was still running.
    const pausedForBudget = async () => {
      const loop = await create({
        status: 'live',
        nextRunAt: new Date(now.getTime() - 1000),
        maxConcurrent: 2,
        activeExecutionIds: ['a'],
      });
      expect((await loopRepository.claimDue(now, LEASE_MS))?.id).toBe(loop.id);
      const pause = {
        status: 'paused',
        autoResume: 'budget',
        statusReason: 'Daily budget reached',
        nextRunAt: midnight,
      };
      expect(await loopRepository.updateForUser(loop.id, USER, { ...pause, leaseUntil: null }, 'live')).not.toBeNull();
      return loop;
    };

    it('keeps the pause and its resume time when the lane unsets them', async () => {
      const loop = await pausedForBudget();
      const folded = await loopRepository.foldRun(loop.id, 'a', {
        $set: { lastRunAt: now, idleStreak: 0 },
        $inc: { runCount: 1 },
        $unset: { statusReason: '', nextRunAt: '' },
      });
      expect(folded).toBe(true);
      expect(await loopRepository.findById(loop.id)).toMatchObject({
        status: 'paused',
        autoResume: 'budget',
        statusReason: 'Daily budget reached',
        nextRunAt: midnight,
        activeExecutionIds: [],
        runCount: 1,
        lastRunAt: now,
      });
    });

    it('keeps the pause and its resume time when the lane sets new ones', async () => {
      const loop = await pausedForBudget();
      await loopRepository.foldRun(loop.id, 'a', {
        $set: { lastRunAt: now, nextRunAt: new Date(now.getTime() + 60_000), statusReason: 'Run failed' },
        $inc: { consecutiveFailures: 1 },
      });
      expect(await loopRepository.findById(loop.id)).toMatchObject({
        status: 'paused',
        statusReason: 'Daily budget reached',
        nextRunAt: midnight,
        consecutiveFailures: 1,
      });
    });

    it('still schedules a live loop', async () => {
      const loop = await create({ status: 'live', statusReason: 'Old', activeExecutionIds: ['a'] });
      const next = new Date(now.getTime() + 60_000);
      await loopRepository.foldRun(loop.id, 'a', { $set: { nextRunAt: next }, $unset: { statusReason: '' } });
      const after = await loopRepository.findById(loop.id);
      expect(after?.nextRunAt).toEqual(next);
      expect(after?.statusReason).toBeUndefined();
    });
  });

  it('rejects a maxConcurrent outside 1 to 5 or a fractional one', async () => {
    await expect(create({ maxConcurrent: 0 })).rejects.toThrow(/maxConcurrent/);
    await expect(create({ maxConcurrent: 6 })).rejects.toThrow(/maxConcurrent/);
    await expect(create({ maxConcurrent: 1.5 })).rejects.toThrow(/maxConcurrent/);
    expect((await create({ maxConcurrent: 5 })).maxConcurrent).toBe(5);
  });

  describe('memory merge', () => {
    const base = new Date('2026-11-05T10:00:00Z');
    const start = new Date('2026-11-05T10:05:00Z');
    const end = new Date('2026-11-05T10:30:00Z');
    const run = (notes: string, extra: Record<string, unknown> = {}) => ({
      notes,
      nextAction: `next ${notes}`,
      startedAt: start,
      updatedAt: end,
      ...extra,
    });
    const memoryOf = async (id: string) => (await loopRepository.findById(id))?.memory;

    it('replaces memory nothing wrote since the run started', async () => {
      const loop = await create({
        status: 'live',
        activeExecutionIds: ['a'],
        memory: { notes: 'old', nextAction: 'x', updatedAt: base },
      });
      await loopRepository.foldRun(loop.id, 'a', {}, run('mine'));
      expect(await memoryOf(loop.id)).toEqual({ notes: 'mine', nextAction: 'next mine', updatedAt: end });
    });

    it('appends after a parallel write, clips the tail and takes the nextAction', async () => {
      const later = new Date('2026-11-05T10:10:00Z');
      const loop = await create({
        status: 'live',
        activeExecutionIds: ['a'],
        memory: { notes: 'x'.repeat(3990), nextAction: 'theirs', updatedAt: later },
      });
      await loopRepository.foldRun(loop.id, 'a', {}, run('$mine', { ticketTitle: 'Fix "it"' }));
      const memory = await memoryOf(loop.id);
      const suffix = '\n\n[parallel run, ticket "Fix \\"it\\""] $mine';
      expect(memory?.notes).toHaveLength(4000);
      expect(memory?.notes.endsWith(suffix)).toBe(true);
      expect(memory?.nextAction).toBe('next $mine');
    });

    it('keeps both notes when two folds start from the same base', async () => {
      const loop = await create({
        status: 'live',
        maxConcurrent: 2,
        activeExecutionIds: ['a', 'b'],
        memory: { notes: 'base', nextAction: '', updatedAt: base },
      });
      await loopRepository.foldRun(loop.id, 'a', {}, run('first'));
      await loopRepository.foldRun(loop.id, 'b', {}, run('second'));
      expect((await memoryOf(loop.id))?.notes).toBe('first\n\n[parallel run] second');
    });

    it('foldRunnerRun merges the same way and counts the run', async () => {
      const loop = await create({ status: 'live', memory: { notes: 'base', nextAction: '', updatedAt: base } });
      await loopRepository.foldRunnerRun(loop.id, USER, run('desk'), end);
      await loopRepository.foldRunnerRun(loop.id, USER, run('cloud', { ticketTitle: 'T' }), end);
      expect(await loopRepository.findById(loop.id)).toMatchObject({
        memory: { notes: 'desk\n\n[parallel run, ticket "T"] cloud', nextAction: 'next cloud', updatedAt: end },
        runCount: 2,
        lastRunAt: end,
      });
    });
  });

  it('updateForUser unsets nulls and honours expectedStatus', async () => {
    const loop = await create({ agentId: 'agent-1', budgetCreditsPerDay: 10 });
    const cleared = await loopRepository.updateForUser(loop.id, USER, { agentId: null, budgetCreditsPerDay: null });
    expect(cleared?.agentId).toBeUndefined();
    expect(cleared?.budgetCreditsPerDay).toBeUndefined();

    expect(await loopRepository.updateForUser(loop.id, USER, { name: 'x' }, 'live')).toBeNull();
    expect((await loopRepository.updateForUser(loop.id, USER, { name: 'x' }, 'draft'))?.name).toBe('x');
  });

  it('updateForUser stores and clears the coach trial and dismissals', async () => {
    const loop = await create();
    const startedAt = new Date(1000);
    const trial = { stage: 'todo', model: 'cheap', baselineModel: 'big', tickets: 10, startedAt };
    const dismissed = [{ key: 'raise_budget', reason: 'not now', at: startedAt }];
    const set = await loopRepository.updateForUser(loop.id, USER, { coachTrial: trial, coachDismissed: dismissed });
    expect(set?.coachTrial).toEqual(trial);
    expect(set?.coachDismissed).toEqual(dismissed);
    const cleared = await loopRepository.updateForUser(loop.id, USER, { coachTrial: null, coachDismissed: null });
    expect(cleared?.coachTrial).toBeUndefined();
    expect(cleared?.coachDismissed).toBeUndefined();
  });

  it('updateForUser with guard.noTrial only applies while no trial is running', async () => {
    const loop = await create();
    const trial = { stage: 'todo', model: 'cheap', baselineModel: 'big', tickets: 10, startedAt: new Date(1000) };
    const started = await loopRepository.updateForUser(loop.id, USER, { coachTrial: trial }, undefined, {
      noTrial: true,
    });
    expect(started?.coachTrial).toEqual(trial);
    const second = await loopRepository.updateForUser(
      loop.id,
      USER,
      { coachTrial: { ...trial, stage: 'b' } },
      undefined,
      {
        noTrial: true,
      }
    );
    expect(second).toBeNull();
  });

  it('markErroredIfFailing only moves a live loop at the limit', async () => {
    const atLimit = await create({ status: 'live', consecutiveFailures: 3 });
    const below = await create({ status: 'live', consecutiveFailures: 2 });
    const paused = await create({ status: 'paused', consecutiveFailures: 3 });
    for (const loop of [atLimit, below, paused]) await loopRepository.markErroredIfFailing(loop.id, 3);

    expect((await loopRepository.findByIdAndUserId(atLimit.id, USER))?.status).toBe('error');
    expect((await loopRepository.findByIdAndUserId(below.id, USER))?.status).toBe('live');
    expect((await loopRepository.findByIdAndUserId(paused.id, USER))?.status).toBe('paused');
  });

  it('scopes reads, updates and deletes to the owner', async () => {
    const loop = await create();
    expect(await loopRepository.findByIdAndUserId(loop.id, 'user-2')).toBeNull();
    expect(await loopRepository.updateForUser(loop.id, 'user-2', { name: 'x' })).toBeNull();
    expect(await loopRepository.deleteForUser(loop.id, 'user-2')).toBe(false);
    expect(await loopRepository.deleteForUser(loop.id, USER)).toBe(true);
  });

  it('makeDueNow pulls a live loop forward and leaves others alone', async () => {
    const now = new Date();
    const later = new Date(now.getTime() + 60_000);
    const live = await create({ status: 'live', nextRunAt: later });
    const paused = await create({ status: 'paused', nextRunAt: later });
    const earlier = new Date(now.getTime() - 60_000);
    const alreadyDue = await create({ status: 'live', nextRunAt: earlier });

    expect(await loopRepository.makeDueNow(live.id, now)).toBe(true);
    expect(await loopRepository.makeDueNow(paused.id, now)).toBe(false);
    expect(await loopRepository.makeDueNow(alreadyDue.id, now)).toBe(true);

    expect((await loopRepository.findByIdAndUserId(live.id, USER))?.nextRunAt).toEqual(now);
    expect((await loopRepository.findByIdAndUserId(paused.id, USER))?.nextRunAt).toEqual(later);
    expect((await loopRepository.findByIdAndUserId(alreadyDue.id, USER))?.nextRunAt).toEqual(earlier);
  });

  it('makeDueNow ends an idle back-off even when the loop is already due', async () => {
    const now = new Date();
    const earlier = new Date(now.getTime() - 60_000);
    const loop = await create({ status: 'live', nextRunAt: earlier, idleStreak: 3 });
    const unscheduled = await create({ status: 'live', idleStreak: 1 });

    await loopRepository.makeDueNow(loop.id, now);
    await loopRepository.makeDueNow(unscheduled.id, now);

    expect(await loopRepository.findById(loop.id)).toMatchObject({
      nextRunAt: earlier,
      idleStreak: 0,
      idleResetAt: now,
    });
    expect(await loopRepository.findById(unscheduled.id)).toMatchObject({ nextRunAt: now, idleStreak: 0 });
  });

  it('endBackoff only moves a loop backing off, and never pushes its next run later', async () => {
    const now = new Date();
    const far = new Date(now.getTime() + 8 * 3_600_000);
    const soon = new Date(now.getTime() + 15 * 60_000);
    const backingOff = await create({ status: 'live', nextRunAt: far, idleStreak: 3 });
    const dueSooner = await create({ status: 'live', nextRunAt: now, idleStreak: 1 });
    const steady = await create({ status: 'live', nextRunAt: far });
    const paused = await create({ status: 'paused', autoResume: 'budget', nextRunAt: far, idleStreak: 2 });
    for (const loop of [backingOff, dueSooner, steady, paused]) await loopRepository.endBackoff(loop.id, soon);
    expect(await loopRepository.findById(paused.id)).toMatchObject({ idleStreak: 2, nextRunAt: far });
    expect(await loopRepository.findById(backingOff.id)).toMatchObject({ idleStreak: 0, nextRunAt: soon });
    expect(await loopRepository.findById(dueSooner.id)).toMatchObject({ idleStreak: 0, nextRunAt: now });
    expect(await loopRepository.findById(steady.id)).toMatchObject({ idleStreak: 0, nextRunAt: far });
    // Stamped on every live loop, so a run in flight is not folded as idle; never on the paused one.
    expect((await loopRepository.findById(steady.id))?.idleResetAt).toBeInstanceOf(Date);
    expect((await loopRepository.findById(paused.id))?.idleResetAt).toBeUndefined();
  });

  it('claimDue skips the users it is told to', async () => {
    const now = new Date();
    const past = new Date(now.getTime() - 60_000);
    await create({ status: 'live', nextRunAt: past });
    const theirs = await create({ status: 'live', nextRunAt: new Date(now.getTime() - 1000), userId: 'user-2' });
    expect((await loopRepository.claimDue(now, 60_000, [], [USER]))?.id).toBe(theirs.id);
    expect(await loopRepository.claimDue(now, 60_000, [], [USER, 'user-2'])).toBeNull();
  });

  it('countInFlight counts lanes in flight; countLanesForUser only that user', async () => {
    await create({ activeExecutionIds: ['e1'] });
    await create({ maxConcurrent: 3, activeExecutionIds: ['e2', 'e3'] });
    await create({ userId: 'user-2', activeExecutionIds: ['e4'] });
    await create({ activeExecutionIds: [] });
    await create();
    expect(await loopRepository.countInFlight()).toBe(4);
    expect(await loopRepository.countLanesForUser(USER)).toBe(3);
    expect(await loopRepository.countLanesForUser('user-3')).toBe(0);
  });

  it('listInFlight reads the loops with a lane in flight through the partial activeExecutionIds index', async () => {
    const running = await create({ activeExecutionIds: ['e1'] });
    await create({ activeExecutionIds: [] });
    await create();
    expect((await loopRepository.listInFlight()).map(loop => loop.id)).toEqual([running.id]);

    const plan = JSON.stringify(
      await Loop.find({ 'activeExecutionIds.0': { $exists: true }, activeExecutionIds: { $type: 'string' } }).explain(
        'queryPlanner'
      )
    );
    expect(plan).toContain('IXSCAN');
    expect(plan).toContain('"activeExecutionIds":1');
    const bare = JSON.stringify(await Loop.find({ 'activeExecutionIds.0': { $exists: true } }).explain('queryPlanner'));
    expect(bare).toContain('COLLSCAN');
  });

  it('deferUntil moves a live loop on and releases the lease; a non-live loop keeps its time', async () => {
    const now = new Date();
    const later = new Date(now.getTime() + 3_600_000);
    const lease = new Date(now.getTime() + 60_000);
    const live = await create({ status: 'live', nextRunAt: now, leaseUntil: lease });
    const paused = await create({ status: 'paused', nextRunAt: now, leaseUntil: lease });
    await loopRepository.deferUntil(live.id, later, now);
    await loopRepository.deferUntil(paused.id, later, now);
    const [l, p] = [await loopRepository.findById(live.id), await loopRepository.findById(paused.id)];
    expect(l).toMatchObject({ status: 'live', nextRunAt: later, hold: { kind: 'pacing', until: later, at: now } });
    expect(l?.leaseUntil).toBeUndefined();
    expect(p?.nextRunAt).toEqual(now);
    expect(p?.leaseUntil).toBeUndefined();
    expect(p?.hold).toBeUndefined();
  });

  it('deferUntil writes a p2-cap hold the same way, replacing any other hold', async () => {
    const now = new Date();
    const midnight = new Date(now.getTime() + 3_600_000);
    const loop = await create({ status: 'live', nextRunAt: now, hold: { kind: 'capacity', at: now } });
    await loopRepository.deferUntil(loop.id, midnight, now, 'priority_budget');
    expect(await loopRepository.findById(loop.id)).toMatchObject({
      nextRunAt: midnight,
      hold: { kind: 'priority_budget', until: midnight, at: now },
    });
  });

  it('stores the priority settings and validates their ranges', async () => {
    const loop = await create({
      serviceLevelHours: { p0: 2 },
      p2RunsPerDay: 3,
      triageModel: 'cheap',
      escalationModel: 'strong',
      stageConfig: [{ stage: 'todo', escalationModel: 'stage-strong' }],
    });
    expect(await loopRepository.findById(loop.id)).toMatchObject({
      serviceLevelHours: { p0: 2 },
      p2RunsPerDay: 3,
      triageModel: 'cheap',
      escalationModel: 'strong',
      stageConfig: [{ stage: 'todo', escalationModel: 'stage-strong' }],
    });
    await expect(create({ p2RunsPerDay: 1.5 })).rejects.toThrow();
  });

  describe('holds and alarms', () => {
    const now = new Date('2026-11-04T12:00:00Z');
    const earlier = new Date('2026-11-04T11:00:00Z');

    it('markDispatched and foldRun clear them', async () => {
      const loop = await create({
        status: 'live',
        hold: { kind: 'pacing', until: now, at: earlier },
        alarm: { kind: 'idle_with_work', reason: 'idle', since: earlier },
      });
      await loopRepository.markDispatched(loop.id, 'exec-1', now);
      const dispatched = await loopRepository.findById(loop.id);
      expect(dispatched?.hold).toBeUndefined();
      expect(dispatched?.alarm).toBeUndefined();

      expect(dispatched?.activeExecutionIds).toEqual(['exec-1']);

      await loopRepository.setAlarm(loop.id, { kind: 'long_run', reason: 'long', since: now, executionId: 'exec-1' });
      expect(await loopRepository.foldRun(loop.id, 'exec-1', {})).toBe(true);
      expect((await loopRepository.findById(loop.id))?.alarm).toBeUndefined();
    });

    it("a second lane keeps the other lane's long_run alarm; the lane hold goes on its fold", async () => {
      const loop = await create({
        status: 'live',
        maxConcurrent: 2,
        activeExecutionIds: ['a'],
        alarm: { kind: 'long_run', reason: 'long', since: earlier, executionId: 'a' },
      });
      await loopRepository.markDispatched(loop.id, 'b', now, now);
      expect(await loopRepository.findById(loop.id)).toMatchObject({
        activeExecutionIds: ['a', 'b'],
        lastExecutionId: 'b',
        alarm: { kind: 'long_run', executionId: 'a' },
        hold: { kind: 'capacity', limit: 'loop', at: now },
      });
      await loopRepository.clearCapacityHolds();
      expect((await loopRepository.findById(loop.id))?.hold?.limit).toBe('loop');

      await loopRepository.foldRun(loop.id, 'b', {});
      const folded = await loopRepository.findById(loop.id);
      expect(folded?.alarm?.executionId).toBe('a');
      expect(folded?.hold).toBeUndefined();
    });

    it('holdForCapacity holds a live loop with its reason and releases the lease', async () => {
      const loop = await create({ status: 'live', leaseUntil: later(now) });
      await loopRepository.holdForCapacity(loop.id, 'budget', now);
      const held = await loopRepository.findById(loop.id);
      expect(held?.hold).toEqual({ kind: 'capacity', limit: 'budget', at: now });
      expect(held?.leaseUntil).toBeUndefined();
    });

    it('setCapacityHolds marks only claimable loops outside skipIds; clearCapacityHolds keeps pacing holds', async () => {
      const due = await create({ status: 'live', nextRunAt: earlier });
      const claimed = await create({ status: 'live', nextRunAt: earlier });
      const running = await create({ status: 'live', nextRunAt: earlier, activeExecutionIds: ['exec-1'] });
      const future = await create({ status: 'live', nextRunAt: new Date(now.getTime() + 60_000) });
      const paused = await create({ status: 'paused', nextRunAt: earlier });
      const paced = await create({ status: 'live', nextRunAt: now, hold: { kind: 'pacing', until: now, at: earlier } });

      await loopRepository.setCapacityHolds(now, [claimed.id]);
      const held = async (id: string) => (await loopRepository.findById(id))?.hold?.kind;
      expect(await held(due.id)).toBe('capacity');
      expect((await loopRepository.findById(due.id))?.hold?.limit).toBe('server');
      expect(await held(paced.id)).toBe('capacity');
      for (const id of [claimed.id, running.id, future.id, paused.id]) expect(await held(id)).toBeUndefined();

      await loopRepository.updateForUser(paced.id, USER, { hold: { kind: 'pacing', until: now, at: earlier } });
      await loopRepository.clearCapacityHolds();
      expect(await held(due.id)).toBeUndefined();
      expect(await held(paced.id)).toBe('pacing');
    });

    it('setAlarm keeps since for the same alarm and resets it for another kind or run', async () => {
      const loop = await create({
        status: 'live',
        alarm: { kind: 'long_run', reason: 'long', since: earlier, executionId: 'a' },
      });
      await loopRepository.setAlarm(loop.id, { kind: 'idle_with_work', reason: 'first', since: earlier });
      await loopRepository.setAlarm(loop.id, { kind: 'idle_with_work', reason: '$second', since: now });
      // toEqual: the old long run's executionId must not survive into the idle alarm.
      expect((await loopRepository.findById(loop.id))?.alarm).toEqual({
        kind: 'idle_with_work',
        reason: '$second',
        since: earlier,
      });

      const running = await create({ status: 'live', activeExecutionIds: ['b'] });
      await loopRepository.setAlarm(running.id, { kind: 'long_run', reason: 'long', since: now, executionId: 'b' });
      await loopRepository.setAlarm(running.id, {
        kind: 'long_run',
        reason: 'long',
        since: later(now),
        executionId: 'b',
      });
      expect((await loopRepository.findById(running.id))?.alarm?.since).toEqual(now);
    });

    it('setAlarm writes nothing once the alarm no longer applies', async () => {
      const running = await create({ status: 'live', activeExecutionIds: ['b'] });
      const paused = await create({ status: 'paused' });
      await loopRepository.setAlarm(running.id, { kind: 'idle_with_work', reason: 'idle', since: now });
      await loopRepository.setAlarm(running.id, { kind: 'long_run', reason: 'long', since: now, executionId: 'a' });
      await loopRepository.setAlarm(paused.id, { kind: 'idle_with_work', reason: 'idle', since: now });
      expect((await loopRepository.findById(running.id))?.alarm).toBeUndefined();
      expect((await loopRepository.findById(paused.id))?.alarm).toBeUndefined();
    });

    it('clearAlarm is conditional on kind; listAlarmed filters by kind', async () => {
      const idle = await create({ alarm: { kind: 'idle_with_work', reason: 'idle', since: now } });
      const long = await create({ alarm: { kind: 'long_run', reason: 'long', since: now, executionId: 'e' } });
      await create();
      expect((await loopRepository.listAlarmed(10)).map(loop => loop.id).sort()).toEqual([idle.id, long.id].sort());
      expect((await loopRepository.listAlarmed(10, ['long_run'])).map(loop => loop.id)).toEqual([long.id]);

      await loopRepository.clearAlarm(idle.id, 'long_run');
      expect((await loopRepository.findById(idle.id))?.alarm?.kind).toBe('idle_with_work');
      await loopRepository.clearAlarm(idle.id, 'idle_with_work');
      expect((await loopRepository.findById(idle.id))?.alarm).toBeUndefined();
    });

    it('listAlarmed returns the longest-alarmed loops first, up to the limit', async () => {
      const newer = await create({ alarm: { kind: 'idle_with_work', reason: 'idle', since: now } });
      const older = await create({ alarm: { kind: 'idle_with_work', reason: 'idle', since: earlier } });
      expect((await loopRepository.listAlarmed(1)).map(loop => loop.id)).toEqual([older.id]);
      expect((await loopRepository.listAlarmed(5)).map(loop => loop.id)).toEqual([older.id, newer.id]);
    });

    it('listPastDueLive returns live loops with no run, due by the cutoff, oldest first', async () => {
      const older = await create({ status: 'live', nextRunAt: new Date(earlier.getTime() - 60_000) });
      const old = await create({ status: 'live', nextRunAt: earlier });
      await create({ status: 'live', nextRunAt: now });
      await create({ status: 'live', nextRunAt: earlier, activeExecutionIds: ['exec-1'] });
      await create({ status: 'paused', nextRunAt: earlier });
      await create({ status: 'live', nextRunAt: earlier, hold: { kind: 'capacity', at: now } });
      await create({ status: 'live', nextRunAt: earlier, idleStreak: 2 });
      const zeroStreak = await create({
        status: 'live',
        nextRunAt: new Date(earlier.getTime() - 30_000),
        idleStreak: 0,
      });
      expect((await loopRepository.listPastDueLive(earlier, 10)).map(loop => loop.id)).toEqual([
        older.id,
        zeroStreak.id,
        old.id,
      ]);
    });
  });

  it("pauseAllLiveForUser pauses only that user's live loops", async () => {
    const at = new Date();
    const live = await create({ status: 'live' });
    const owned = await create({ status: 'paused' });
    const theirs = await create({ status: 'live', userId: 'user-2' });
    const running = await create({ status: 'live', activeExecutionIds: ['exec-1'] });
    const folded = await create({ status: 'live', activeExecutionIds: [] });
    const patch = { statusReason: 'r', autoResume: 'budget' as const, nextRunAt: at };
    expect(await loopRepository.pauseAllLiveForUser(USER, patch)).toBe(2);
    expect((await loopRepository.findById(folded.id))?.status).toBe('paused');
    expect((await loopRepository.findById(running.id))?.status).toBe('live');
    expect(await loopRepository.findById(live.id)).toMatchObject({ status: 'paused', ...patch });
    expect((await loopRepository.findById(owned.id))?.autoResume).toBeUndefined();
    expect((await loopRepository.findById(theirs.id))?.status).toBe('live');
  });

  it("removeLoopReferences pulls a deleted loop from the owner's other loops only", async () => {
    const a = await create({ oversees: ['gone', 'kept'] });
    const b = await create({ oversees: ['gone'] });
    const foreign = await create({ userId: 'user-2', oversees: ['gone'] });
    await loopRepository.removeLoopReferences(USER, 'gone');
    expect((await loopRepository.findById(a.id))?.oversees).toEqual(['kept']);
    expect((await loopRepository.findById(b.id))?.oversees).toEqual([]);
    expect((await loopRepository.findById(foreign.id))?.oversees).toEqual(['gone']);
  });

  it('removeLoopReferences also pulls hand-off targets and the triggers it feeds', async () => {
    const a = await create({
      handoffTargets: ['gone', 'kept'],
      triggers: [
        { fromLoopId: 'gone', stage: 'done' },
        { fromLoopId: 'kept', stage: 'done' },
      ],
    });
    await loopRepository.removeLoopReferences(USER, 'gone');
    const after = await loopRepository.findById(a.id);
    expect(after?.handoffTargets).toEqual(['kept']);
    expect(after?.triggers).toEqual([{ fromLoopId: 'kept', stage: 'done' }]);
  });

  it('pruneTriggersForStages drops triggers on stages the source no longer has', async () => {
    const a = await create({
      triggers: [
        { fromLoopId: 'src', stage: 'done' },
        { fromLoopId: 'src', stage: 'review' },
        { fromLoopId: 'other', stage: 'review' },
      ],
    });
    await loopRepository.pruneTriggersForStages(USER, 'src', ['todo', 'done']);
    expect((await loopRepository.findById(a.id))?.triggers).toEqual([
      { fromLoopId: 'src', stage: 'done' },
      { fromLoopId: 'other', stage: 'review' },
    ]);
  });

  it('listTriggeredBy matches the (fromLoopId, stage) pair in one entry, for the owner only', async () => {
    const hit = await create({ triggers: [{ fromLoopId: 'src', stage: 'done' }] });
    await create({
      triggers: [
        { fromLoopId: 'src', stage: 'todo' },
        { fromLoopId: 'x', stage: 'done' },
      ],
    });
    await create({ userId: 'user-2', triggers: [{ fromLoopId: 'src', stage: 'done' }] });
    expect((await loopRepository.listTriggeredBy(USER, 'src', 'done')).map(l => l.id)).toEqual([hit.id]);
  });

  it('markDispatched with a null nextRunAt unsets it', async () => {
    const loop = await create({ status: 'live', nextRunAt: new Date() });
    await loopRepository.markDispatched(loop.id, 'exec-9', null);
    const after = await loopRepository.findById(loop.id);
    expect(after?.nextRunAt).toBeUndefined();
    expect(after?.activeExecutionIds).toEqual(['exec-9']);
  });

  it('declares the triggers.fromLoopId index', () => {
    expect(Loop.schema.indexes()).toContainEqual([
      { 'triggers.fromLoopId': 1 },
      expect.objectContaining({ partialFilterExpression: { 'triggers.0': { $exists: true } } }),
    ]);
  });

  it('markDispatched with a lease writes only while that claim is held', async () => {
    const lease = new Date(Date.now() + 60_000);
    const loop = await create({ status: 'live', leaseUntil: lease });
    expect(await loopRepository.markDispatched(loop.id, 'e1', null, undefined, new Date(lease.getTime() + 1))).toBe(
      false
    );
    expect((await Loop.findById(loop.id))?.activeExecutionIds ?? []).toEqual([]);
    expect(await loopRepository.markDispatched(loop.id, 'e1', null, undefined, lease)).toBe(true);
    expect((await Loop.findById(loop.id))?.toJSON()).toMatchObject({ activeExecutionIds: ['e1'] });
  });

  it('recordPendingExecution writes only under the claim, and markDispatched does not add the run twice', async () => {
    const lease = new Date(Date.now() + 60_000);
    const loop = await create({ status: 'live', leaseUntil: lease });
    expect(await loopRepository.recordPendingExecution(loop.id, 'e1', new Date(lease.getTime() + 1))).toBe(false);
    expect(await loopRepository.recordPendingExecution(loop.id, 'e1', lease)).toBe(true);
    expect((await Loop.findById(loop.id))?.toJSON()).toMatchObject({ activeExecutionIds: ['e1'], leaseUntil: lease });
    expect(await loopRepository.markDispatched(loop.id, 'e1', null, undefined, lease)).toBe(true);
    expect((await Loop.findById(loop.id))?.toJSON()).toMatchObject({ activeExecutionIds: ['e1'] });
  });

  it('recordDispatchFailure counts a failure on a live loop and releases the claim either way', async () => {
    const lease = new Date(Date.now() + 60_000);
    const live = await create({ status: 'live', leaseUntil: lease });
    const paused = await create({ status: 'paused', leaseUntil: lease });
    await loopRepository.recordDispatchFailure(live.id, 'not configured');
    await loopRepository.recordDispatchFailure(paused.id, 'not configured');
    expect((await Loop.findById(live.id))?.toJSON()).toMatchObject({
      consecutiveFailures: 1,
      statusReason: 'not configured',
    });
    expect((await Loop.findById(live.id))?.leaseUntil).toBeUndefined();
    const after = (await Loop.findById(paused.id))?.toJSON();
    expect(after?.consecutiveFailures ?? 0).toBe(0);
    expect(after?.leaseUntil).toBeUndefined();
  });

  it('updateForUser with oversees null unsets it', async () => {
    const loop = await create({ oversees: ['x'] });
    const updated = await loopRepository.updateForUser(loop.id, USER, { oversees: null });
    expect(updated?.oversees).toBeUndefined();
  });
});
