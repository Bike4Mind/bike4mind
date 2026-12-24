import { describe, it, expect, vi } from 'vitest';
import mongoose from 'mongoose';
import AgentExecutionModel, { agentExecutionRepository, type AgentExecutionStatus } from './AgentExecutionModel';
import { setupMongoTest } from '../../__test__/utils';

const ACTIVE_STATUSES: AgentExecutionStatus[] = [
  'pending',
  'running',
  'continuing',
  'awaiting_permission',
  'awaiting_subagent',
  'awaiting_dag_children',
  'paused',
];

const TERMINAL_STATUSES: AgentExecutionStatus[] = ['completed', 'failed', 'aborted'];

function makeBaseExecution(overrides: Partial<Parameters<typeof agentExecutionRepository.create>[0]> = {}) {
  return {
    userId: new mongoose.Types.ObjectId().toString(),
    sessionId: new mongoose.Types.ObjectId().toString(),
    questId: new mongoose.Types.ObjectId().toString(),
    query: 'test query',
    model: 'test-model',
    status: 'pending' as AgentExecutionStatus,
    approvedTools: [],
    deniedTools: [],
    iterationBilling: [],
    totalCreditsUsed: 0,
    lambdaInvocationCount: 1,
    childExecutionIds: [],
    ...overrides,
  };
}

describe('AgentExecutionRepository', () => {
  setupMongoTest();

  describe('markFailedIfActive', () => {
    it.each(ACTIVE_STATUSES)('marks a %s execution failed', async status => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status }));

      expect(await agentExecutionRepository.markFailedIfActive(execution.id, { message: 'boom' })).toBe(true);

      const failed = await agentExecutionRepository.findById(execution.id);
      expect(failed?.status).toBe('failed');
      expect(failed?.error?.message).toBe('boom');
      expect(failed?.completedAt).toBeInstanceOf(Date);
    });

    it('stores a fallback message when the error message is empty, instead of failing validation', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      expect(await agentExecutionRepository.markFailedIfActive(execution.id, { message: '', stack: 'trace' })).toBe(
        true
      );

      const failed = await agentExecutionRepository.findById(execution.id);
      expect(failed?.status).toBe('failed');
      expect(failed?.error?.message).toBe('Unknown error');
      expect(failed?.error?.stack).toBe('trace');
    });

    it('stores failureReason on the execution, not inside the error', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      await agentExecutionRepository.markFailedIfActive(execution.id, { message: 'cap', failureReason: 'credit_cap' });

      const failed = await agentExecutionRepository.findById(execution.id);
      expect(failed?.failureReason).toBe('credit_cap');
      expect(failed?.error).not.toHaveProperty('failureReason');
    });

    it.each(TERMINAL_STATUSES)('leaves a %s execution untouched', async status => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status, ...(status === 'failed' ? { error: { message: 'original' } } : {}) })
      );

      expect(await agentExecutionRepository.markFailedIfActive(execution.id, { message: 'late' })).toBe(false);

      const after = await agentExecutionRepository.findById(execution.id);
      expect(after?.status).toBe(status);
      expect(after?.error?.message).not.toBe('late');
    });
  });

  describe('restoreRejectedResume', () => {
    it('atomically restores the paused marker after a definitive dispatch rejection', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status: 'continuing' }));
      const permission = { toolName: 'web_search', toolInput: {}, requestedAt: new Date() };
      expect(
        await agentExecutionRepository.restoreRejectedResume(execution.id, {
          status: 'awaiting_permission',
          pendingPermission: permission,
        })
      ).toBe(true);
      const restored = await agentExecutionRepository.findById(execution.id);
      expect(restored?.status).toBe('awaiting_permission');
      expect(restored?.pendingPermission?.toolName).toBe('web_search');
    });
    it('does not overwrite a claimed or aborted execution', async () => {
      for (const status of ['running', 'aborted'] as const) {
        const execution = await agentExecutionRepository.create(makeBaseExecution({ status }));
        expect(await agentExecutionRepository.restoreRejectedResume(execution.id, { status: 'paused' })).toBe(false);
        expect((await agentExecutionRepository.findById(execution.id))?.status).toBe(status);
      }
    });
  });

  describe('loop run stats fields', () => {
    it('addLoopToolFailures merges names into deduped lists capped at 20, and setLoopOutcome stamps the run', async () => {
      const run = await agentExecutionRepository.create(makeBaseExecution({ loopId: 'loopA' }));
      await agentExecutionRepository.addLoopToolFailures(run.id, { unavailable: ['a', 'b'], errored: [] });
      await agentExecutionRepository.addLoopToolFailures(run.id, { unavailable: ['b', 'c'], errored: ['x'] });
      await agentExecutionRepository.setLoopOutcome(run.id, 'blocked');
      let stored = await agentExecutionRepository.findById(run.id);
      expect([...stored!.toolsUnavailable!].sort()).toEqual(['a', 'b', 'c']);
      expect(stored!.toolsErrored).toEqual(['x']);
      expect(stored!.loopOutcome).toBe('blocked');

      const many = Array.from({ length: 25 }, (_, i) => `t${i}`);
      await agentExecutionRepository.addLoopToolFailures(run.id, { unavailable: [], errored: many });
      stored = await agentExecutionRepository.findById(run.id);
      expect(stored!.toolsErrored).toHaveLength(20);
    });

    it('listLoopRunsSince lists the loop top-level runs in the window with their stats fields', async () => {
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ loopId: 'loopA', loopStage: 'doing', loopAttempt: 2, totalCreditsUsed: 4 })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ loopId: 'loopA', parentExecutionId: parent.id } as never)
      );
      await agentExecutionRepository.create(makeBaseExecution({ loopId: 'loopB' }));
      const { runs, truncated } = await agentExecutionRepository.listLoopRunsSince('loopA', new Date(0));
      expect(truncated).toBe(false);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ id: parent.id, loopStage: 'doing', loopAttempt: 2, totalCreditsUsed: 4 });
    });
  });

  describe('sumCreditsByLoop', () => {
    it('sums each loop over its top-level runs only', async () => {
      const [sessionA, sessionB] = ['sa', 'sb'];
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: sessionA, loopId: 'loopA', totalCreditsUsed: 10 })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: sessionA, loopId: 'loopA', totalCreditsUsed: 5 })
      );
      // A child's credits already roll up into its parent.
      await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: sessionA, loopId: 'loopA', parentExecutionId: parent.id, totalCreditsUsed: 99 })
      );
      // A hand-started chat in the loop's notebook carries no loopId.
      await agentExecutionRepository.create(makeBaseExecution({ sessionId: sessionA, totalCreditsUsed: 50 }));
      await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: sessionB, loopId: 'loopB', totalCreditsUsed: 7 })
      );
      // Same loop id outside the requested notebooks.
      await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: 'other', loopId: 'loopA', totalCreditsUsed: 1000 })
      );

      expect(await agentExecutionRepository.sumCreditsByLoop(['loopA', 'loopB'], [sessionA, sessionB])).toEqual({
        loopA: 15,
        loopB: 7,
      });
    });

    it("counts a loop run's background subagents against the loop", async () => {
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: 'sa', loopId: 'loopA', totalCreditsUsed: 10 })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({
          sessionId: 'sa',
          loopSpendId: 'loopA',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
          totalCreditsUsed: 30,
        })
      );

      expect(await agentExecutionRepository.sumCreditsByLoop(['loopA'], ['sa'])).toEqual({ loopA: 40 });
      expect(await agentExecutionRepository.sumBackgroundChildCredits(parent.id)).toBe(30);
    });

    it('counts only runs created since the given time', async () => {
      const since = new Date('2026-10-30T00:00:00.000Z');
      const runAt = async (createdAt: string, totalCreditsUsed: number) => {
        const run = await agentExecutionRepository.create(
          makeBaseExecution({ sessionId: 'sa', loopId: 'loopA', totalCreditsUsed })
        );
        await AgentExecutionModel.collection.updateOne(
          { _id: new mongoose.Types.ObjectId(run.id) },
          { $set: { createdAt: new Date(createdAt) } }
        );
      };
      await runAt('2026-10-29T23:59:59.999Z', 100);
      await runAt('2026-10-30T00:00:00.000Z', 3);
      await runAt('2026-10-30T12:00:00.000Z', 4);

      expect(await agentExecutionRepository.sumCreditsByLoop(['loopA'], ['sa'], since)).toEqual({ loopA: 7 });
      expect(await agentExecutionRepository.sumCreditsByLoop(['loopA'], ['sa'])).toEqual({ loopA: 107 });
    });

    it('reads only the credits used, and takes directive slots up to the cap', async () => {
      const run = await agentExecutionRepository.create(makeBaseExecution({ totalCreditsUsed: 12 }));
      expect(await agentExecutionRepository.findCreditsUsed(run.id)).toEqual({ totalCreditsUsed: 12 });
      expect(await agentExecutionRepository.findCreditsUsed(new mongoose.Types.ObjectId().toString())).toBeNull();

      const taken = await Promise.all(
        Array.from({ length: 8 }, () => agentExecutionRepository.reserveLoopDirectiveSlot(run.id, 5))
      );
      expect(taken.filter(Boolean)).toHaveLength(5);
      await agentExecutionRepository.releaseLoopDirectiveSlot(run.id);
      expect(await agentExecutionRepository.reserveLoopDirectiveSlot(run.id, 5)).toBe(true);
      expect(await agentExecutionRepository.reserveLoopDirectiveSlot(run.id, 5)).toBe(false);
    });

    it('returns nothing for no loops', async () => {
      expect(await agentExecutionRepository.sumCreditsByLoop([], [])).toEqual({});
    });

    it('also counts a run from before `since` that is still in flight when reserving', async () => {
      const since = new Date(Date.now() - 60_000);
      const yesterday = new Date(since.getTime() - 3_600_000);
      const runAt = async (status: 'running' | 'completed', totalCreditsUsed: number) => {
        const run = await agentExecutionRepository.create(
          makeBaseExecution({ sessionId: 'sa', loopId: 'loopA', userId: 'u1', status, totalCreditsUsed })
        );
        await AgentExecutionModel.collection.updateOne(
          { _id: new mongoose.Types.ObjectId(run.id) },
          { $set: { createdAt: yesterday } }
        );
      };
      await runAt('running', 8);
      await runAt('completed', 100);

      expect(await agentExecutionRepository.sumCreditsByLoop(['loopA'], ['sa'], since)).toEqual({});
      expect(await agentExecutionRepository.sumCreditsByLoop(['loopA'], ['sa'], since, true)).toEqual({ loopA: 8 });
      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since)).toBe(0);
      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since, true)).toBe(8);
    });

    it.each([
      ['today', 0, 5],
      ['on an earlier day', 48 * 3_600_000, 0],
    ])('counts a run parked %s for its owner at what it spent that day, not at its cap', async (_, age, expected) => {
      const since = new Date(Date.now() - 60_000);
      const run = await agentExecutionRepository.create(
        makeBaseExecution({
          sessionId: 'sa',
          loopId: 'loopA',
          userId: 'u1',
          status: 'paused',
          pendingGate: { iteration: 1, confidence: 0.2, reason: 'unsure', requestedAt: new Date() },
          creditCap: 50,
          totalCreditsUsed: 5,
        })
      );
      const _id = new mongoose.Types.ObjectId(run.id);
      await AgentExecutionModel.collection.updateOne({ _id }, { $set: { createdAt: new Date(Date.now() - age) } });
      const sums = async () => [
        (await agentExecutionRepository.sumCreditsByLoop(['loopA'], ['sa'], since, true)).loopA ?? 0,
        await agentExecutionRepository.sumLoopCreditsForUser('u1', since, true),
      ];

      expect(await sums()).toEqual([expected, expected]);

      // The owner's answer clears the gate and the run spends again.
      await AgentExecutionModel.collection.updateOne(
        { _id },
        { $set: { status: 'running' }, $unset: { pendingGate: 1 } }
      );
      expect(await sums()).toEqual([50, 50]);
    });

    it('counts a running background subagent at its live spend, and a finished one at what it was billed', async () => {
      const since = new Date(Date.now() - 60_000);
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: 'sa', userId: 'u1', loopId: 'loopA', status: 'completed', totalCreditsUsed: 4 })
      );
      const child = await agentExecutionRepository.create(
        makeBaseExecution({
          sessionId: 'sa',
          userId: 'u1',
          loopSpendId: 'loopA',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
          status: 'running',
          creditCap: 10,
          totalCreditsUsed: 2,
        })
      );
      await agentExecutionRepository.recordLiveCredits(child.id, 30);
      // An older write that lands late does not lower it.
      await agentExecutionRepository.recordLiveCredits(child.id, 20);

      expect(await agentExecutionRepository.sumBackgroundChildCredits(parent.id)).toBe(30);
      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since, true)).toBe(34);

      await agentExecutionRepository.incrementCreditsUsed(child.id, 27);
      await agentExecutionRepository.markFailedIfActive(child.id, { message: 'cap', failureReason: 'credit_cap' });
      expect(await agentExecutionRepository.sumBackgroundChildCredits(parent.id)).toBe(29);
    });
  });

  describe('sumLoopCreditsForUser', () => {
    it("sums the user's top-level loop runs since the given time, across loops", async () => {
      const since = new Date(Date.now() - 60_000);
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ userId: 'u1', loopId: 'loopA', totalCreditsUsed: 4 })
      );
      await agentExecutionRepository.create(makeBaseExecution({ userId: 'u1', loopId: 'loopB', totalCreditsUsed: 6 }));
      await agentExecutionRepository.create(
        makeBaseExecution({ userId: 'u1', loopId: 'loopA', parentExecutionId: parent.id, totalCreditsUsed: 99 })
      );
      await agentExecutionRepository.create(makeBaseExecution({ userId: 'u1', totalCreditsUsed: 50 }));
      await agentExecutionRepository.create(makeBaseExecution({ userId: 'u2', loopId: 'loopC', totalCreditsUsed: 70 }));

      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since)).toBe(10);
      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', new Date(Date.now() + 60_000))).toBe(0);
    });

    it("counts a loop run's background subagents in the owner's daily total", async () => {
      const since = new Date(Date.now() - 60_000);
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ userId: 'u1', loopId: 'loopA', totalCreditsUsed: 4 })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({
          userId: 'u1',
          loopSpendId: 'loopA',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
          totalCreditsUsed: 20,
        })
      );

      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since)).toBe(24);
    });

    it('reserves an in-flight run at its credit cap when asked', async () => {
      const since = new Date(Date.now() - 60_000);
      const run = (overrides: Parameters<typeof makeBaseExecution>[0]) =>
        agentExecutionRepository.create(makeBaseExecution({ userId: 'u1', loopId: 'loopA', ...overrides }));
      await run({ status: 'running', totalCreditsUsed: 1, creditCap: 20 });
      await run({ status: 'awaiting_subagent', totalCreditsUsed: 25, creditCap: 20 });
      await run({ status: 'running', totalCreditsUsed: 2 });
      await run({ status: 'completed', totalCreditsUsed: 3, creditCap: 20 });

      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since)).toBe(31);
      // 20 (reserved) + 25 (over its cap) + 2 (uncapped) + 3 (finished, at what it spent)
      expect(await agentExecutionRepository.sumLoopCreditsForUser('u1', since, true)).toBe(50);
    });
  });

  describe('listRecentForLoop', () => {
    it("returns a loop's newest top-level runs", async () => {
      const older = await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: 'sl', loopId: 'loopL', totalCreditsUsed: 1, createdAt: new Date(1000) })
      );
      const newer = await agentExecutionRepository.create(
        makeBaseExecution({
          sessionId: 'sl',
          loopId: 'loopL',
          totalCreditsUsed: 2,
          failureReason: 'abandoned',
          createdAt: new Date(2000),
        })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: 'sl', loopId: 'loopL', parentExecutionId: newer.id })
      );
      await agentExecutionRepository.create(makeBaseExecution({ sessionId: 'sl', loopId: 'loopOther' }));

      const runs = await agentExecutionRepository.listRecentForLoop('loopL', 'sl', 5);
      expect(runs.map(run => run.id)).toEqual([newer.id, older.id]);
      expect(runs[0]).toMatchObject({ failureReason: 'abandoned', totalCreditsUsed: 2 });
      expect(await agentExecutionRepository.listRecentForLoop('loopL', 'sl', 1)).toHaveLength(1);
    });
  });

  describe('loop reflections', () => {
    const reflection = (text: string, createdAt: Date) => ({
      reflection: text,
      nextIntendedAction: `next ${text}`,
      credits: 0.5,
      createdAt,
    });

    it('stores the reflection and adds its credits to the run, so sumCreditsByLoop counts them', async () => {
      const run = await agentExecutionRepository.create(
        makeBaseExecution({ sessionId: 'sr', loopId: 'loopR', totalCreditsUsed: 4 })
      );
      await agentExecutionRepository.setLoopReflection(run.id, reflection('r1', new Date(1000)));
      const stored = await agentExecutionRepository.findById(run.id);
      expect(stored?.loopReflection).toMatchObject({ reflection: 'r1', nextIntendedAction: 'next r1', credits: 0.5 });
      expect(await agentExecutionRepository.sumCreditsByLoop(['loopR'], ['sr'])).toEqual({ loopR: 4.5 });
    });

    it("lists a ticket's reflections across stages, or the goal runs' without one, newest first", async () => {
      const run = async (overrides: Parameters<typeof makeBaseExecution>[0], text?: string, at = 0) => {
        const created = await agentExecutionRepository.create(
          makeBaseExecution({ sessionId: 'sr', loopId: 'loopR', createdAt: new Date(at), ...overrides })
        );
        if (text) await agentExecutionRepository.setLoopReflection(created.id, reflection(text, new Date(at)));
        return created;
      };
      await run({ workItemId: 't1', loopStage: 'build' }, 'build1', 1000);
      await run({ workItemId: 't1', loopStage: 'review' }, 'review1', 2000);
      await run({ workItemId: 't1', loopStage: 'review' }, undefined, 3000);
      await run({ workItemId: 't2', loopStage: 'build' }, 'other ticket', 4000);
      await run({}, 'goal1', 5000);
      await run({ loopRunKind: 'triage' }, 'triage', 6000);
      const parent = await run({}, undefined, 7000);
      await run({ parentExecutionId: parent.id }, 'child', 8000);
      await run({ loopId: 'loopOther' }, 'other loop', 9000);

      const ticket = await agentExecutionRepository.listLoopReflections('loopR', 'sr', 't1', 3);
      expect(ticket.map(entry => [entry.stage, entry.reflection])).toEqual([
        ['review', 'review1'],
        ['build', 'build1'],
      ]);
      const goal = await agentExecutionRepository.listLoopReflections('loopR', 'sr', null, 3);
      expect(goal).toEqual([{ reflection: 'goal1', nextIntendedAction: 'next goal1', createdAt: new Date(5000) }]);
      expect(await agentExecutionRepository.listLoopReflections('loopR', 'sr', 't1', 1)).toHaveLength(1);
    });
  });

  describe('countActiveByUserId', () => {
    it('counts top-level executions in any active status', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      for (const status of ACTIVE_STATUSES) {
        await agentExecutionRepository.create(makeBaseExecution({ userId, status }));
      }

      const count = await agentExecutionRepository.countActiveByUserId(userId);
      expect(count).toBe(ACTIVE_STATUSES.length);
    });

    it('excludes a loop run parked at the confidence gate, but not a gate-paused chat run', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const pendingGate = { iteration: 1, confidence: 0.2, reason: 'thin', requestedAt: new Date() };
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'paused', loopId: 'loop-1', pendingGate })
      );
      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'paused', pendingGate }));
      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running', loopId: 'loop-1' }));

      expect(await agentExecutionRepository.countActiveByUserId(userId)).toBe(2);
    });

    it('excludes terminal statuses from the count', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));
      for (const status of TERMINAL_STATUSES) {
        await agentExecutionRepository.create(makeBaseExecution({ userId, status }));
      }

      const count = await agentExecutionRepository.countActiveByUserId(userId);
      expect(count).toBe(1);
    });

    it('excludes subagent executions (those with parentExecutionId)', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      const parent = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));
      // Create three subagents - they should NOT count against the cap
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'running', parentExecutionId: parent.id })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'running', parentExecutionId: parent.id })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'running', parentExecutionId: parent.id })
      );

      const count = await agentExecutionRepository.countActiveByUserId(userId);
      expect(count).toBe(1);
    });

    it('only counts the requested user', async () => {
      const userA = new mongoose.Types.ObjectId().toString();
      const userB = new mongoose.Types.ObjectId().toString();

      await agentExecutionRepository.create(makeBaseExecution({ userId: userA, status: 'running' }));
      await agentExecutionRepository.create(makeBaseExecution({ userId: userB, status: 'running' }));
      await agentExecutionRepository.create(makeBaseExecution({ userId: userB, status: 'running' }));

      expect(await agentExecutionRepository.countActiveByUserId(userA)).toBe(1);
      expect(await agentExecutionRepository.countActiveByUserId(userB)).toBe(2);
    });

    it('returns 0 when no executions exist', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      expect(await agentExecutionRepository.countActiveByUserId(userId)).toBe(0);
    });
  });

  describe('incrementCreditsUsed', () => {
    it('adds credits to totalCreditsUsed atomically', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ totalCreditsUsed: 10 }));

      await agentExecutionRepository.incrementCreditsUsed(exec.id, 5);
      let updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.totalCreditsUsed).toBe(15);

      await agentExecutionRepository.incrementCreditsUsed(exec.id, 7);
      updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.totalCreditsUsed).toBe(22);
    });

    it('is a no-op for zero or negative amounts', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ totalCreditsUsed: 100 }));

      await agentExecutionRepository.incrementCreditsUsed(exec.id, 0);
      await agentExecutionRepository.incrementCreditsUsed(exec.id, -50);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.totalCreditsUsed).toBe(100);
    });
  });

  describe('persistResolvedMementoGates (#1525)', () => {
    it('is absent on a fresh execution', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.resolvedMementoGates).toBeUndefined();
    });

    it('persists the resolved gates and reads them back verbatim through the typed sub-schema', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.persistResolvedMementoGates(exec.id, {
        v1: true,
        v2: false,
        v2OptInLookupFailed: true,
      });
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.resolvedMementoGates).toEqual({ v1: true, v2: false, v2OptInLookupFailed: true });
    });

    it('stores the sub-document without an _id and drops unknown fields (typed sub-schema, not Mixed)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      // Cast: the typed method never passes extras, but the sub-schema must strip them rather than
      // let arbitrary keys ride into the DB - the reason this is a Schema and not `Mixed`.
      await agentExecutionRepository.persistResolvedMementoGates(exec.id, {
        v1: false,
        v2: true,
        v2OptInLookupFailed: false,
        rogue: 'nope',
      } as unknown as { v1: boolean; v2: boolean; v2OptInLookupFailed: boolean });
      const loaded = await agentExecutionRepository.findById(exec.id);
      const gates = loaded?.resolvedMementoGates as Record<string, unknown> | undefined;
      expect(gates).toEqual({ v1: false, v2: true, v2OptInLookupFailed: false });
      expect(gates?.rogue).toBeUndefined();
      expect(gates?._id).toBeUndefined();
    });

    it('overwrites a prior verdict (last write wins)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.persistResolvedMementoGates(exec.id, {
        v1: true,
        v2: true,
        v2OptInLookupFailed: false,
      });
      await agentExecutionRepository.persistResolvedMementoGates(exec.id, {
        v1: false,
        v2: false,
        v2OptInLookupFailed: false,
      });
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.resolvedMementoGates).toEqual({ v1: false, v2: false, v2OptInLookupFailed: false });
    });
  });

  describe('persistLinkedQuestId (#1867 turn linkage)', () => {
    it('is absent on a fresh execution', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.linkedQuestId).toBeUndefined();
    });

    it('persists the real Quest id separately from questId (which holds the sessionId)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ questId: 'session-id-back-ref-hack' }));
      await agentExecutionRepository.persistLinkedQuestId(exec.id, 'the-real-quest-id');

      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.linkedQuestId).toBe('the-real-quest-id');
      // The two fields must never collapse into one another - questId keeps whatever it was
      // created with, regardless of what persistLinkedQuestId writes.
      expect(loaded?.questId).toBe('session-id-back-ref-hack');
    });
  });

  describe('persistProfileDeniedTools (delegation-gate durability)', () => {
    it('is absent on a fresh execution - absent, not [], so a legacy row is distinguishable', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.profileDeniedTools).toBeUndefined();
    });

    it('persists the resolved denials for continuations to re-read', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.persistProfileDeniedTools(exec.id, ['delegate_to_agent', 'coordinate_task']);

      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.profileDeniedTools).toEqual(['delegate_to_agent', 'coordinate_task']);
    });

    it('persists an empty list as [], meaning "profile denies nothing" rather than "unknown"', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.persistProfileDeniedTools(exec.id, []);

      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.profileDeniedTools).toEqual([]);
    });
  });

  describe('API-key scope fields', () => {
    it('round-trips scopeDeniedTools and apiKeyId through Mongo', async () => {
      const exec = await agentExecutionRepository.create(
        makeBaseExecution({ scopeDeniedTools: ['create_data_lake'], apiKeyId: 'k1' })
      );
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.scopeDeniedTools).toEqual(['create_data_lake']);
      expect(loaded?.apiKeyId).toBe('k1');
    });

    it('reads both back as undefined when omitted, never []', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const loaded = await agentExecutionRepository.findById(exec.id);
      expect(loaded?.scopeDeniedTools).toBeUndefined();
      expect(loaded?.apiKeyId).toBeUndefined();
    });
  });

  describe('addChildExecution', () => {
    it('links a child id to the parent without duplicating', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution());
      const childId = new mongoose.Types.ObjectId().toString();

      await agentExecutionRepository.addChildExecution(parent.id, childId);
      await agentExecutionRepository.addChildExecution(parent.id, childId);

      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.childExecutionIds).toHaveLength(1);
      expect(updated?.childExecutionIds.map(String)).toContain(childId);
    });
  });

  describe('viewer connections', () => {
    it('adds a viewer once and removes it', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());
      expect(await agentExecutionRepository.findViewerConnectionIds(execution.id)).toEqual([]);

      await agentExecutionRepository.addViewer(execution.id, 'conn-a');
      await agentExecutionRepository.addViewer(execution.id, 'conn-a');
      expect(await agentExecutionRepository.findViewerConnectionIds(execution.id)).toEqual(['conn-a']);

      await agentExecutionRepository.removeViewer(execution.id, 'conn-a');
      expect(await agentExecutionRepository.findViewerConnectionIds(execution.id)).toEqual([]);
    });

    it('keeps only the newest 10 viewers', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());
      for (let i = 0; i < 11; i++) await agentExecutionRepository.addViewer(execution.id, `conn-${i}`);
      const ids = await agentExecutionRepository.findViewerConnectionIds(execution.id);
      expect(ids).toHaveLength(10);
      expect(ids).not.toContain('conn-0');
      expect(ids[9]).toBe('conn-10');
    });

    it('does not change connectionId', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ connectionId: 'owner' }));
      await agentExecutionRepository.addViewer(execution.id, 'viewer');
      expect((await agentExecutionRepository.findById(execution.id))?.connectionId).toBe('owner');
    });

    it('ignores a malformed id on remove', async () => {
      await expect(agentExecutionRepository.removeViewer('not-an-id', 'conn-a')).resolves.toBeUndefined();
    });
  });

  describe('findRootExecutionId', () => {
    it('walks parent and spawnedBy links to the top-level run', async () => {
      const root = await agentExecutionRepository.create(makeBaseExecution());
      const child = await agentExecutionRepository.create(makeBaseExecution({ parentExecutionId: root.id }));
      const grandchild = await agentExecutionRepository.create(
        makeBaseExecution({ spawnedByExecutionId: child.id, isBackgroundExecution: true })
      );
      expect(await agentExecutionRepository.findRootExecutionId(grandchild.id)).toBe(root.id);
      expect(await agentExecutionRepository.findRootExecutionId(root.id)).toBe(root.id);
    });
  });

  describe('countActiveByUserId — background children', () => {
    it('counts background children as top-level for the cap', async () => {
      const userId = new mongoose.Types.ObjectId().toString();

      // Parent + 2 background children -> 3 total. A 4th top-level should be at the cap.
      const parent = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));
      await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          status: 'running',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
        })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          status: 'running',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
        })
      );

      // A sync subagent (has parentExecutionId, no isBackgroundExecution) should NOT count.
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'running', parentExecutionId: parent.id })
      );

      const count = await agentExecutionRepository.countActiveByUserId(userId);
      expect(count).toBe(3);
    });

    it('counts awaiting_subagent as active', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'awaiting_subagent' }));
      expect(await agentExecutionRepository.countActiveByUserId(userId)).toBe(1);
    });
  });

  describe('findBackgroundChildrenOf', () => {
    it('returns only active background children of a parent', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const parent = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));

      const activeBg = await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          status: 'running',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
        })
      );
      // Completed background - should be excluded.
      await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          status: 'completed',
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
        })
      );
      // Sync child (different lineage field) - should be excluded.
      await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          status: 'running',
          parentExecutionId: parent.id,
        })
      );

      const results = await agentExecutionRepository.findBackgroundChildrenOf(parent.id);
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe(activeBg.id);
    });
  });

  describe('updateInflightSteps', () => {
    it('writes steps to checkpoint.steps without touching other checkpoint fields', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      // Seed a checkpoint with messages + token totals - fields the in-flight
      // writer must NOT touch (boundary `updateCheckpoint` owns those).
      await agentExecutionRepository.updateCheckpoint(exec.id, {
        iteration: 0,
        steps: [],
        messages: [{ role: 'user', content: 'seed' }],
        totalInputTokens: 100,
        totalOutputTokens: 50,
        totalCacheReadTokens: 0,
        totalCacheWriteTokens: 0,
        totalTokens: 150,
        totalCredits: 5,
        toolCallCount: 0,
        confidenceLog: [],
        iterationConfidences: [],
        initialMessageCount: 1,
      });

      const inflightSteps = [
        { type: 'thought', content: 'thinking…', metadata: { timestamp: 1, iteration: 0 } },
        {
          type: 'action',
          content: 'Using tool: delegate_to_agent',
          metadata: { toolName: 'delegate_to_agent', iteration: 0 },
        },
      ];
      await agentExecutionRepository.updateInflightSteps(exec.id, inflightSteps);

      const updated = await agentExecutionRepository.findById(exec.id);
      const checkpoint = updated?.checkpoint as Record<string, unknown> | undefined;
      expect(checkpoint).toBeDefined();
      expect(checkpoint?.steps).toEqual(inflightSteps);
      // Sibling fields untouched.
      expect(checkpoint?.messages).toEqual([{ role: 'user', content: 'seed' }]);
      expect(checkpoint?.totalInputTokens).toBe(100);
      expect(checkpoint?.totalOutputTokens).toBe(50);
      expect(checkpoint?.totalCredits).toBe(5);
    });

    it('creates checkpoint.steps when no checkpoint exists yet', async () => {
      // First-iteration emit: doc has no `checkpoint` field at all because
      // the boundary `updateCheckpoint` hasn't fired yet. `$set` on a dot-
      // path must auto-create the parent for the in-flight write to land.
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      expect(exec.checkpoint).toBeUndefined();

      const steps = [{ type: 'thought', content: 'first', metadata: { timestamp: 1, iteration: 0 } }];
      await agentExecutionRepository.updateInflightSteps(exec.id, steps);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect((updated?.checkpoint as { steps: unknown[] }).steps).toEqual(steps);
    });

    it('overwrites prior in-flight steps (last write wins)', async () => {
      // Two emits in the same iteration: Thought, then Action. The second
      // call should fully replace the steps array - handleReconnect ships
      // whatever the latest write set, no merge semantics involved.
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      await agentExecutionRepository.updateInflightSteps(exec.id, [
        { type: 'thought', content: 'a', metadata: { iteration: 0 } },
      ]);
      await agentExecutionRepository.updateInflightSteps(exec.id, [
        { type: 'thought', content: 'a', metadata: { iteration: 0 } },
        { type: 'action', content: 'b', metadata: { iteration: 0 } },
      ]);

      const updated = await agentExecutionRepository.findById(exec.id);
      const steps = (updated?.checkpoint as { steps: Array<{ type: string }> }).steps;
      expect(steps).toHaveLength(2);
      expect(steps[0]?.type).toBe('thought');
      expect(steps[1]?.type).toBe('action');
    });
  });

  describe('updateCheckpoint opti plan ledger (#680)', () => {
    it('rides the ledger on the checkpoint write so a continuation Lambda rehydrates it', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      expect(exec.optiPlanState).toBeUndefined(); // absent on create (opti-only)

      await agentExecutionRepository.updateCheckpoint(
        exec.id,
        { iteration: 1 },
        {
          decomposeUsed: true,
          steps: [
            { family: 'scheduling', title: 'Sequence stations' },
            { family: 'routing', title: 'Route vans' },
          ],
          solved: { scheduling: 1 },
          results: { scheduling: 'Seq -- Simulated Annealing (makespan: 130)' },
        }
      );

      const updated = await agentExecutionRepository.findById(exec.id);
      expect((updated?.checkpoint as { iteration: number }).iteration).toBe(1); // checkpoint written too
      expect(updated?.optiPlanState?.decomposeUsed).toBe(true);
      expect(updated?.optiPlanState?.steps).toEqual([
        { family: 'scheduling', title: 'Sequence stations' }, // step titles round-trip intact
        { family: 'routing', title: 'Route vans' },
      ]);
      expect(updated?.optiPlanState?.solved).toMatchObject({ scheduling: 1 });
      expect(updated?.optiPlanState?.results).toMatchObject({
        scheduling: 'Seq -- Simulated Annealing (makespan: 130)',
      });
    });

    it('writes checkpoint + ledger in a SINGLE atomic updateOne (the refactor is a lone write)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      const spy = vi.spyOn(AgentExecutionModel, 'updateOne');
      try {
        await agentExecutionRepository.updateCheckpoint(
          exec.id,
          { iteration: 1 },
          {
            decomposeUsed: true,
            steps: [{ family: 'scheduling', title: 's' }],
            solved: {},
            results: {},
          }
        );
        expect(spy).toHaveBeenCalledTimes(1);
        const set = (spy.mock.calls[0][1] as { $set: Record<string, unknown> }).$set;
        expect(set).toHaveProperty('checkpoint');
        expect(set).toHaveProperty('optiPlanState'); // both fields in the one $set
      } finally {
        spy.mockRestore();
      }
    });

    it('replaces the whole ledger on each write (not a merge) so shrinking fields drop', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.updateCheckpoint(
        exec.id,
        {},
        {
          decomposeUsed: true,
          steps: [
            { family: 'scheduling', title: 's' },
            { family: 'routing', title: 'r' },
          ],
          solved: { scheduling: 1, routing: 1 },
          results: { scheduling: 'old' },
        }
      );
      // Second write carries FEWER steps + a changed result; whole-subdoc $set must replace, not merge.
      await agentExecutionRepository.updateCheckpoint(
        exec.id,
        {},
        {
          decomposeUsed: true,
          steps: [{ family: 'scheduling', title: 's2' }],
          solved: { scheduling: 2 },
          results: { scheduling: 'new' },
        }
      );

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.optiPlanState?.steps).toEqual([{ family: 'scheduling', title: 's2' }]); // routing gone, title updated
      expect(updated?.optiPlanState?.solved).toEqual({ scheduling: 2 });
      expect(updated?.optiPlanState?.results).toEqual({ scheduling: 'new' });
    });

    it('preserves an existing ledger across a ledger-less checkpoint write (omitted != cleared)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      // A ledger is established...
      await agentExecutionRepository.updateCheckpoint(
        exec.id,
        {},
        {
          decomposeUsed: true,
          steps: [{ family: 'scheduling', title: 's' }],
          solved: { scheduling: 1 },
          results: {},
        }
      );
      // ...then a later checkpoint write with no ledger arg (a non-opti or pre-plan iteration) must
      // NOT wipe it -- this is the assertion that actually protects the `!== undefined` guard.
      await agentExecutionRepository.updateCheckpoint(exec.id, { iteration: 5 });
      const updated = await agentExecutionRepository.findById(exec.id);
      expect((updated?.checkpoint as { iteration: number }).iteration).toBe(5);
      expect(updated?.optiPlanState?.steps).toEqual([{ family: 'scheduling', title: 's' }]);
      expect(updated?.optiPlanState?.solved).toMatchObject({ scheduling: 1 });
    });

    it('updateCheckpointAndStatus rides the ledger + flips status atomically (timeout self-dispatch)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.updateCheckpointAndStatus(exec.id, { iteration: 2 }, 'continuing', {
        decomposeUsed: true,
        steps: [{ family: 'routing', title: 'Route' }],
        solved: { routing: 1 },
        results: { routing: 'SA (35 km)' },
      });
      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.status).toBe('continuing');
      expect((updated?.checkpoint as { iteration: number }).iteration).toBe(2);
      expect(updated?.optiPlanState?.steps).toEqual([{ family: 'routing', title: 'Route' }]);
      expect(updated?.optiPlanState?.results).toMatchObject({ routing: 'SA (35 km)' });
    });
  });

  describe('setWaitingOnChild / clearWaitingOnChild', () => {
    it('atomically sets waitingOnChild + status + checkpoint', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      const childExecutionId = new mongoose.Types.ObjectId().toString();
      const dispatchedAt = new Date();

      await agentExecutionRepository.setWaitingOnChild(
        exec.id,
        {
          childExecutionId,
          agentName: 'researcher',
          toolUse: { id: 'toolu_abc', name: 'delegate_to_agent', arguments: '{"task":"x"}' },
          dispatchedAt,
        },
        { iteration: 3, foo: 'bar' }
      );

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.status).toBe('awaiting_subagent');
      expect(updated?.waitingOnChild?.childExecutionId).toBe(childExecutionId);
      expect(updated?.waitingOnChild?.agentName).toBe('researcher');
      expect(updated?.waitingOnChild?.toolUse.id).toBe('toolu_abc');
      expect((updated?.checkpoint as { iteration: number }).iteration).toBe(3);
    });

    it('returns true when the write lands', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      const written = await agentExecutionRepository.setWaitingOnChild(
        exec.id,
        {
          childExecutionId: new mongoose.Types.ObjectId().toString(),
          agentName: 'researcher',
          toolUse: { id: 'toolu_ok', name: 'delegate_to_agent', arguments: '{}' },
          dispatchedAt: new Date(),
        },
        {}
      );

      expect(written).toBe(true);
    });

    it('returns false and writes nothing when abortedAt is already set', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.setAbortFlag(exec.id);

      const written = await agentExecutionRepository.setWaitingOnChild(
        exec.id,
        {
          childExecutionId: new mongoose.Types.ObjectId().toString(),
          agentName: 'researcher',
          toolUse: { id: 'toolu_aborted', name: 'delegate_to_agent', arguments: '{}' },
          dispatchedAt: new Date(),
        },
        { iteration: 4 }
      );

      expect(written).toBe(false);
      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.status).toBe('running');
      expect(updated?.waitingOnChild).toBeUndefined();
      expect(updated?.checkpoint).toBeUndefined();
    });

    it('markAbortedIfStatus aborts a child still in the read status and leaves one that moved on', async () => {
      const parked = await agentExecutionRepository.create(makeBaseExecution({ status: 'pending' }));
      const finished = await agentExecutionRepository.create(makeBaseExecution({ status: 'completed' }));

      expect(await agentExecutionRepository.markAbortedIfStatus(parked.id, ['pending'])).toBe(true);
      expect(await agentExecutionRepository.markAbortedIfStatus(finished.id, ['pending'])).toBe(false);

      const parkedAfter = await agentExecutionRepository.findById(parked.id);
      expect(parkedAfter?.status).toBe('aborted');
      expect(parkedAfter?.abortedAt).toBeInstanceOf(Date);
      expect(parkedAfter?.completedAt).toBeInstanceOf(Date);
      const finishedAfter = await agentExecutionRepository.findById(finished.id);
      expect(finishedAfter?.status).toBe('completed');
      expect(finishedAfter?.abortedAt).toBeUndefined();
    });

    it('clears waitingOnChild and resets status to running', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      await agentExecutionRepository.setWaitingOnChild(
        exec.id,
        {
          childExecutionId: new mongoose.Types.ObjectId().toString(),
          agentName: 'researcher',
          toolUse: { id: 'toolu_a', name: 'delegate_to_agent', arguments: '{}' },
          dispatchedAt: new Date(),
        },
        {}
      );

      const cleared = await agentExecutionRepository.clearWaitingOnChild(exec.id);
      expect(cleared).toBe(true);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.status).toBe('running');
      expect(updated?.waitingOnChild).toBeUndefined();
    });

    it('returns false and does NOT resurrect an aborted execution', async () => {
      // Race scenario: parent is awaiting_subagent -> user aborts -> continuation
      // Lambda already CAS-claimed to running. `markAborted` overwrites status,
      // but `clearWaitingOnChild` must NOT overwrite back to running.
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'awaiting_subagent' }));
      await agentExecutionRepository.setWaitingOnChild(
        exec.id,
        {
          childExecutionId: new mongoose.Types.ObjectId().toString(),
          agentName: 'researcher',
          toolUse: { id: 'toolu_x', name: 'delegate_to_agent', arguments: '{}' },
          dispatchedAt: new Date(),
        },
        {}
      );

      // Simulate the abort: setAbortFlag + markAborted both fire.
      await agentExecutionRepository.setAbortFlag(exec.id);
      await agentExecutionRepository.markAborted(exec.id);

      const cleared = await agentExecutionRepository.clearWaitingOnChild(exec.id);
      expect(cleared).toBe(false);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.status).toBe('aborted'); // preserved, not resurrected
      // waitingOnChild stays set when we skip - caller bails, doesn't resume.
      expect(updated?.waitingOnChild).toBeDefined();
    });
  });

  describe('setAbortFlag', () => {
    it('flags an active run', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.setAbortFlag(exec.id);
      expect(await agentExecutionRepository.checkAbortFlag(exec.id)).toBe(true);
    });

    it.each(['completed', 'failed', 'aborted'] as const)('leaves a %s run unflagged', async status => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ status }));
      await agentExecutionRepository.setAbortFlag(exec.id);
      expect(await agentExecutionRepository.checkAbortFlag(exec.id)).toBe(false);
    });
  });

  describe('incrementSubagentHandoffCount', () => {
    it('increments the counter independently of lambdaInvocationCount', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution({ lambdaInvocationCount: 2 }));

      expect(await agentExecutionRepository.incrementSubagentHandoffCount(exec.id)).toBe(1);
      expect(await agentExecutionRepository.incrementSubagentHandoffCount(exec.id)).toBe(2);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.subagentHandoffCount).toBe(2);
      expect(updated?.lambdaInvocationCount).toBe(2);
    });
  });

  describe('setSubagentConfig', () => {
    it('persists the subagentConfig snapshot on a child doc', async () => {
      const child = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.setSubagentConfig(child.id, {
        agentName: 'analyst',
        thoroughness: 'medium',
        maxIterations: 8,
        variables: { DOMAIN: 'auth' },
      });

      const updated = await agentExecutionRepository.findById(child.id);
      expect(updated?.subagentConfig?.agentName).toBe('analyst');
      expect(updated?.subagentConfig?.thoroughness).toBe('medium');
      expect(updated?.subagentConfig?.maxIterations).toBe(8);
      expect(updated?.subagentConfig?.variables).toEqual({ DOMAIN: 'auth' });
    });
  });

  describe('findByUserIdPaginated', () => {
    it('returns only the requested user, newest first', async () => {
      const userA = new mongoose.Types.ObjectId().toString();
      const userB = new mongoose.Types.ObjectId().toString();

      const olderA = await agentExecutionRepository.create(makeBaseExecution({ userId: userA, query: 'a-old' }));
      // Force a distinct timestamp for stable sort ordering.
      await new Promise(r => setTimeout(r, 10));
      const newerA = await agentExecutionRepository.create(makeBaseExecution({ userId: userA, query: 'a-new' }));
      await agentExecutionRepository.create(makeBaseExecution({ userId: userB, query: 'b' }));

      const { items, nextCursor } = await agentExecutionRepository.findByUserIdPaginated(userA, {}, { limit: 10 });

      expect(nextCursor).toBeNull();
      expect(items.map(i => i.id)).toEqual([newerA.id, olderA.id]);
      expect(items.every(i => i.userId === userA)).toBe(true);
    });

    it('omits synchronous in-process subagents but keeps background children', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const parent = await agentExecutionRepository.create(makeBaseExecution({ userId }));
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, parentExecutionId: parent.id, query: 'sync-child' })
      );
      const bgChild = await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          isBackgroundExecution: true,
          spawnedByExecutionId: parent.id,
          query: 'bg-child',
        })
      );

      const { items } = await agentExecutionRepository.findByUserIdPaginated(userId, {}, { limit: 10 });
      const ids = items.map(i => i.id).sort();
      expect(ids).toEqual([parent.id, bgChild.id].sort());
    });

    it('filters by status, model, and credit range', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'completed', model: 'opus', totalCreditsUsed: 50 })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'failed', model: 'opus', totalCreditsUsed: 200 })
      );
      await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'completed', model: 'haiku', totalCreditsUsed: 30 })
      );

      const byStatus = await agentExecutionRepository.findByUserIdPaginated(
        userId,
        { statuses: ['completed'] },
        { limit: 10 }
      );
      expect(byStatus.items).toHaveLength(2);

      const byModel = await agentExecutionRepository.findByUserIdPaginated(userId, { models: ['opus'] }, { limit: 10 });
      expect(byModel.items).toHaveLength(2);

      const byCredits = await agentExecutionRepository.findByUserIdPaginated(
        userId,
        { minCredits: 40, maxCredits: 100 },
        { limit: 10 }
      );
      expect(byCredits.items).toHaveLength(1);
      expect(byCredits.items[0].totalCreditsUsed).toBe(50);
    });

    it('paginates with a cursor and reports nextCursor when more results remain', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const created: string[] = [];
      for (let i = 0; i < 5; i++) {
        const exec = await agentExecutionRepository.create(makeBaseExecution({ userId, query: `q-${i}` }));
        created.push(exec.id);
        // Distinct timestamps so cursor ordering is deterministic.
        await new Promise(r => setTimeout(r, 5));
      }

      const firstPage = await agentExecutionRepository.findByUserIdPaginated(userId, {}, { limit: 2 });
      expect(firstPage.items).toHaveLength(2);
      expect(firstPage.nextCursor).not.toBeNull();
      // Newest first -> last two created.
      expect(firstPage.items.map(i => i.id)).toEqual([created[4], created[3]]);

      const secondPage = await agentExecutionRepository.findByUserIdPaginated(
        userId,
        {},
        { limit: 2, before: firstPage.nextCursor! }
      );
      expect(secondPage.items.map(i => i.id)).toEqual([created[2], created[1]]);

      const thirdPage = await agentExecutionRepository.findByUserIdPaginated(
        userId,
        {},
        { limit: 2, before: secondPage.nextCursor! }
      );
      expect(thirdPage.items.map(i => i.id)).toEqual([created[0]]);
      expect(thirdPage.nextCursor).toBeNull();
    });

    it('does not drop rows at a same-millisecond page boundary', async () => {
      // Reproduces the row-loss bug a `createdAt`-only `$lt` cursor caused
      // when several executions land at the exact same ms (e.g. a parent
      // batch-spawning background children in one tick).
      const userId = new mongoose.Types.ObjectId().toString();
      const sharedTimestamp = new Date('2026-06-01T12:00:00.000Z');
      const created: string[] = [];
      for (let i = 0; i < 4; i++) {
        const exec = await agentExecutionRepository.create(makeBaseExecution({ userId, query: `q-${i}` }));
        // Mongoose's `timestamps: true` overrides any `createdAt` passed to
        // `create()`, so force-stamp the shared value here.
        await AgentExecutionModel.updateOne(
          { _id: exec.id },
          { $set: { createdAt: sharedTimestamp } },
          { timestamps: false }
        );
        created.push(exec.id);
      }

      // Newest-first order at equal createdAt is by _id desc - ObjectIds
      // generated in sequence are monotonically increasing, so reverse the
      // creation order to get the expected output.
      const expectedOrder = [...created].reverse();

      const firstPage = await agentExecutionRepository.findByUserIdPaginated(userId, {}, { limit: 2 });
      expect(firstPage.items).toHaveLength(2);
      expect(firstPage.items.map(i => i.id)).toEqual(expectedOrder.slice(0, 2));
      expect(firstPage.nextCursor).not.toBeNull();

      const secondPage = await agentExecutionRepository.findByUserIdPaginated(
        userId,
        {},
        { limit: 2, before: firstPage.nextCursor! }
      );
      // Without the _id tiebreaker, these two rows would be silently dropped.
      expect(secondPage.items.map(i => i.id)).toEqual(expectedOrder.slice(2, 4));
      expect(secondPage.nextCursor).toBeNull();
    });

    it('ignores a malformed cursor and returns the newest page', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      await agentExecutionRepository.create(makeBaseExecution({ userId, query: 'a' }));

      const page = await agentExecutionRepository.findByUserIdPaginated(
        userId,
        {},
        { limit: 10, before: 'not-a-valid-cursor' }
      );
      expect(page.items).toHaveLength(1);
    });

    it('projects summary fields and excludes heavy fields', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const created = await agentExecutionRepository.create(
        makeBaseExecution({
          userId,
          status: 'completed',
          totalCreditsUsed: 42,
          // Heavy fields that the projection must exclude.
          iterationBilling: [
            {
              iteration: 1,
              inputTokens: 100,
              outputTokens: 50,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              credits: 42,
              model: 'test-model',
              timestamp: new Date(),
            },
          ],
        })
      );
      // Persist a realistic `result` payload so we can verify the dot-notation
      // projection (`result.totalIterations`) keeps the lightweight counter
      // but drops the heavy answer + steps payload.
      await AgentExecutionModel.updateOne(
        { _id: created.id },
        {
          $set: {
            result: {
              totalIterations: 3,
              answer: 'a very long final answer that must not leak into the list response',
              steps: [
                { type: 'thought', content: 'step-1' },
                { type: 'action', content: 'step-2' },
                { type: 'observation', content: 'step-3' },
              ],
            },
          },
        },
        { timestamps: false }
      );

      const { items } = await agentExecutionRepository.findByUserIdPaginated(userId, {}, { limit: 10 });
      expect(items).toHaveLength(1);
      const item = items[0];
      expect(item.totalCreditsUsed).toBe(42);
      expect(item.status).toBe('completed');
      // The lightweight counter under `result` survives - list views surface it.
      expect(item.totalIterations).toBe(3);
      // Summary shape - must not leak the heavy fields back to the client.
      expect(item).not.toHaveProperty('iterationBilling');
      expect(item).not.toHaveProperty('checkpoint');
      expect(item).not.toHaveProperty('approvedTools');
      // The full `result` object stays server-side: no answer, no step trace.
      const itemRecord = item as unknown as Record<string, unknown>;
      expect(itemRecord.answer).toBeUndefined();
      expect(itemRecord.steps).toBeUndefined();
      const itemResult = itemRecord.result as Record<string, unknown> | undefined;
      if (itemResult) {
        expect(itemResult.answer).toBeUndefined();
        expect(itemResult.steps).toBeUndefined();
      }
    });
  });

  // DAG decomposition (coordinate_task)

  describe('setDagSpec', () => {
    it('persists the full decomposition + toolUseId on the parent', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      await agentExecutionRepository.setDagSpec(parent.id, {
        toolUseId: 'tool_use_abc',
        tasks: [
          {
            id: 'explore',
            description: 'Search code',
            agentType: 'explore',
            dependsOn: [],
            onFailure: 'cascade',
          },
          {
            id: 'implement',
            description: 'Write code',
            agentType: 'general-purpose',
            dependsOn: ['explore'],
            onFailure: 'cascade',
          },
        ],
      });

      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.dagSpec?.toolUseId).toBe('tool_use_abc');
      expect(updated?.dagSpec?.tasks).toHaveLength(2);
      expect(updated?.dagSpec?.tasks[1].dependsOn).toEqual(['explore']);
    });
  });

  describe('setWaitingOnDagChildren / clearWaitingOnDagChildren', () => {
    it('transitions parent to awaiting_dag_children and persists pending node ids', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      await agentExecutionRepository.setWaitingOnDagChildren(parent.id, {
        pendingNodeIds: ['explore', 'plan'],
        toolUseId: 'tool_use_xyz',
        dispatchedAt: new Date(),
      });

      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.status).toBe('awaiting_dag_children');
      expect(updated?.waitingOnDagChildren?.pendingNodeIds).toEqual(['explore', 'plan']);
      expect(updated?.waitingOnDagChildren?.toolUseId).toBe('tool_use_xyz');
    });

    it('returns true when the write lands', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));

      const written = await agentExecutionRepository.setWaitingOnDagChildren(parent.id, {
        pendingNodeIds: ['n1'],
        toolUseId: 'tu_ok',
        dispatchedAt: new Date(),
      });

      expect(written).toBe(true);
    });

    it('returns false and writes nothing when abortedAt is already set', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.setAbortFlag(parent.id);

      const written = await agentExecutionRepository.setWaitingOnDagChildren(
        parent.id,
        { pendingNodeIds: ['n1'], toolUseId: 'tu_aborted', dispatchedAt: new Date() },
        { iteration: 2 }
      );

      expect(written).toBe(false);
      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.status).toBe('running');
      expect(updated?.waitingOnDagChildren).toBeUndefined();
      expect(updated?.checkpoint).toBeUndefined();
    });

    it('clearWaitingOnDagChildren transitions back to running and unsets the marker', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.setWaitingOnDagChildren(parent.id, {
        pendingNodeIds: ['n1'],
        toolUseId: 'tu1',
        dispatchedAt: new Date(),
      });

      const cleared = await agentExecutionRepository.clearWaitingOnDagChildren(parent.id);
      expect(cleared).toBe(true);

      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.status).toBe('running');
      expect(updated?.waitingOnDagChildren).toBeUndefined();
    });

    it('clearWaitingOnDagChildren refuses to resurrect an aborted parent', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'running' }));
      await agentExecutionRepository.setWaitingOnDagChildren(parent.id, {
        pendingNodeIds: ['n1'],
        toolUseId: 'tu1',
        dispatchedAt: new Date(),
      });
      await agentExecutionRepository.markAborted(parent.id);

      const cleared = await agentExecutionRepository.clearWaitingOnDagChildren(parent.id);
      expect(cleared).toBe(false);

      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.status).toBe('aborted');
    });
  });

  describe('findDagChildrenLean', () => {
    it('returns only DAG children of the parent, lean-projected', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'awaiting_dag_children' }));
      // A non-DAG subagent child (no dagNodeId) - should NOT be returned
      await agentExecutionRepository.create(makeBaseExecution({ status: 'running', parentExecutionId: parent.id }));
      // Two DAG children
      const dagChild1 = await agentExecutionRepository.create(
        makeBaseExecution({
          status: 'completed',
          parentExecutionId: parent.id,
          dagNodeId: 'explore',
          blockedBy: [],
          totalCreditsUsed: 10,
        })
      );
      const dagChild2 = await agentExecutionRepository.create(
        makeBaseExecution({
          status: 'pending',
          parentExecutionId: parent.id,
          dagNodeId: 'implement',
          blockedBy: ['explore'],
        })
      );

      const children = await agentExecutionRepository.findDagChildrenLean(parent.id);
      expect(children).toHaveLength(2);
      const byNode = new Map(children.map(c => [c.dagNodeId, c]));
      expect(byNode.get('explore')?.status).toBe('completed');
      expect(byNode.get('explore')?.totalCreditsUsed).toBe(10);
      expect(byNode.get('implement')?.blockedBy).toEqual(['explore']);
      // Sanity: dagChild ids returned
      const ids = new Set(children.map(c => String(c._id)));
      expect(ids.has(dagChild1.id)).toBe(true);
      expect(ids.has(dagChild2.id)).toBe(true);
    });
  });

  describe('cleanupStaleActive excludes DAG waiting parents', () => {
    it('does not auto-abort a parent in awaiting_dag_children', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const parent = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'awaiting_dag_children' })
      );
      // Force the doc's updatedAt past the cutoff
      await (agentExecutionRepository as unknown as { model: mongoose.Model<unknown> }).model.updateOne(
        { _id: parent.id },
        { $set: { updatedAt: new Date(Date.now() - 60 * 60 * 1000) } },
        { timestamps: false }
      );

      const swept = await agentExecutionRepository.cleanupStaleActive(userId, 20 * 60 * 1000);
      expect(swept).toEqual([]);

      const after = await agentExecutionRepository.findById(parent.id);
      expect(after?.status).toBe('awaiting_dag_children');
    });
  });

  describe('stale sweeps skip loop runs parked at the confidence gate', () => {
    it('leaves a gate-paused loop run alone but still aborts a gate-paused chat run', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const pendingGate = { iteration: 1, confidence: 0.2, reason: 'thin', requestedAt: new Date() };
      const parked = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'paused', loopId: 'loop-1', pendingGate })
      );
      const chat = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'paused', pendingGate }));
      await (agentExecutionRepository as unknown as { model: mongoose.Model<unknown> }).model.updateMany(
        { _id: { $in: [parked.id, chat.id] } },
        { $set: { updatedAt: new Date(Date.now() - 60 * 60 * 1000) } },
        { timestamps: false }
      );

      const olderThan = new Date(Date.now() - 20 * 60 * 1000);
      expect(await agentExecutionRepository.findStaleActiveIds({ userId, olderThan })).toEqual([chat.id]);
      expect(await agentExecutionRepository.cleanupStaleActive(userId, 20 * 60 * 1000)).toEqual([chat.id]);
      expect((await agentExecutionRepository.findById(parked.id))?.status).toBe('paused');
    });
  });

  describe('claimExecution covers awaiting_dag_children', () => {
    it('atomically transitions awaiting_dag_children → continuing exactly once', async () => {
      const parent = await agentExecutionRepository.create(makeBaseExecution({ status: 'awaiting_dag_children' }));

      const first = await agentExecutionRepository.claimExecution(parent.id, ['awaiting_dag_children'], 'continuing');
      const second = await agentExecutionRepository.claimExecution(parent.id, ['awaiting_dag_children'], 'continuing');

      expect(first).toBe(true);
      expect(second).toBe(false);

      const updated = await agentExecutionRepository.findById(parent.id);
      expect(updated?.status).toBe('continuing');
    });
  });

  describe('markAbandoned', () => {
    const SWEEPABLE_STATUSES: AgentExecutionStatus[] = ACTIVE_STATUSES.filter(
      s => s !== 'awaiting_subagent' && s !== 'awaiting_dag_children'
    );

    it('flips sweepable executions to failed/abandoned and returns the affected docs', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const created = await Promise.all(
        SWEEPABLE_STATUSES.map(status => agentExecutionRepository.create(makeBaseExecution({ userId, status })))
      );
      const ids = created.map(c => c.id);

      const result = await agentExecutionRepository.markAbandoned(ids);

      expect(result).toHaveLength(SWEEPABLE_STATUSES.length);
      expect(new Set(result.map(r => r.id))).toEqual(new Set(ids));
      expect(result.every(r => r.userId === userId)).toBe(true);

      for (const id of ids) {
        const updated = await AgentExecutionModel.findById(id);
        expect(updated?.status).toBe('failed');
        expect(updated?.failureReason).toBe('abandoned');
        expect(updated?.completedAt).toBeInstanceOf(Date);
        expect(updated?.error?.message).toMatch(/abandoned/i);
      }
    });

    it('returns the linked quest id and the updatedAt from before the sweep wrote', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const created = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'running', linkedQuestId: 'real-quest-1' })
      );
      const before = (await AgentExecutionModel.findById(created.id))!.updatedAt;

      const [swept] = await agentExecutionRepository.markAbandoned([created.id]);

      expect(swept.linkedQuestId).toBe('real-quest-1');
      expect(swept.lastUpdatedAt).toEqual(before);
    });

    it('refuses to clobber an execution that has already reached a terminal state', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const completed = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'completed' }));
      const aborted = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'aborted' }));

      const result = await agentExecutionRepository.markAbandoned([completed.id, aborted.id]);

      expect(result).toHaveLength(0);
      const completedAfter = await AgentExecutionModel.findById(completed.id);
      const abortedAfter = await AgentExecutionModel.findById(aborted.id);
      expect(completedAfter?.status).toBe('completed');
      expect(abortedAfter?.status).toBe('aborted');
      expect(completedAfter?.failureReason).toBeUndefined();
    });

    it('leaves awaiting_subagent alone — a healthy parent can legitimately idle for hours', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const waiting = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'awaiting_subagent' }));

      const result = await agentExecutionRepository.markAbandoned([waiting.id]);

      expect(result).toHaveLength(0);
      const after = await AgentExecutionModel.findById(waiting.id);
      expect(after?.status).toBe('awaiting_subagent');
    });

    it('returns an empty array for an empty id list without touching the database', async () => {
      const result = await agentExecutionRepository.markAbandoned([]);
      expect(result).toEqual([]);
    });

    it('returns only docs actually flipped — a doc that transitioned out of sweepable mid-call is omitted', async () => {
      // Simulate the TOCTOU window: a sweepable doc exists when the caller
      // builds the id list, but transitions to a terminal status before
      // markAbandoned runs its update. The function must not report that
      // id as "marked" - otherwise a caller emitting a WS `failed` event
      // would contradict the doc's real terminal state.
      const userId = new mongoose.Types.ObjectId().toString();
      const survivor = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'awaiting_permission' })
      );
      const racer = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));

      // The "race": pretend `racer` naturally completed between caller's read
      // and our update.
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(racer.id) },
        { $set: { status: 'completed' } }
      );

      const result = await agentExecutionRepository.markAbandoned([survivor.id, racer.id]);

      expect(result).toHaveLength(1);
      expect(result[0]!.id).toBe(survivor.id);
      const racerAfter = await AgentExecutionModel.findById(racer.id);
      expect(racerAfter?.status).toBe('completed');
      expect(racerAfter?.failureReason).toBeUndefined();
    });
  });

  describe('cleanupStaleActive (reactive sweep contract)', () => {
    it('writes aborted (NOT failed/abandoned) — IterationStream + agentExecutor branch on this status', async () => {
      // Regression guard: changing this terminal status would shift the
      // chat-bubble UX (`useAgentExecution.ts` patches a different reply for
      // `failed` vs `aborted`) and the subagent-observation text in
      // `agentExecutor.ts`. The operator/cron path (`markAbandoned`) is
      // where the new `failed`/`abandoned` classification belongs.
      const userId = new mongoose.Types.ObjectId().toString();
      const stale = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'awaiting_permission' }));
      const longAgo = new Date(Date.now() - 60 * 60 * 1000);
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(stale.id) },
        { $set: { updatedAt: longAgo } }
      );

      const ids = await agentExecutionRepository.cleanupStaleActive(userId, 30 * 60 * 1000);

      expect(ids).toEqual([stale.id]);
      const after = await AgentExecutionModel.findById(stale.id);
      expect(after?.status).toBe('aborted');
      expect(after?.failureReason).toBeUndefined();
      expect(after?.abortedAt).toBeInstanceOf(Date);
    });

    it('returns only the executions the guarded write actually took', async () => {
      // Callers settle the quests behind these ids, so an id the write did not
      // transition is not merely noise: that run completed naturally, and its
      // quest can still be `pending` while `persistRunAsQuest` fills in the real
      // answer. Settling on it stamps an abandoned-run error over a success.
      const userId = new mongoose.Types.ObjectId().toString();
      const longAgo = new Date(Date.now() - 60 * 60 * 1000);
      const stale = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));
      const racer = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));
      await AgentExecutionModel.collection.updateMany(
        { _id: { $in: [stale.id, racer.id].map(id => new mongoose.Types.ObjectId(id)) } },
        { $set: { updatedAt: longAgo } }
      );

      // Land the natural completion in the window between the id read and the
      // guarded write - the only place this race can happen.
      const realUpdateMany = AgentExecutionModel.updateMany.bind(AgentExecutionModel);
      const spy = vi.spyOn(AgentExecutionModel, 'updateMany').mockImplementation((async (
        filter: mongoose.QueryFilter<unknown>,
        update: mongoose.UpdateQuery<unknown>
      ) => {
        await AgentExecutionModel.collection.updateOne(
          { _id: new mongoose.Types.ObjectId(racer.id) },
          { $set: { status: 'completed' } }
        );
        return realUpdateMany(filter, update);
      }) as unknown as typeof AgentExecutionModel.updateMany);

      try {
        expect(await agentExecutionRepository.cleanupStaleActive(userId, 30 * 60 * 1000)).toEqual([stale.id]);
      } finally {
        spy.mockRestore();
      }

      expect((await AgentExecutionModel.findById(racer.id))?.status).toBe('completed');
    });
  });

  describe('findStaleActiveIds', () => {
    it('returns only sweepable docs older than the cutoff', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const longAgo = new Date(Date.now() - 60 * 60 * 1000);

      const stale = await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'awaiting_permission' }));
      // Backdate updatedAt so it qualifies as stale.
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(stale.id) },
        { $set: { updatedAt: longAgo } }
      );

      // Fresh - should NOT be returned.
      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'awaiting_permission' }));
      // Excluded status - should NOT be returned even if backdated.
      const subagent = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'awaiting_subagent' })
      );
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(subagent.id) },
        { $set: { updatedAt: longAgo } }
      );

      const cutoff = new Date(Date.now() - 30 * 60 * 1000);
      const ids = await agentExecutionRepository.findStaleActiveIds({ olderThan: cutoff });

      expect(ids).toEqual([stale.id]);
    });
  });

  describe('quest settlement retry marker', () => {
    it('markQuestSettlementFailed stamps a timestamp the retry pass can find', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status: 'failed' }));

      await agentExecutionRepository.markQuestSettlementFailed([execution.id]);

      const after = await AgentExecutionModel.findById(execution.id);
      expect(after?.questSettlementFailedAt).toBeInstanceOf(Date);
    });

    it('clearQuestSettlementFailed removes the marker', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status: 'failed' }));
      await agentExecutionRepository.markQuestSettlementFailed([execution.id]);

      await agentExecutionRepository.clearQuestSettlementFailed([execution.id]);

      const after = await AgentExecutionModel.findById(execution.id);
      expect(after?.questSettlementFailedAt).toBeUndefined();
    });

    it('findFailedQuestSettlementIds returns only markers older than the cutoff, oldest first', async () => {
      const older = await agentExecutionRepository.create(makeBaseExecution({ status: 'failed' }));
      const newer = await agentExecutionRepository.create(makeBaseExecution({ status: 'failed' }));
      const unmarked = await agentExecutionRepository.create(makeBaseExecution({ status: 'failed' }));

      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(older.id) },
        { $set: { questSettlementFailedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) } }
      );
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(newer.id) },
        { $set: { questSettlementFailedAt: new Date(Date.now() - 1 * 60 * 60 * 1000) } }
      );

      const cutoff = new Date();
      const results = await agentExecutionRepository.findFailedQuestSettlementIds({ limit: 10, olderThan: cutoff });

      expect(results.map(r => r.id)).toEqual([older.id, newer.id]);
      expect(results.map(r => r.id)).not.toContain(unmarked.id);
    });

    it('findFailedQuestSettlementIds excludes a marker not yet older than the cutoff', async () => {
      // Guards the candidate-selection race: a marker from the caller's own
      // current tick must not be retried again in the same pass.
      const execution = await agentExecutionRepository.create(makeBaseExecution({ status: 'failed' }));
      const cutoff = new Date(Date.now() - 60 * 60 * 1000);
      await agentExecutionRepository.markQuestSettlementFailed([execution.id]);

      const results = await agentExecutionRepository.findFailedQuestSettlementIds({ limit: 10, olderThan: cutoff });

      expect(results).toEqual([]);
    });

    it('findFailedQuestSettlementIds respects the limit', async () => {
      const executions = await Promise.all(
        Array.from({ length: 3 }, () => agentExecutionRepository.create(makeBaseExecution({ status: 'failed' })))
      );
      const failedAt = new Date('2026-01-01T00:00:00.000Z');
      const cutoff = new Date('2026-01-01T00:00:01.000Z');
      await AgentExecutionModel.collection.updateMany(
        { _id: { $in: executions.map(e => new mongoose.Types.ObjectId(e.id)) } },
        { $set: { questSettlementFailedAt: failedAt } }
      );

      const results = await agentExecutionRepository.findFailedQuestSettlementIds({ limit: 2, olderThan: cutoff });

      expect(results).toHaveLength(2);
    });
  });

  describe('listStuck', () => {
    it('returns stuck executions ordered oldest-first', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const longAgo = new Date(Date.now() - 60 * 60 * 1000);
      const veryLongAgo = new Date(Date.now() - 120 * 60 * 1000);

      const newerStale = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'awaiting_permission', query: 'newer' })
      );
      const olderStale = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'paused', query: 'older' })
      );
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(newerStale.id) },
        { $set: { updatedAt: longAgo } }
      );
      await AgentExecutionModel.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(olderStale.id) },
        { $set: { updatedAt: veryLongAgo } }
      );

      const items = await agentExecutionRepository.listStuck({
        olderThan: new Date(Date.now() - 30 * 60 * 1000),
        limit: 10,
      });

      expect(items.map(i => i.query)).toEqual(['older', 'newer']);
    });
  });

  // Confidence-gate telemetry (#56 M1.1). Locks the atomic accumulators and the
  // derived read-facing summary (avgConfidence = sum / evaluated), including the
  // continuation-Lambda invariant (increments compose across separate calls).
  describe('confidence telemetry', () => {
    it('initializes a fresh execution with a zeroed telemetry subdoc (min defaults to 1)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());

      const created = await agentExecutionRepository.findById(exec.id);
      expect(created?.confidenceTelemetry).toMatchObject({
        evaluatedCount: 0,
        emittedCount: 0,
        minConfidence: 1,
        confidenceSum: 0,
      });
    });

    it('accumulates evaluated count, sum, and running min across calls', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.7, { belowThreshold: false });
      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.1, { belowThreshold: true });
      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.7, { belowThreshold: false });

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.confidenceTelemetry?.evaluatedCount).toBe(3);
      expect(updated?.confidenceTelemetry?.confidenceSum).toBeCloseTo(1.5, 10);
      expect(updated?.confidenceTelemetry?.minConfidence).toBeCloseTo(0.1, 10);
      expect(updated?.confidenceTelemetry?.emittedCount).toBe(0);
    });

    it('pauses on a streak: a low iteration then a high one resets, two lows in a row build it', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const record = (confidence: number, belowThreshold: boolean) =>
        agentExecutionRepository.recordIterationConfidence(exec.id, confidence, { belowThreshold });

      expect(await record(0.3, true)).toBe(1);
      expect(await record(0.8, false)).toBe(0);
      expect(await record(0.3, true)).toBe(1);
      expect(await record(0.2, true)).toBe(2);
    });

    it('keeps the streak on the doc across a continuation and resets it when the gate pauses', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.3, { belowThreshold: true });

      // A continuation Lambda starts with fresh memory; the streak is read back off the doc.
      expect((await agentExecutionRepository.findById(exec.id))?.lowConfidenceStreak).toBe(1);
      expect(await agentExecutionRepository.recordIterationConfidence(exec.id, 0.2, { belowThreshold: true })).toBe(2);

      await agentExecutionRepository.setPendingGate(exec.id, {
        iteration: 1,
        confidence: 0.2,
        reason: 'low',
        requestedAt: new Date(),
      });
      expect((await agentExecutionRepository.findById(exec.id))?.lowConfidenceStreak).toBe(0);
      expect(await agentExecutionRepository.recordIterationConfidence(exec.id, 0.2, { belowThreshold: true })).toBe(1);
    });

    it('clearPendingGate moves each resolved gate into gateHistory, oldest first', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const gate = (iteration: number) => ({
        iteration,
        confidence: 0.2,
        reason: `low ${iteration}`,
        requestedAt: new Date(),
      });

      await agentExecutionRepository.setPendingGate(exec.id, gate(1));
      expect(await agentExecutionRepository.clearPendingGate(exec.id, 'resumed', 'user-1')).toBe(true);
      await agentExecutionRepository.setPendingGate(exec.id, gate(3));
      expect(await agentExecutionRepository.clearPendingGate(exec.id, 'rejected')).toBe(true);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.pendingGate).toBeUndefined();
      expect(updated?.gateHistory).toMatchObject([
        { iteration: 1, reason: 'low 1', resolution: 'resumed', resolvedBy: 'user-1' },
        { iteration: 3, reason: 'low 3', resolution: 'rejected' },
      ]);
      expect(updated?.gateHistory?.[0].resolvedAt).toBeInstanceOf(Date);
      expect(updated?.gateHistory?.[1].resolvedBy).toBeUndefined();
    });

    it('clearPendingGate returns false on an aborted run and leaves its gate in place', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.setPendingGate(exec.id, {
        iteration: 1,
        confidence: 0.2,
        reason: 'low',
        requestedAt: new Date(),
      });
      await AgentExecutionModel.updateOne({ _id: exec.id }, { $set: { abortedAt: new Date() } });

      expect(await agentExecutionRepository.clearPendingGate(exec.id, 'resumed')).toBe(false);
      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.pendingGate).toMatchObject({ reason: 'low' });
      expect(updated?.gateHistory).toBeUndefined();
    });

    it('keeps the streak and holds the result on a completion pause, and clears both with the gate', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.2, { belowThreshold: true });
      const completion = {
        answer: 'done',
        replyText: 'done',
        totalTokens: 10,
        totalIterations: 2,
        reachedMaxIterations: false,
        canReconsider: true,
        lowConfidence: { confidence: 0.2, reason: 'low' },
        generatedImages: ['img.png'],
        allSideEffects: [],
      };

      await agentExecutionRepository.setPendingGate(
        exec.id,
        { iteration: 1, confidence: 0.2, reason: 'low', requestedAt: new Date() },
        { completion, checkpoint: { iteration: 2, steps: ['final'] } }
      );
      const paused = await agentExecutionRepository.findById(exec.id);
      expect(paused?.lowConfidenceStreak).toBe(1);
      expect(paused?.pendingCompletion).toMatchObject(completion);
      expect(paused?.checkpoint).toEqual({ iteration: 2, steps: ['final'] });

      const checkpoint = { iteration: 2, steps: [] };
      expect(await agentExecutionRepository.clearPendingGate(exec.id, 'resumed', undefined, { checkpoint })).toBe(true);
      const cleared = await agentExecutionRepository.findById(exec.id);
      expect(cleared?.pendingGate).toBeUndefined();
      expect(cleared?.pendingCompletion).toBeUndefined();
      expect(cleared?.checkpoint).toEqual(checkpoint);
      // A repeated or racing gate response finds no live gate to act on.
      expect(await agentExecutionRepository.clearPendingGate(exec.id, 'resumed')).toBe(false);
    });

    it('clearPendingGate with keepCompletion drops the gate but keeps the held completion', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const completion = { answer: 'done', replyText: 'done', totalTokens: 10, totalIterations: 2 };
      await agentExecutionRepository.setPendingGate(
        exec.id,
        { iteration: 1, confidence: 0.2, reason: 'low', requestedAt: new Date() },
        { completion: completion as never, checkpoint: { iteration: 2, steps: [] } }
      );

      expect(
        await agentExecutionRepository.clearPendingGate(exec.id, 'rejected', undefined, { keepCompletion: true })
      ).toBe(true);
      const kept = await agentExecutionRepository.findById(exec.id);
      expect(kept?.pendingGate).toBeUndefined();
      expect(kept?.pendingCompletion).toMatchObject(completion);
    });

    it('markComplete drops a held completion in the same write', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await agentExecutionRepository.setPendingGate(
        exec.id,
        { iteration: 1, confidence: 0.2, reason: 'low', requestedAt: new Date() },
        {
          completion: { answer: 'done', replyText: 'done', totalTokens: 1, totalIterations: 1 } as never,
          checkpoint: { iteration: 1, steps: [] },
        }
      );

      await agentExecutionRepository.markComplete(exec.id, { answer: 'done' });
      const done = await agentExecutionRepository.findById(exec.id);
      expect(done?.status).toBe('completed');
      expect(done?.pendingCompletion).toBeUndefined();
    });

    it('records the latest evaluated confidence on the doc, whether or not it was below threshold', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      expect((await agentExecutionRepository.findById(exec.id))?.lastConfidence).toBeUndefined();

      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.3, { belowThreshold: true });
      expect((await agentExecutionRepository.findById(exec.id))?.lastConfidence).toBe(0.3);

      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.8, { belowThreshold: false });
      expect((await agentExecutionRepository.findById(exec.id))?.lastConfidence).toBe(0.8);
    });

    it('advances only the streak when told not to record telemetry (a scripted score)', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      const scripted = (confidence: number, belowThreshold: boolean) =>
        agentExecutionRepository.recordIterationConfidence(exec.id, confidence, {
          belowThreshold,
          recordTelemetry: false,
        });

      expect(await scripted(0.1, true)).toBe(1);
      expect(await scripted(0.1, true)).toBe(2);
      // Above threshold with no telemetry leaves nothing to `$inc`; the reset must still land.
      expect(await scripted(0.9, false)).toBe(0);

      expect((await agentExecutionRepository.findById(exec.id))?.confidenceTelemetry).toMatchObject({
        evaluatedCount: 0,
        minConfidence: 1,
        confidenceSum: 0,
      });
    });

    it('starts the streak from a doc written before the field existed', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());
      await AgentExecutionModel.updateOne({ _id: exec.id }, { $unset: { lowConfidenceStreak: '' } });

      expect(await agentExecutionRepository.recordIterationConfidence(exec.id, 0.3, { belowThreshold: true })).toBe(1);
    });

    it('increments emittedCount independently of evaluatedCount', async () => {
      const exec = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.recordIterationConfidence(exec.id, 0.4, { belowThreshold: true });
      await agentExecutionRepository.recordGateEmitted(exec.id);

      const updated = await agentExecutionRepository.findById(exec.id);
      expect(updated?.confidenceTelemetry?.evaluatedCount).toBe(1);
      expect(updated?.confidenceTelemetry?.emittedCount).toBe(1);
    });

    it('derives avgConfidence and omits the summary when the gate never evaluated (via listStuck)', async () => {
      const userId = new mongoose.Types.ObjectId().toString();
      const evaluated = await agentExecutionRepository.create(
        makeBaseExecution({ userId, status: 'paused', query: 'evaluated' })
      );
      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'paused', query: 'untouched' }));

      await agentExecutionRepository.recordIterationConfidence(evaluated.id, 0.8, { belowThreshold: false });
      await agentExecutionRepository.recordIterationConfidence(evaluated.id, 0.2, { belowThreshold: true });
      await agentExecutionRepository.recordGateEmitted(evaluated.id);

      const old = new Date(Date.now() - 60 * 60 * 1000);
      await AgentExecutionModel.collection.updateMany({ userId, status: 'paused' }, { $set: { updatedAt: old } });

      const items = await agentExecutionRepository.listStuck({
        olderThan: new Date(Date.now() - 30 * 60 * 1000),
        userId,
        limit: 10,
      });

      const evaluatedItem = items.find(i => i.query === 'evaluated');
      const untouchedItem = items.find(i => i.query === 'untouched');

      expect(evaluatedItem?.confidenceTelemetry).toEqual({
        evaluatedCount: 2,
        emittedCount: 1,
        minConfidence: expect.closeTo(0.2, 10),
        avgConfidence: expect.closeTo(0.5, 10),
      });
      // evaluatedCount 0 -> no signal -> summary omitted (no misleading avg NaN).
      expect(untouchedItem?.confidenceTelemetry).toBeUndefined();
    });
  });

  // Typed timeout signal replaces error.message substring matching.
  // These tests lock the contract end-to-end (write via `markFailed`, read via
  // `findById` and `getPollableStatus`) so a future projection or schema tweak
  // can't silently regress the snapshot/timeout-detection flow.
  describe('markFailed — timedOut flag', () => {
    it('persists timedOut: true when the failure was a deadline timeout', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.markFailed(execution.id, {
        message: 'Subagent stopped before Lambda deadline',
        timedOut: true,
      });

      const updated = await agentExecutionRepository.findById(execution.id);
      expect(updated?.status).toBe('failed');
      expect(updated?.error?.message).toBe('Subagent stopped before Lambda deadline');
      expect(updated?.error?.timedOut).toBe(true);
    });

    it('persists timedOut: false for a non-timeout failure', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.markFailed(execution.id, {
        message: 'LLM API returned 500',
        timedOut: false,
      });

      const updated = await agentExecutionRepository.findById(execution.id);
      expect(updated?.error?.timedOut).toBe(false);
    });

    it('leaves timedOut undefined when the caller omits it (legacy-doc semantics)', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.markFailed(execution.id, {
        message: 'Some generic failure',
      });

      const updated = await agentExecutionRepository.findById(execution.id);
      expect(updated?.error?.message).toBe('Some generic failure');
      expect(updated?.error?.timedOut).toBeUndefined();
    });

    it('surfaces timedOut through getPollableStatus so callers can read the typed signal', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.markFailed(execution.id, {
        message: 'Subagent stopped before Lambda deadline',
        timedOut: true,
      });

      const pollable = await agentExecutionRepository.getPollableStatus(execution.id);
      expect(pollable?.status).toBe('failed');
      expect(pollable?.error?.timedOut).toBe(true);
    });
  });

  it('persists loopId so a continuation re-offers the loop ticket tools', async () => {
    const execution = await agentExecutionRepository.create({ ...makeBaseExecution(), loopId: 'loop-1' });
    expect((await agentExecutionRepository.findById(execution.id))?.loopId).toBe('loop-1');
  });

  describe('markFailed - failureReason', () => {
    it('writes failureReason at the top level, not into the error subdoc', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.markFailed(execution.id, {
        message: 'Insufficient credits to run agent execution',
        failureReason: 'insufficient_credits',
      });

      const updated = await agentExecutionRepository.findById(execution.id);
      expect(updated?.failureReason).toBe('insufficient_credits');
      expect(updated?.error).not.toHaveProperty('failureReason');
    });

    it('leaves failureReason unset when the caller omits it', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.markFailed(execution.id, { message: 'LLM API returned 500' });

      const updated = await agentExecutionRepository.findById(execution.id);
      expect(updated?.failureReason).toBeUndefined();
    });
  });

  describe('findBillingBySessionId', () => {
    it('returns every execution for the session when no org is given (admin view)', async () => {
      const sessionId = new mongoose.Types.ObjectId().toString();
      await agentExecutionRepository.create(makeBaseExecution({ sessionId, organizationId: 'org-1' }));
      await agentExecutionRepository.create(makeBaseExecution({ sessionId, organizationId: 'org-2' }));

      const rows = await agentExecutionRepository.findBillingBySessionId(sessionId);
      expect(rows).toHaveLength(2);
    });

    it('scopes to a single org when given (no cross-org executions leak to a non-admin)', async () => {
      const sessionId = new mongoose.Types.ObjectId().toString();
      await agentExecutionRepository.create(makeBaseExecution({ sessionId, organizationId: 'org-1' }));
      await agentExecutionRepository.create(makeBaseExecution({ sessionId, organizationId: 'org-2' }));

      const rows = await agentExecutionRepository.findBillingBySessionId(sessionId, 'org-1');
      expect(rows).toHaveLength(1);
    });
  });

  // Mongoose's default `minimize` strips empty objects on the read boundary (`toObject()`), which
  // silently deleted `input: {}` from a checkpointed zero-argument tool call. The resumed run then
  // replayed a `tool_use` block with no `input` and Anthropic rejected the request with
  // "messages.N.content.0.tool_use.input: Field required".
  describe('empty-object preservation on Mixed payloads', () => {
    it('reads back a checkpointed zero-argument tool_use with its empty input intact', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());
      const checkpoint = {
        iteration: 1,
        messages: [
          { role: 'user', content: 'what time is it?' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'toolu_1', name: 'current_datetime', input: {} }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Saturday' }],
          },
        ],
      };

      await agentExecutionRepository.updateCheckpoint(execution.id, checkpoint);
      const reloaded = await agentExecutionRepository.findById(execution.id);

      const restored = reloaded?.checkpoint as typeof checkpoint;
      const toolUse = (restored.messages[1].content as Array<Record<string, unknown>>)[0];
      expect(toolUse).toHaveProperty('input');
      expect(toolUse.input).toEqual({});
    });

    it('reads back a pending permission for a zero-argument tool with its empty toolInput intact', async () => {
      const execution = await agentExecutionRepository.create(makeBaseExecution());

      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: { toolName: 'current_datetime', toolInput: {}, requestedAt: new Date() },
      });
      const reloaded = await agentExecutionRepository.findById(execution.id);

      expect(reloaded?.pendingPermission).toHaveProperty('toolInput');
      expect(reloaded?.pendingPermission?.toolInput).toEqual({});
    });
  });

  describe('approvePendingPermission', () => {
    const pause = () => ({
      toolName: 'image_generation',
      toolInput: { prompt: 'cat' },
      toolCallId: 'toolu_1',
      gatedToolCalls: [{ id: 'toolu_1', name: 'image_generation', input: '{"prompt":"cat"}' }],
      requestedAt: new Date(),
    });

    it('marks the pause approved while keeping the withheld calls the executor has to replay', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(true);

      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.pendingPermission?.approved).toBe(true);
      expect(reloaded?.pendingPermission?.gatedToolCalls).toEqual([
        { id: 'toolu_1', name: 'image_generation', input: '{"prompt":"cat"}' },
      ]);
    });

    it('does not land when the run is no longer awaiting permission', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'running' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(false);
      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.pendingPermission?.approved).toBeUndefined();
    });

    it('does not land when there is no pause to approve', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );

      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(false);
    });

    it('is idempotent once the caller has advanced status off awaiting_permission, as the real approve handler does', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(true);
      // `agentExecute.ts` moves status to 'continuing' right after a successful approve
      // (before invoking the resume Lambda), so the status clause alone would already
      // catch a retry landing after that point.
      await agentExecutionRepository.updateStatus(execution.id, 'continuing' as AgentExecutionStatus);
      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(false);
    });

    it('does not land a second approval while status is still awaiting_permission', async () => {
      // The status clause alone is not enough here: `timestamps: true` bumps `updatedAt`
      // on every write, so a `$set` to the same `approved: true` value still reports
      // `modifiedCount > 0` even though nothing actually changed. Only the
      // `pendingPermission.approved: { $ne: true }` filter clause catches a retry that
      // races ahead of the status flip to 'continuing'.
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(true);
      expect(await agentExecutionRepository.approvePendingPermission(execution.id)).toBe(false);
    });

    it('folds a remembered-tool approval into the same CAS write', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(
        await agentExecutionRepository.approvePendingPermission(execution.id, { approvedTool: 'image_generation' })
      ).toBe(true);

      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.pendingPermission?.approved).toBe(true);
      expect(reloaded?.approvedTools).toContain('image_generation');
    });

    it('does not land when toolCallId names a different pause than the one persisted', async () => {
      // Two withheld calls to the same tool: cat's approval must not land against
      // a since-replaced pause on dog just because the tool name still matches.
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: { ...pause(), toolCallId: 'toolu_dog' },
      });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id, { toolCallId: 'toolu_cat' })).toBe(
        false
      );
      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.pendingPermission?.approved).toBeUndefined();
    });

    it('lands when toolCallId matches the persisted pause', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: { ...pause(), toolCallId: 'toolu_dog' },
      });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id, { toolCallId: 'toolu_dog' })).toBe(
        true
      );
    });
  });

  describe('updatePermissionState matchToolCallId', () => {
    const pause = () => ({
      toolName: 'image_generation',
      toolInput: { prompt: 'cat' },
      toolCallId: 'toolu_1',
      gatedToolCalls: [{ id: 'toolu_1', name: 'image_generation', input: '{"prompt":"cat"}' }],
      requestedAt: new Date(),
    });

    it('does not clear the pause when matchToolCallId names a different one than the one persisted', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: { ...pause(), toolCallId: 'toolu_dog' },
      });

      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: null,
        matchToolCallId: 'toolu_cat',
      });

      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.pendingPermission).toBeDefined();
    });

    it('clears the pause when matchToolCallId matches the persisted one', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: { ...pause(), toolCallId: 'toolu_dog' },
      });

      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: null,
        matchToolCallId: 'toolu_dog',
      });

      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.pendingPermission).toBeUndefined();
    });
  });

  describe('denyPendingPermission', () => {
    const pause = () => ({
      toolName: 'image_generation',
      toolInput: { prompt: 'cat' },
      toolCallId: 'toolu_1',
      gatedToolCalls: [{ id: 'toolu_1', name: 'image_generation', input: '{"prompt":"cat"}' }],
      requestedAt: new Date(),
    });

    it('clears the pause, records the denied tool, and fails the run in one write', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      const denied = await agentExecutionRepository.denyPendingPermission(execution.id, {
        toolCallId: 'toolu_1',
        deniedTool: 'image_generation',
        errorMessage: 'Execution stopped: you denied "image_generation".',
      });

      expect(denied).toBe(true);
      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.status).toBe('failed');
      expect(reloaded?.pendingPermission).toBeUndefined();
      expect(reloaded?.deniedTools).toContain('image_generation');
      expect(reloaded?.error?.message).toBe('Execution stopped: you denied "image_generation".');
      expect(reloaded?.error?.callerSafe).toBe(true);
    });

    it('does not land when toolCallId names a different pause than the one persisted', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, {
        pendingPermission: { ...pause(), toolCallId: 'toolu_dog' },
      });

      const denied = await agentExecutionRepository.denyPendingPermission(execution.id, {
        toolCallId: 'toolu_cat',
        errorMessage: 'Execution stopped: you denied "image_generation".',
      });

      expect(denied).toBe(false);
      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.status).toBe('awaiting_permission');
      expect(reloaded?.pendingPermission).toBeDefined();
    });

    // The concrete race the review flagged: two tabs answer the same pause. Whichever
    // side's CAS lands first (approve or deny) must be the only one that can act -
    // the loser's write must be a no-op, not a partial mutation.
    it('cannot clear a pause that a concurrent approval already claimed', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(await agentExecutionRepository.approvePendingPermission(execution.id, { toolCallId: 'toolu_1' })).toBe(
        true
      );

      const denied = await agentExecutionRepository.denyPendingPermission(execution.id, {
        toolCallId: 'toolu_1',
        errorMessage: 'Execution stopped: you denied "image_generation".',
      });

      expect(denied).toBe(false);
      const reloaded = await agentExecutionRepository.findById(execution.id);
      // The approval's claim survives intact: still approved, still awaiting the
      // executor's replay, not clobbered into `failed` by the losing denial.
      expect(reloaded?.status).toBe('awaiting_permission');
      expect(reloaded?.pendingPermission?.approved).toBe(true);
    });

    it('cannot land after a concurrent denial already won and failed the run', async () => {
      const execution = await agentExecutionRepository.create(
        makeBaseExecution({ status: 'awaiting_permission' as AgentExecutionStatus })
      );
      await agentExecutionRepository.updatePermissionState(execution.id, { pendingPermission: pause() });

      expect(
        await agentExecutionRepository.denyPendingPermission(execution.id, {
          toolCallId: 'toolu_1',
          errorMessage: 'Execution stopped: you denied "image_generation".',
        })
      ).toBe(true);

      // A same-pause approval racing in after denial already won must not resurrect it.
      expect(await agentExecutionRepository.approvePendingPermission(execution.id, { toolCallId: 'toolu_1' })).toBe(
        false
      );

      const reloaded = await agentExecutionRepository.findById(execution.id);
      expect(reloaded?.status).toBe('failed');
      expect(reloaded?.pendingPermission).toBeUndefined();
    });
  });

  describe('desktop runner runs', () => {
    const NOW = new Date('2026-11-04T12:00:00Z');
    const LATER = new Date(NOW.getTime() + 120_000);

    const createRun = async (overrides: Record<string, unknown> = {}) => {
      const id = new mongoose.Types.ObjectId().toString();
      const base = makeBaseExecution({ status: 'running' });
      await agentExecutionRepository.createRunnerRun(id, {
        ...base,
        checkpoint: { steps: [], iteration: 0, seq: 0 },
        runnerLeaseUntil: LATER,
        ...overrides,
      });
      return { id, userId: (overrides.userId as string | undefined) ?? base.userId };
    };

    it('leaves desktop runs out of the interactive slot count and counts them on their own', async () => {
      const { userId } = await createRun();
      await agentExecutionRepository.create(makeBaseExecution({ userId, status: 'running' }));

      expect(await agentExecutionRepository.countActiveByUserId(userId)).toBe(1);
      expect(await agentExecutionRepository.countActiveDesktopByUserId(userId)).toBe(1);
    });

    it("renews a live lease, but not a lapsed one, a finished run, or another user's", async () => {
      const { id, userId } = await createRun();
      const until = new Date(LATER.getTime() + 60_000);

      expect((await agentExecutionRepository.renewRunnerLease(id, userId, NOW, until))?.runnerLeaseUntil).toEqual(
        until
      );
      expect(await agentExecutionRepository.renewRunnerLease(id, 'someone-else', NOW, until)).toBeNull();
      expect(
        await agentExecutionRepository.renewRunnerLease(id, userId, new Date(until.getTime() + 1), until)
      ).toBeNull();

      expect(await agentExecutionRepository.finishRunnerRun(id, userId, { status: 'completed' })).toBe(true);
      expect(await agentExecutionRepository.renewRunnerLease(id, userId, NOW, until)).toBeNull();
      expect(await agentExecutionRepository.finishRunnerRun(id, userId, { status: 'completed' })).toBe(false);
    });

    it('appends steps under a compare-and-set on the append sequence, keeping the last 500', async () => {
      const { id, userId } = await createRun();
      const steps = Array.from({ length: 501 }, (_, i) => ({ type: 'thought', content: `s${i}` }));
      const next = { steps, iteration: 1, pendingText: 'tail', leaseUntil: LATER };
      // A text-only batch leaves the iteration where it was; the sequence still serializes it.
      const textOnly = { steps: [], iteration: 0, pendingText: 'x', leaseUntil: LATER };

      expect(await agentExecutionRepository.appendRunnerSteps(id, userId, NOW, { seq: 0 }, textOnly)).toBe(true);
      expect(await agentExecutionRepository.appendRunnerSteps(id, userId, NOW, { seq: 0 }, textOnly)).toBe(false);
      expect(await agentExecutionRepository.appendRunnerSteps(id, userId, NOW, { seq: 1 }, next)).toBe(true);

      const checkpoint = (await agentExecutionRepository.findRunnerRun(id, userId))?.checkpoint as {
        steps: Array<{ content: string }>;
        iteration: number;
        pendingText: string;
      };
      expect(checkpoint.steps).toHaveLength(500);
      expect(checkpoint.steps[0].content).toBe('s1');
      expect(checkpoint).toMatchObject({ iteration: 1, pendingText: 'tail' });
    });

    it('tallies credits on a run that already ended', async () => {
      const { id, userId } = await createRun();
      await agentExecutionRepository.finishRunnerRun(id, userId, { status: 'completed' });

      expect((await agentExecutionRepository.addRunnerCredits(id, userId, 2))?.totalCreditsUsed).toBe(2);
      expect(await agentExecutionRepository.addRunnerCredits(id, 'someone-else', 2)).toBeNull();
    });

    it("reserves an in-flight run's cap in a loop's daily sum only when asked", async () => {
      const loopId = new mongoose.Types.ObjectId().toString();
      const { userId } = await createRun({ loopId, sessionId: 'loop-notebook', creditCap: 10, totalCreditsUsed: 1 });
      await createRun({ userId, loopId, sessionId: 'loop-notebook', status: 'completed', totalCreditsUsed: 3 });

      expect(await agentExecutionRepository.sumCreditsByLoop([loopId], ['loop-notebook'])).toEqual({ [loopId]: 4 });
      expect(await agentExecutionRepository.sumCreditsByLoop([loopId], ['loop-notebook'], undefined, true)).toEqual({
        [loopId]: 13,
      });
    });

    it('is never swept by the stale-execution sweeps (its lease ends it)', async () => {
      const { id, userId } = await createRun();
      await (agentExecutionRepository as unknown as { model: mongoose.Model<unknown> }).model.updateOne(
        { _id: id },
        { $set: { updatedAt: new Date(Date.now() - 24 * 3600_000) } },
        { timestamps: false }
      );

      expect(await agentExecutionRepository.cleanupStaleActive(userId, 60_000)).toEqual([]);
      expect(await agentExecutionRepository.findStaleActiveIds({ olderThan: new Date() })).not.toContain(id);
    });

    it('lists active runs whose lease lapsed', async () => {
      const lapsed = await createRun({ runnerLeaseUntil: new Date(NOW.getTime() - 1) });
      await createRun();

      expect((await agentExecutionRepository.listExpiredRunnerRuns(NOW, 10)).map(run => run.id)).toEqual([lapsed.id]);
    });
  });
});
