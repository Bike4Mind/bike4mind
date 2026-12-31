import mongoose from 'mongoose';
import { beforeEach, describe, expect, it } from 'vitest';
import { CreditHolderType, type IGenerationJob } from '@bike4mind/common';
import { setupMongoTest } from '../../__test__/utils';
import { GenerationJobModel, generationJobRepository } from './GenerationJobModel';

const t0 = new Date('2026-10-06T00:00:00Z');
const plus = (ms: number) => new Date(t0.getTime() + ms);
const lease = (leaseToken: Date) => ({ kind: 'lease' as const, leaseToken });

const newJob = (overrides: Partial<IGenerationJob> = {}): Omit<IGenerationJob, 'createdAt' | 'updatedAt'> => ({
  kind: 'video',
  ownerType: CreditHolderType.User,
  ownerId: 'u1',
  requestedBy: 'u1',
  source: 'studio',
  state: 'pending',
  payload: {
    request: {
      model: 'test-video',
      mode: 'text_to_video',
      prompt: 'p',
      durationSeconds: 4,
      aspectRatio: '16:9',
      resolution: '720p',
    },
    providerId: 'test',
  },
  pollCount: 0,
  attempts: 0,
  cancelRequested: false,
  deadlineAt: plus(20 * 60_000),
  creditHold: null,
  ...overrides,
});

describe('GenerationJobRepository', () => {
  setupMongoTest();
  // setupMongoTest drops the database between tests, indexes included.
  beforeEach(async () => {
    await GenerationJobModel.ensureIndexes();
  });

  it('persists a job under a caller-supplied id', async () => {
    const id = new mongoose.Types.ObjectId().toHexString();
    const job = await generationJobRepository.createJob({ ...newJob(), id });
    expect(job.id).toBe(id);
    expect((await generationJobRepository.findById(id))?.ownerId).toBe('u1');
  });

  it('round-trips the run attribution and its budget claim, and leaves both absent without a run', async () => {
    const run = { runId: 'run-1', role: 'root' as const, purpose: 'tool' as const, taskId: 't1' };
    const claimed = await generationJobRepository.createJob({
      ...newJob(),
      run,
      runClaim: { runId: 'run-1', credits: 120 },
    });
    expect(await generationJobRepository.findById(claimed.id)).toMatchObject({
      run,
      runClaim: { runId: 'run-1', credits: 120 },
    });
    const plain = await generationJobRepository.findById((await generationJobRepository.createJob(newJob())).id);
    expect(plain).not.toHaveProperty('run');
    expect(plain).not.toHaveProperty('runClaim');
  });

  it('round-trips the creating client and usage marks, and leaves them absent when not given', async () => {
    const job = await generationJobRepository.createJob(newJob({ client: 'desktop', impersonated: true }));
    expect(await generationJobRepository.findById(job.id)).toMatchObject({ client: 'desktop', impersonated: true });
    const plain = await generationJobRepository.findById((await generationJobRepository.createJob(newJob())).id);
    expect(plain).not.toHaveProperty('client');
    expect(plain).not.toHaveProperty('impersonated');
    expect(plain).not.toHaveProperty('notCounted');
    const uncounted = await generationJobRepository.createJob(newJob({ notCounted: true }));
    expect(await generationJobRepository.findById(uncounted.id)).toMatchObject({ notCounted: true });
  });

  it('rejects a supplied id that is not a lowercase 24-hex ObjectId string', async () => {
    const upper = new mongoose.Types.ObjectId().toHexString().toUpperCase();
    for (const id of ['job1', '', upper]) {
      await expect(generationJobRepository.createJob({ ...newJob(), id })).rejects.toThrow(/24-hex/);
    }
    expect(await GenerationJobModel.countDocuments()).toBe(0);
  });

  it('acquires a lease on a non-terminal job', async () => {
    const job = await generationJobRepository.createJob(newJob());
    const leased = await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    expect(leased?.id).toBe(job.id);
  });

  it('a second acquireLease while leased returns null', async () => {
    const job = await generationJobRepository.createJob(newJob());
    await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    expect(await generationJobRepository.acquireLease(job.id, plus(1_000), plus(331_000))).toBeNull();
  });

  it('re-acquires once the lease has expired', async () => {
    const job = await generationJobRepository.createJob(newJob());
    await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    expect(await generationJobRepository.acquireLease(job.id, plus(331_000), plus(661_000))).not.toBeNull();
  });

  it('commit clears the lease so the next step can run immediately', async () => {
    const job = await generationJobRepository.createJob(newJob());
    await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    await generationJobRepository.commit(job.id, { state: 'running' }, lease(plus(330_000)));
    expect(await generationJobRepository.acquireLease(job.id, plus(1_000), plus(331_000))).not.toBeNull();
  });

  it('rejects the commit of a worker whose expired lease was taken over by a second worker', async () => {
    const job = await generationJobRepository.createJob(newJob());
    const firstToken = plus(330_000);
    await generationJobRepository.acquireLease(job.id, t0, firstToken);
    const secondToken = plus(331_000 + 330_000);
    expect(await generationJobRepository.acquireLease(job.id, plus(331_000), secondToken)).not.toBeNull();

    expect(await generationJobRepository.commit(job.id, { state: 'failed' }, lease(firstToken))).toBeNull();
    const afterStale = await generationJobRepository.findById(job.id);
    expect(afterStale?.state).toBe('pending');
    expect(afterStale?.leaseUntil).toEqual(secondToken);

    expect(await generationJobRepository.commit(job.id, { state: 'running' }, lease(secondToken))).toMatchObject({
      state: 'running',
      leaseUntil: null,
    });
  });

  describe('an unstarted commit', () => {
    const unstarted = { kind: 'unstarted' as const, now: t0 };
    const failed = { state: 'failed' as const, error: { code: 'enqueue_failed' as const, message: 'x' } };

    it('applies to a pending job no worker has touched', async () => {
      const job = await generationJobRepository.createJob(newJob());
      expect(await generationJobRepository.commit(job.id, failed, unstarted)).toMatchObject({ state: 'failed' });
    });

    it('applies once a crashed worker lease has expired without a submit', async () => {
      const job = await generationJobRepository.createJob(newJob({ leaseUntil: plus(-1_000) }));
      expect(await generationJobRepository.commit(job.id, failed, unstarted)).toMatchObject({ state: 'failed' });
    });

    it('is rejected once a worker holds the lease, submitted, or advanced the job', async () => {
      const leased = await generationJobRepository.createJob(newJob());
      await generationJobRepository.acquireLease(leased.id, t0, plus(330_000));
      const submitted = await generationJobRepository.createJob(newJob({ submitAttemptedAt: t0 }));
      const running = await generationJobRepository.createJob(newJob({ state: 'running' }));
      for (const job of [leased, submitted, running]) {
        expect(await generationJobRepository.commit(job.id, failed, unstarted)).toBeNull();
      }
      expect(await GenerationJobModel.countDocuments({ state: 'failed' })).toBe(0);
    });
  });

  it('recordSettlement writes the settled credits whatever the lease state', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'succeeded' }));
    await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    await generationJobRepository.recordSettlement(job.id, 12);
    expect(await generationJobRepository.findById(job.id)).toMatchObject({
      settledCredits: 12,
      leaseUntil: plus(330_000),
    });
  });

  it('rejects a commit once the lease it carried was already released', async () => {
    const job = await generationJobRepository.createJob(newJob());
    await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    await generationJobRepository.commit(job.id, { state: 'running' }, lease(plus(330_000)));
    expect(await generationJobRepository.commit(job.id, { state: 'failed' }, lease(plus(330_000)))).toBeNull();
  });

  it('does not lease a terminal job whose terminal handling is done', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'succeeded', terminalHandledAt: t0 }));
    expect(await generationJobRepository.acquireLease(job.id, t0, plus(330_000))).toBeNull();
  });

  it('leases a terminal job whose terminal handling never completed', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'failed', terminalHandledAt: null }));
    expect(await generationJobRepository.acquireLease(job.id, t0, plus(330_000))).not.toBeNull();
  });

  it('claimTerminalHandling succeeds exactly once', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'succeeded' }));
    expect(await generationJobRepository.claimTerminalHandling(job.id, t0)).toBe(true);
    expect(await generationJobRepository.claimTerminalHandling(job.id, plus(1))).toBe(false);
  });

  it('claimGroupCompletionNotice succeeds exactly once, including on a doc stored before the field existed', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'succeeded' }));
    await GenerationJobModel.updateOne({ _id: job.id }, { $unset: { groupCompletionNotifiedAt: 1 } });
    expect(await generationJobRepository.claimGroupCompletionNotice(job.id, t0)).toBe(true);
    expect(await generationJobRepository.claimGroupCompletionNotice(job.id, plus(1))).toBe(false);
  });

  it("findByGroup returns one requester's image jobs in the group, oldest first", async () => {
    const groupPayload = (groupId: string) => ({ ...newJob().payload, groupId });
    const first = await generationJobRepository.createJob(
      newJob({ kind: 'image', payload: groupPayload('g1') } as Partial<IGenerationJob>)
    );
    const second = await generationJobRepository.createJob(
      newJob({ kind: 'image', payload: groupPayload('g1') } as Partial<IGenerationJob>)
    );
    await generationJobRepository.createJob(
      newJob({ kind: 'image', payload: groupPayload('g2') } as Partial<IGenerationJob>)
    );
    await generationJobRepository.createJob(
      newJob({ kind: 'image', requestedBy: 'u2', payload: groupPayload('g1') } as Partial<IGenerationJob>)
    );
    await generationJobRepository.createJob(
      newJob({ kind: 'video', payload: groupPayload('g1') } as Partial<IGenerationJob>)
    );

    const members = await generationJobRepository.findByGroup('u1', 'g1');
    expect(members.map(member => member.id)).toEqual([first.id, second.id]);
  });

  it('enforces one idempotency key per owner', async () => {
    await generationJobRepository.createJob(newJob({ idempotencyKey: 'k1' }));
    await expect(generationJobRepository.createJob(newJob({ idempotencyKey: 'k1' }))).rejects.toMatchObject({
      code: 11000,
    });
    await expect(
      generationJobRepository.createJob(newJob({ idempotencyKey: 'k1', ownerId: 'u2' }))
    ).resolves.toBeTruthy();
  });

  it('findStalled returns overdue non-terminal jobs and unhandled, unclaimed terminal jobs', async () => {
    const overdue = await generationJobRepository.createJob(newJob({ state: 'running', nextPollAt: t0 }));
    await generationJobRepository.createJob(newJob({ state: 'running', nextPollAt: plus(10 * 60_000) }));
    const unhandled = await generationJobRepository.createJob(newJob({ state: 'succeeded', terminalHandledAt: null }));
    await GenerationJobModel.updateOne({ _id: unhandled.id }, { $set: { updatedAt: t0 } }, { timestamps: false });
    const ids = (await generationJobRepository.findStalled(plus(60_000), { inFlight: 50, terminal: 50 }))
      .map(j => j.id)
      .sort();
    expect(ids).toEqual([overdue.id, unhandled.id].sort());
  });

  it('hides rawProviderError by default', async () => {
    const job = await generationJobRepository.createJob(newJob());
    await generationJobRepository.acquireLease(job.id, t0, plus(330_000));
    await generationJobRepository.commit(
      job.id,
      { rawProviderError: { secret: 'provider payload' } },
      lease(plus(330_000))
    );
    const found = await generationJobRepository.findById(job.id);
    expect((found as Record<string, unknown>).rawProviderError).toBeUndefined();
    const stored = await GenerationJobModel.findById(job.id).select('+rawProviderError');
    expect(stored?.rawProviderError).toEqual({ secret: 'provider payload' });
  });

  describe('findStalled for terminal jobs', () => {
    const cutoff = plus(60_000);
    const terminal = (overrides: Partial<IGenerationJob>) =>
      generationJobRepository.createJob(newJob({ state: 'succeeded', terminalHandledAt: null, ...overrides }));
    const setUpdatedAt = (id: string, updatedAt: Date) =>
      GenerationJobModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { updatedAt } });

    it('returns a job claimed before the cutoff and never handled', async () => {
      const stuck = await terminal({ terminalHandlingClaimedAt: t0 });
      expect(
        (await generationJobRepository.findStalled(cutoff, { inFlight: 50, terminal: 50 })).map(j => j.id)
      ).toEqual([stuck.id]);
    });

    it('skips claimed-after-cutoff, handled and recently updated unclaimed terminal jobs', async () => {
      await terminal({ terminalHandlingClaimedAt: plus(120_000) });
      await terminal({ terminalHandlingClaimedAt: t0, terminalHandledAt: t0 });
      const fresh = await terminal({});
      await setUpdatedAt(fresh.id, plus(120_000));
      expect(await generationJobRepository.findStalled(cutoff, { inFlight: 50, terminal: 50 })).toEqual([]);
    });

    it('returns an unclaimed terminal job once it is older than the cutoff', async () => {
      const old = await terminal({});
      await setUpdatedAt(old.id, t0);
      expect(
        (await generationJobRepository.findStalled(cutoff, { inFlight: 50, terminal: 50 })).map(j => j.id)
      ).toEqual([old.id]);
    });
  });

  const anyStage = { beforeSubmitOnly: false };

  it('requestCancel flags only pending and running jobs', async () => {
    for (const state of ['pending', 'running'] as const) {
      const job = await generationJobRepository.createJob(newJob({ state }));
      expect(await generationJobRepository.requestCancel(job.id, anyStage)).toMatchObject({ cancelRequested: true });
    }
    for (const state of ['storing', 'succeeded', 'cancelled'] as const) {
      const job = await generationJobRepository.createJob(newJob({ state }));
      expect(await generationJobRepository.requestCancel(job.id, anyStage)).toBeNull();
      expect((await generationJobRepository.findById(job.id))?.cancelRequested).toBe(false);
    }
  });

  it('requestCancel with beforeSubmitOnly flags only a pending job not yet submitted', async () => {
    const beforeSubmitOnly = { beforeSubmitOnly: true };
    const unsubmitted = await generationJobRepository.createJob(newJob({ state: 'pending' }));
    expect(await generationJobRepository.requestCancel(unsubmitted.id, beforeSubmitOnly)).toMatchObject({
      cancelRequested: true,
    });
    const submitted = await generationJobRepository.createJob(newJob({ state: 'pending', submitAttemptedAt: t0 }));
    const running = await generationJobRepository.createJob(newJob({ state: 'running', submitAttemptedAt: t0 }));
    for (const job of [submitted, running]) {
      expect(await generationJobRepository.requestCancel(job.id, beforeSubmitOnly)).toBeNull();
      expect((await generationJobRepository.findById(job.id))?.cancelRequested).toBe(false);
    }
  });

  it('markSubmitAttempted records the attempt, and with markRunning moves the job to running', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'pending' }));
    expect(await generationJobRepository.markSubmitAttempted(job.id, t0, { markRunning: true })).toMatchObject({
      state: 'running',
      submitAttemptedAt: t0,
    });
    const asyncJob = await generationJobRepository.createJob(newJob({ state: 'pending' }));
    expect(await generationJobRepository.markSubmitAttempted(asyncJob.id, t0, { markRunning: false })).toMatchObject({
      state: 'pending',
      submitAttemptedAt: t0,
    });
  });

  it('markSubmitAttempted refuses a job whose cancel landed first, leaving it unsubmitted', async () => {
    const job = await generationJobRepository.createJob(newJob({ state: 'pending' }));
    await generationJobRepository.requestCancel(job.id, { beforeSubmitOnly: true });
    expect(await generationJobRepository.markSubmitAttempted(job.id, t0, { markRunning: true })).toBeNull();
    expect(await generationJobRepository.findById(job.id)).toMatchObject({ state: 'pending', submitAttemptedAt: null });
  });

  const setUpdatedAt = (id: string, updatedAt: Date) =>
    GenerationJobModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { updatedAt } });

  it('findStalled returns in-flight jobs by nextPollAt then terminal jobs by updatedAt, each within its own limit', async () => {
    const stuck: string[] = [];
    for (let i = 0; i < 3; i++) {
      const job = await generationJobRepository.createJob(
        newJob({ state: 'failed', terminalHandledAt: null, terminalHandlingClaimedAt: plus(-120_000) })
      );
      await setUpdatedAt(job.id, plus(-120_000 + i));
      stuck.push(job.id);
    }
    const later = await generationJobRepository.createJob(newJob({ state: 'running', nextPollAt: plus(-10_000) }));
    const earlier = await generationJobRepository.createJob(newJob({ state: 'running', nextPollAt: plus(-20_000) }));
    const unclaimed = await generationJobRepository.createJob(newJob({ state: 'succeeded', terminalHandledAt: null }));
    await setUpdatedAt(unclaimed.id, plus(-600_000));

    expect((await generationJobRepository.findStalled(t0, { inFlight: 2, terminal: 0 })).map(j => j.id)).toEqual([
      earlier.id,
      later.id,
    ]);
    expect((await generationJobRepository.findStalled(t0, { inFlight: 1, terminal: 2 })).map(j => j.id)).toEqual([
      earlier.id,
      unclaimed.id,
      stuck[0],
    ]);
  });

  it('findStalled still returns terminal jobs when the in-flight backlog exceeds its limit', async () => {
    for (let i = 0; i < 3; i++) {
      await generationJobRepository.createJob(newJob({ state: 'running', nextPollAt: plus(-10_000 - i) }));
    }
    const unclaimed = await generationJobRepository.createJob(newJob({ state: 'failed', terminalHandledAt: null }));
    await setUpdatedAt(unclaimed.id, plus(-600_000));

    const stalled = await generationJobRepository.findStalled(t0, { inFlight: 2, terminal: 1 });
    expect(stalled).toHaveLength(3);
    expect(stalled.map(j => j.id)).toContain(unclaimed.id);
  });

  it('concurrent acquireLease calls yield exactly one winner', async () => {
    const job = await generationJobRepository.createJob(newJob());
    const results = await Promise.all([
      generationJobRepository.acquireLease(job.id, t0, plus(330_000)),
      generationJobRepository.acquireLease(job.id, t0, plus(330_000)),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('listByRequester pages newest first and filters by state and source', async () => {
    const ids: string[] = [];
    for (const [state, source] of [
      ['succeeded', 'api'],
      ['failed', 'studio'],
      ['succeeded', 'studio'],
      ['running', 'api'],
    ] as const) {
      ids.push((await generationJobRepository.createJob(newJob({ state, source }))).id);
    }
    await generationJobRepository.createJob(newJob({ requestedBy: 'u2' }));

    const firstPage = await generationJobRepository.listByRequester({ requestedBy: 'u1', kind: 'video', limit: 2 });
    expect(firstPage.map(j => j.id)).toEqual([ids[3], ids[2]]);
    const secondPage = await generationJobRepository.listByRequester({
      requestedBy: 'u1',
      kind: 'video',
      beforeId: ids[2],
      limit: 2,
    });
    expect(secondPage.map(j => j.id)).toEqual([ids[1], ids[0]]);

    const succeeded = await generationJobRepository.listByRequester({
      requestedBy: 'u1',
      kind: 'video',
      state: 'succeeded',
      limit: 10,
    });
    expect(succeeded.map(j => j.id)).toEqual([ids[2], ids[0]]);
    const api = await generationJobRepository.listByRequester({
      requestedBy: 'u1',
      kind: 'video',
      source: 'api',
      limit: 10,
    });
    expect(api.map(j => j.id)).toEqual([ids[3], ids[0]]);
  });

  it('listByRequester never returns another member of the same org', async () => {
    const mine = await generationJobRepository.createJob(
      newJob({ ownerType: CreditHolderType.Organization, ownerId: 'org1', requestedBy: 'u1' })
    );
    await generationJobRepository.createJob(
      newJob({ ownerType: CreditHolderType.Organization, ownerId: 'org1', requestedBy: 'u2' })
    );
    const listed = await generationJobRepository.listByRequester({ requestedBy: 'u1', kind: 'video', limit: 10 });
    expect(listed.map(j => j.id)).toEqual([mine.id]);
  });

  it('declares the requester index', async () => {
    const indexes = await GenerationJobModel.collection.indexes();
    expect(indexes.map(index => index.key)).toContainEqual({ requestedBy: 1, _id: -1 });
  });

  it('findByIdempotencyKey round-trips', async () => {
    const job = await generationJobRepository.createJob(newJob({ idempotencyKey: 'k9' }));
    const found = await generationJobRepository.findByIdempotencyKey(CreditHolderType.User, 'u1', 'k9');
    expect(found?.id).toBe(job.id);
    expect(await generationJobRepository.findByIdempotencyKey(CreditHolderType.User, 'u1', 'nope')).toBeNull();
  });

  describe('findOutstandingHoldsForUser', () => {
    const hold = (reservedCredits: number, ownerType = CreditHolderType.User, ownerId = 'u1') => ({
      ownerId,
      ownerType,
      userId: 'u1',
      organizationId: ownerType === CreditHolderType.Organization ? ownerId : null,
      reservedCredits,
      balanceAfterHold: 1000,
    });
    const backdate = (id: string, createdAt: Date) =>
      GenerationJobModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { createdAt } });

    it("returns the user's own-credit job holds that have neither settled nor been released", async () => {
      const queued = await generationJobRepository.createJob(newJob({ creditHold: hold(40) }));
      await generationJobRepository.createJob(newJob({ state: 'running', creditHold: hold(25) }));
      const since = new Date(Date.now() - 60_000);
      const outstanding = await generationJobRepository.findOutstandingHoldsForUser('u1', since);
      expect(outstanding.map(sample => sample.credits).sort((a, b) => a - b)).toEqual([25, 40]);
      const createdAt = (await generationJobRepository.findById(queued.id))?.createdAt;
      expect(outstanding.find(sample => sample.credits === 40)?.at).toEqual(createdAt);
    });

    it('leaves out a job whose hold was settled to nothing', async () => {
      const job = await generationJobRepository.createJob(newJob({ state: 'failed', creditHold: hold(6) }));
      await generationJobRepository.recordSettlement(job.id, 0);
      const since = new Date(Date.now() - 60_000);
      expect(await generationJobRepository.findOutstandingHoldsForUser('u1', since)).toEqual([]);
    });

    it("leaves out settled, released, unheld, org-billed, older and other users' jobs", async () => {
      const settled = await generationJobRepository.createJob(newJob({ state: 'succeeded', creditHold: hold(1) }));
      await generationJobRepository.recordSettlement(settled.id, 1);
      const released = await generationJobRepository.createJob(newJob({ state: 'failed', creditHold: hold(2) }));
      await generationJobRepository.markTerminalHandled(released.id, new Date());
      await generationJobRepository.createJob(newJob({ creditHold: null }));
      await generationJobRepository.createJob(
        newJob({
          ownerType: CreditHolderType.Organization,
          ownerId: 'org1',
          creditHold: hold(3, CreditHolderType.Organization, 'org1'),
        })
      );
      await generationJobRepository.createJob(
        newJob({ ownerId: 'u2', requestedBy: 'u2', creditHold: hold(4, CreditHolderType.User, 'u2') })
      );
      const old = await generationJobRepository.createJob(newJob({ creditHold: hold(5) }));
      const since = new Date(Date.now() - 60_000);
      await backdate(old.id, new Date(since.getTime() - 60_000));

      expect(await generationJobRepository.findOutstandingHoldsForUser('u1', since)).toEqual([]);
    });

    it("sums one kind's reserved credits until each job settles or ends", async () => {
      const since = new Date(Date.now() - 60_000);
      const sum = () => generationJobRepository.sumUnsettledCreditsForUser('u1', 'video', since);
      expect(await sum()).toBe(0);
      for (const [index, state] of (['pending', 'running', 'storing', 'succeeded'] as const).entries()) {
        await generationJobRepository.createJob(newJob({ kind: 'video', state, creditHold: hold(10 ** index) }));
      }
      expect(await sum()).toBe(1111);

      for (const state of ['failed', 'blocked', 'cancelled'] as const) {
        await generationJobRepository.createJob(newJob({ kind: 'video', state, creditHold: hold(5) }));
      }
      await generationJobRepository.createJob(newJob({ kind: 'music', creditHold: hold(5) }));
      await generationJobRepository.createJob(newJob({ kind: 'video', creditHold: null }));
      await generationJobRepository.createJob(
        newJob({
          kind: 'video',
          ownerType: CreditHolderType.Organization,
          ownerId: 'u1',
          creditHold: hold(5, CreditHolderType.Organization, 'u1'),
        })
      );
      const old = await generationJobRepository.createJob(newJob({ kind: 'video', creditHold: hold(5) }));
      await backdate(old.id, new Date(since.getTime() - 60_000));
      const settled = await generationJobRepository.createJob(
        newJob({ kind: 'video', state: 'succeeded', creditHold: hold(5) })
      );
      await generationJobRepository.recordSettlement(settled.id, 3);
      expect(await sum()).toBe(1111);
    });
  });
});
