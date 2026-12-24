import { describe, it, expect, vi } from 'vitest';
import mongoose from 'mongoose';
import type { IDataLakeResearchRun, LegacyResearchRunLevers } from '@bike4mind/common';
import { emptyResearchRunTotals, RESEARCH_RUN_STALE_AFTER_MS } from '@bike4mind/common';
import { DataLakeResearchRunModel, dataLakeResearchRunRepository as repo } from './DataLakeResearchRunModel';
import { setupMongoTest } from '../../__test__/utils';

const LAKE = 'lake-1';

const levers = (overrides: Partial<LegacyResearchRunLevers> = {}): LegacyResearchRunLevers => ({
  source: 'search',
  feedUrl: null,
  query: 'coastal erosion',
  maxResults: 10,
  maxProposals: 5,
  trustedDomains: [],
  reviewDomains: [],
  unlistedSources: 'review',
  allowedDomains: [],
  blockedDomains: [],
  minRelevance: 0.6,
  costCeilingMicroUsd: 50_000,
  proposedTags: [],
  itemRules: [],
  ...overrides,
});

type CreateInput = Omit<IDataLakeResearchRun, 'status' | 'spentMicroUsd' | 'totals'>;

const input = (overrides: Partial<CreateInput> = {}): CreateInput => ({
  dataLakeId: LAKE,
  configId: 'config-1',
  levers: levers(),
  trigger: 'on_demand',
  startedByUserId: 'user-1',
  startedAt: null,
  completedAt: null,
  ...overrides,
});

/** Advance the wall clock past `createdAt`'s millisecond resolution. */
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

/**
 * Age a run row by `ms`. Straight through the native driver on purpose: Mongoose ignores
 * `timestamps: false` on an update, so a model-level write would leave `createdAt` where it was.
 */
const backdate = async (id: string, ms: number) => {
  const past = new Date(Date.now() - ms);
  await mongoose
    .model('DataLakeResearchRun')
    .collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { createdAt: past, startedAt: past } });
};

describe('DataLakeResearchRunRepository', () => {
  setupMongoTest();

  it('creates a run queued, unstarted and unspent, whatever a caller hoped for', async () => {
    const created = await repo.createRun(input());

    expect(created).toMatchObject({ status: 'queued', spentMicroUsd: 0, startedAt: null, completedAt: null });
    expect(created.totals).toMatchObject(emptyResearchRunTotals());
    expect(created.stopReason).toBeNull();
  });

  it('snapshots the levers it was started with', async () => {
    const created = await repo.createRun(input({ levers: levers({ recencyDays: 30, model: 'gpt-4.1-mini' }) }));

    const reread = await repo.findByIdInLake(created.id, LAKE);

    expect(reread?.levers).toMatchObject({ query: 'coastal erosion', recencyDays: 30, model: 'gpt-4.1-mini' });
  });

  it('snapshots item rules and defaults the rule totals to zero', async () => {
    const itemRules = [{ condition: 'About sports', action: 'review' as const }];
    const created = await repo.createRun(input({ levers: levers({ itemRules }) }));
    const reread = await repo.findByIdInLake(created.id, LAKE);
    expect(reread?.levers.itemRules).toEqual(itemRules);
    expect(reread?.totals).toMatchObject({ blockedByRule: 0, reviewedByRule: 0 });
  });

  it('persists the rule totals a run settles with', async () => {
    const created = await repo.createRun(input());
    await repo.settleRun(created.id, {
      status: 'completed',
      completedAt: new Date(),
      spentMicroUsd: 1,
      totals: { ...emptyResearchRunTotals(), blockedByRule: 2, reviewedByRule: 1 },
    });
    expect((await repo.findByIdInLake(created.id, LAKE))?.totals).toMatchObject({
      blockedByRule: 2,
      reviewedByRule: 1,
    });
  });

  it('round-trips the drop buckets, and reads unlistedDropped as undefined when it was never saved', async () => {
    const created = await repo.createRun(input());
    await repo.settleRun(created.id, {
      status: 'completed',
      completedAt: new Date(),
      spentMicroUsd: 1,
      totals: { ...emptyResearchRunTotals(), filteredBySource: 3, unresolvedRedirect: 2, unlistedDropped: 4 },
    });
    expect((await repo.findByIdInLake(created.id, LAKE))?.totals).toMatchObject({
      filteredBySource: 3,
      unresolvedRedirect: 2,
      unlistedDropped: 4,
    });

    const legacy = await repo.createRun(input());
    const { unlistedDropped: _omitted, ...legacyTotals } = emptyResearchRunTotals();
    await mongoose
      .model('DataLakeResearchRun')
      .collection.updateOne(
        { _id: new mongoose.Types.ObjectId(legacy.id) },
        { $set: { totals: { ...legacyTotals, filteredBySource: 5 } } }
      );
    const reread = await repo.findByIdInLake(legacy.id, LAKE);
    expect(reread?.totals.filteredBySource).toBe(5);
    expect(reread?.totals.unlistedDropped).toBeUndefined();
  });

  it('lists one lake newest first, honoring a limit, and never another lake', async () => {
    // Spaced out: `createdAt` has millisecond resolution, and three inserts inside one millisecond
    // would make the sort this test is about unordered.
    await repo.createRun(input({ configId: 'oldest' }));
    await tick();
    await repo.createRun(input({ configId: 'middle' }));
    await tick();
    await repo.createRun(input({ configId: 'newest' }));
    await repo.createRun(input({ dataLakeId: 'lake-2', configId: 'other' }));

    expect((await repo.listByLake(LAKE)).map(r => r.configId)).toEqual(['newest', 'middle', 'oldest']);
    expect((await repo.listByLake(LAKE, { limit: 2 })).map(r => r.configId)).toEqual(['newest', 'middle']);
  });

  it('pages by keyset without skipping or repeating rows that share a createdAt', async () => {
    const ids: string[] = [];
    for (const configId of ['a', 'b', 'c', 'd', 'e']) ids.push((await repo.createRun(input({ configId }))).id);
    const same = new Date('2026-01-01T00:00:00.000Z');
    await mongoose
      .model('DataLakeResearchRun')
      .collection.updateMany({ dataLakeId: LAKE }, { $set: { createdAt: same } });

    const seen: string[] = [];
    let after: { createdAt: Date; id: string } | undefined;
    for (let page = 0; page < 5; page++) {
      const rows = await repo.listByLake(LAKE, { limit: 2, after });
      seen.push(...rows.map(r => r.id));
      if (rows.length < 2) break;
      after = { createdAt: rows[rows.length - 1].createdAt, id: rows[rows.length - 1].id };
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen).toEqual([...ids].sort().reverse());
  });

  it('will not read a run through another lake id', async () => {
    const created = await repo.createRun(input());
    expect(await repo.findByIdInLake(created.id, 'lake-2')).toBeNull();
  });

  it('answers null on a junk id rather than throwing', async () => {
    expect(await repo.findByIdInLake('not-an-object-id', LAKE)).toBeNull();
    expect(await repo.claimForExecution('not-an-object-id', new Date())).toBeNull();
  });

  // The other half of that: a junk id is an ANSWER (no such row, on every redelivery), a database
  // fault is not. Null on a fault would tell the handler the work was already done, it would return
  // successfully, SQS would delete the message, and the row would sit `queued` forever holding the
  // one-at-a-time guard shut with nothing left to redeliver it.
  it('lets a database fault propagate out of the claim instead of reporting it as "not queued"', async () => {
    const boom = new Error('connection timed out');
    const spy = vi.spyOn(DataLakeResearchRunModel, 'findOneAndUpdate').mockRejectedValueOnce(boom as never);

    await expect(repo.claimForExecution(new mongoose.Types.ObjectId().toString(), new Date())).rejects.toThrow(
      /connection timed out/
    );

    spy.mockRestore();
  });

  // The at-least-once guard. SQS redelivers, and a second pass over the loop would not merely write
  // a duplicate - it would spend a second cost ceiling.
  describe('claimForExecution', () => {
    it('claims a queued run exactly once', async () => {
      const created = await repo.createRun(input());
      const startedAt = new Date('2026-03-01T12:00:00.000Z');

      const first = await repo.claimForExecution(created.id, startedAt);
      const second = await repo.claimForExecution(created.id, new Date());

      expect(first).toMatchObject({ status: 'running', startedAt });
      expect(second).toBeNull();
    });

    it('refuses to re-claim a settled run', async () => {
      const created = await repo.createRun(input());
      await repo.settleRun(created.id, {
        status: 'completed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
      });

      expect(await repo.claimForExecution(created.id, new Date())).toBeNull();
    });
  });

  it('settles a run with its stop reason, spend and totals', async () => {
    const created = await repo.createRun(input());
    const completedAt = new Date('2026-03-01T12:05:00.000Z');

    await repo.settleRun(created.id, {
      status: 'completed',
      completedAt,
      stopReason: 'proposal_limit',
      spentMicroUsd: 1_234,
      totals: { ...emptyResearchRunTotals(), searchHits: 10, proposed: 5 },
    });

    expect(await repo.findByIdInLake(created.id, LAKE)).toMatchObject({
      status: 'completed',
      completedAt,
      stopReason: 'proposal_limit',
      spentMicroUsd: 1_234,
      error: null,
      totals: expect.objectContaining({ searchHits: 10, proposed: 5 }),
    });
  });

  it('settles a judge-unavailable stop with its not-judged count', async () => {
    const created = await repo.createRun(input());

    await repo.settleRun(created.id, {
      status: 'failed',
      completedAt: new Date(),
      stopReason: 'judge_unavailable',
      spentMicroUsd: 0,
      totals: { ...emptyResearchRunTotals(), searchHits: 10, judgeFailed: 3, notJudged: 7 },
      error: 'The relevance judge failed',
    });

    expect(await repo.findByIdInLake(created.id, LAKE)).toMatchObject({
      status: 'failed',
      stopReason: 'judge_unavailable',
      totals: expect.objectContaining({ judgeFailed: 3, notJudged: 7 }),
    });
  });

  it('reads a run stored before the not-judged count existed as zero', async () => {
    const created = await repo.createRun(input());
    await mongoose
      .model('DataLakeResearchRun')
      .collection.updateOne({ _id: new mongoose.Types.ObjectId(created.id) }, { $unset: { 'totals.notJudged': '' } });

    expect((await repo.findByIdInLake(created.id, LAKE))?.totals.notJudged).toBe(0);
  });

  // The guard against a stale double-settle of the SAME caller (the executor) racing itself - e.g.
  // an SQS redelivery reaching the terminal settle a second time: a second settle is a no-op, not
  // an overwrite of the real outcome, and the caller can tell from the return value.
  it('reports true when it actually settles the row, false when the row was already terminal', async () => {
    const created = await repo.createRun(input());

    const first = await repo.settleRun(created.id, {
      status: 'completed',
      completedAt: new Date(),
      spentMicroUsd: 100,
      totals: emptyResearchRunTotals(),
    });
    const second = await repo.settleRun(created.id, {
      status: 'failed',
      completedAt: new Date(),
      spentMicroUsd: 0,
      totals: emptyResearchRunTotals(),
      error: 'a stale, racing settle',
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    // The real outcome survives untouched - the racing settle never landed.
    expect(await repo.findByIdInLake(created.id, LAKE)).toMatchObject({ status: 'completed', spentMicroUsd: 100 });
  });

  describe('settleQueuedRun (a caller with no execution claim, e.g. an enqueue-failure route)', () => {
    // The round-2 regression: `settleRun`'s queued-OR-running guard let a caller that never
    // claimed the run settle it out from under the executor the moment the executor set it
    // `running`. Against a REAL `running` row (claimed via `claimForExecution`, not a mock),
    // `settleQueuedRun` must be a no-op - it only ever owns a row nobody has picked up yet.
    it('is a no-op against a row the executor has already claimed', async () => {
      const created = await repo.createRun(input());
      const startedAt = new Date('2026-03-01T12:00:00.000Z');
      await repo.claimForExecution(created.id, startedAt);

      const settled = await repo.settleQueuedRun(created.id, {
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
        error: 'the enqueue could not be confirmed',
      });

      expect(settled).toBe(false);
      // The claimed run is untouched - still running, not overwritten to failed.
      expect(await repo.findByIdInLake(created.id, LAKE)).toMatchObject({ status: 'running', startedAt });
    });

    it('settles a row nobody has claimed yet', async () => {
      const created = await repo.createRun(input());

      const settled = await repo.settleQueuedRun(created.id, {
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
        error: 'the enqueue could not be confirmed',
      });

      expect(settled).toBe(true);
      expect(await repo.findByIdInLake(created.id, LAKE)).toMatchObject({ status: 'failed' });
    });

    it.each(['completed', 'failed'] as const)('is a no-op against a row already %s', async terminal => {
      const created = await repo.createRun(input());
      await repo.settleRun(created.id, {
        status: terminal,
        completedAt: new Date(),
        spentMicroUsd: 100,
        totals: emptyResearchRunTotals(),
      });

      const settled = await repo.settleQueuedRun(created.id, {
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
        error: 'a late enqueue-failure settle',
      });

      expect(settled).toBe(false);
      expect(await repo.findByIdInLake(created.id, LAKE)).toMatchObject({ status: terminal, spentMicroUsd: 100 });
    });

    // Seeded straight through the driver: createRun always writes the schema default (null), so only
    // a pre-populated row can show the settle actually nulls an omitted stopReason and judgeModel.
    it('nulls a pre-populated stopReason and judgeModel when the settle omits them', async () => {
      const created = await repo.createRun(input());
      await mongoose
        .model('DataLakeResearchRun')
        .collection.updateOne(
          { _id: new mongoose.Types.ObjectId(created.id) },
          { $set: { stopReason: 'proposal_limit', judgeModel: 'gpt-4.1-mini' } }
        );

      await repo.settleQueuedRun(created.id, {
        status: 'failed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
        error: 'the enqueue could not be confirmed',
      });

      const reread = await repo.findByIdInLake(created.id, LAKE);
      expect(reread?.stopReason).toBeNull();
      expect(reread?.judgeModel).toBeNull();
    });
  });

  it('settles a failure with its message and no stop reason', async () => {
    const created = await repo.createRun(input());

    await repo.settleRun(created.id, {
      status: 'failed',
      completedAt: new Date(),
      spentMicroUsd: 42,
      totals: emptyResearchRunTotals(),
      error: 'No web search provider is configured',
    });

    const settled = await repo.findByIdInLake(created.id, LAKE);
    expect(settled).toMatchObject({ status: 'failed', error: 'No web search provider is configured' });
    // The spend is kept: a failed run that already paid for judgments still paid for them.
    expect(settled?.spentMicroUsd).toBe(42);
    expect(settled?.stopReason).toBeNull();
  });

  it('records mid-run progress without settling the run', async () => {
    const created = await repo.createRun(input());
    await repo.claimForExecution(created.id, new Date());

    await repo.recordProgress(created.id, 500, { ...emptyResearchRunTotals(), proposed: 1 }, 'gpt-4.1-mini');

    const mid = await repo.findByIdInLake(created.id, LAKE);
    // judgeModel read back from the row: the in-flight card names its judge from this write.
    expect(mid).toMatchObject({ status: 'running', spentMicroUsd: 500, judgeModel: 'gpt-4.1-mini' });
    expect(mid?.totals.proposed).toBe(1);
  });

  it('leaves the judge model alone when a progress write omits it', async () => {
    const created = await repo.createRun(input());
    await repo.claimForExecution(created.id, new Date());
    await repo.recordProgress(created.id, 100, emptyResearchRunTotals(), 'gpt-4.1-mini');

    await repo.recordProgress(created.id, 200, emptyResearchRunTotals());

    const mid = await repo.findByIdInLake(created.id, LAKE);
    expect(mid).toMatchObject({ spentMicroUsd: 200, judgeModel: 'gpt-4.1-mini' });
  });

  describe('the guards a start checks', () => {
    it('counts queued and running as active, and nothing else', async () => {
      const queued = await repo.createRun(input());
      expect(await repo.countActiveByLake(LAKE)).toBe(1);

      await repo.claimForExecution(queued.id, new Date());
      expect(await repo.countActiveByLake(LAKE)).toBe(1);

      await repo.settleRun(queued.id, {
        status: 'completed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
      });
      expect(await repo.countActiveByLake(LAKE)).toBe(0);
    });

    // The lockout this bound exists to prevent: a hard Lambda timeout, an OOM or a replaced
    // container leaves `running` behind with no catch ever executing, and nothing reaps it. Without
    // an age bound that lake could never start another run - no cancel endpoint, no reaper, no
    // admin path back.
    it('stops counting a run that has been abandoned past the stale window', async () => {
      const created = await repo.createRun(input());
      await repo.claimForExecution(created.id, new Date());
      expect(await repo.countActiveByLake(LAKE)).toBe(1);

      // Backdated through the native driver: Mongoose ignores `timestamps: false` on updateOne, so
      // going through the model would refuse to move `createdAt`.
      await backdate(created.id, RESEARCH_RUN_STALE_AFTER_MS + 60_000);

      expect(await repo.countActiveByLake(LAKE)).toBe(0);
    });

    it('stops counting a queued run whose message never arrived', async () => {
      const created = await repo.createRun(input());
      await backdate(created.id, RESEARCH_RUN_STALE_AFTER_MS + 60_000);

      expect(await repo.countActiveByLake(LAKE)).toBe(0);
    });

    it('scopes the active count to one lake', async () => {
      await repo.createRun(input({ dataLakeId: 'lake-2' }));
      expect(await repo.countActiveByLake(LAKE)).toBe(0);
    });

    it('counts only runs started inside the window', async () => {
      await repo.createRun(input());

      expect(await repo.countStartedSince(LAKE, new Date(Date.now() - 60_000))).toBe(1);
      expect(await repo.countStartedSince(LAKE, new Date(Date.now() + 60_000))).toBe(0);
      expect(await repo.countStartedSince('lake-2', new Date(Date.now() - 60_000))).toBe(0);
    });

    it('counts started runs per trigger group', async () => {
      const since = new Date(Date.now() - 60_000);
      await repo.createRun(input({ trigger: 'on_demand' }));
      await repo.createRun(input({ trigger: 'periodic' }));
      await repo.createRun(input({ trigger: 'periodic' }));

      expect(await repo.countStartedSince(LAKE, since)).toBe(3);
      expect(await repo.countStartedSince(LAKE, since, ['on_demand'])).toBe(1);
      expect(await repo.countStartedSince(LAKE, since, ['periodic', 'scheduled'])).toBe(2);
    });

    it('returns the trigger of the active run, bounded by age like the active count', async () => {
      expect(await repo.findActiveRunTrigger(LAKE)).toBeNull();
      const created = await repo.createRun(input({ trigger: 'periodic' }));
      expect(await repo.findActiveRunTrigger(LAKE)).toBe('periodic');
      expect(await repo.findActiveRunTrigger('lake-2')).toBeNull();

      await backdate(created.id, RESEARCH_RUN_STALE_AFTER_MS + 60_000);
      expect(await repo.findActiveRunTrigger(LAKE)).toBeNull();
    });
  });

  it('sweeps only the named lake on delete', async () => {
    await repo.createRun(input());
    await repo.createRun(input());
    await repo.createRun(input({ dataLakeId: 'lake-2' }));

    expect(await repo.deleteForLake(LAKE)).toBe(2);
    expect(await repo.listByLake(LAKE)).toHaveLength(0);
    expect(await repo.listByLake('lake-2')).toHaveLength(1);
  });
  describe('feed runs', () => {
    it('snapshots source and feedUrl on the levers', async () => {
      const created = await repo.createRun(
        input({ levers: levers({ source: 'feed', feedUrl: 'https://example.com/feed.xml' }) })
      );

      expect((await repo.findByIdInLake(created.id, LAKE))?.levers).toMatchObject({
        source: 'feed',
        feedUrl: 'https://example.com/feed.xml',
      });
    });

    it('stores the backlog beside the totals at settle, and leaves it null for a search run', async () => {
      const feedRun = await repo.createRun(input());
      const searchRun = await repo.createRun(input());
      const base = {
        status: 'completed' as const,
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
      };

      await repo.settleRun(feedRun.id, { ...base, feedBacklog: 7 });
      await repo.settleRun(searchRun.id, base);

      expect((await repo.findByIdInLake(feedRun.id, LAKE))?.feedBacklog).toBe(7);
      expect((await repo.findByIdInLake(searchRun.id, LAKE))?.feedBacklog).toBeNull();
    });

    it('stores a zero backlog as zero, not null', async () => {
      const run = await repo.createRun(input());

      await repo.settleRun(run.id, {
        status: 'completed',
        completedAt: new Date(),
        spentMicroUsd: 0,
        totals: emptyResearchRunTotals(),
        feedBacklog: 0,
      });

      expect((await repo.findByIdInLake(run.id, LAKE))?.feedBacklog).toBe(0);
    });
  });

  describe('listFinishedBefore', () => {
    const settle = (id: string, status: 'completed' | 'failed') =>
      repo.settleRun(id, { status, completedAt: new Date(), spentMicroUsd: 0, totals: emptyResearchRunTotals() });

    const settleAt = (id: string, status: 'completed' | 'failed', completedAt: Date) =>
      repo.settleRun(id, { status, completedAt, spentMicroUsd: 0, totals: emptyResearchRunTotals() });

    it('returns only finished runs of this lake, newest first by completedAt, paged on completedAt', async () => {
      // The run that started first finishes last, so createdAt order and completedAt order differ.
      const startedFirst = await repo.createRun(input());
      await tick();
      const startedSecond = await repo.createRun(input());
      await tick();
      const startedThird = await repo.createRun(input());
      await settleAt(startedSecond.id, 'failed', new Date('2026-01-01T00:00:10Z'));
      await settleAt(startedThird.id, 'completed', new Date('2026-01-01T00:00:20Z'));
      await settleAt(startedFirst.id, 'completed', new Date('2026-01-01T00:00:30Z'));
      const other = await repo.createRun(input({ dataLakeId: 'lake-2' }));
      await settle(other.id, 'completed');

      const all = await repo.listFinishedBefore(LAKE, { limit: 10 });
      expect(all.map(r => r.id)).toEqual([startedFirst.id, startedThird.id, startedSecond.id]);

      const rest = await repo.listFinishedBefore(LAKE, {
        limit: 10,
        before: { createdAt: all[0].completedAt as Date, id: all[0].id },
      });
      expect(rest.map(r => r.id)).toEqual([startedThird.id, startedSecond.id]);
    });

    it('excludes a running run even when it carries a completedAt, and finished rows without one', async () => {
      const running = await repo.createRun(input());
      await DataLakeResearchRunModel.updateOne(
        { _id: running.id },
        { $set: { status: 'running', completedAt: new Date() } }
      );
      const finished = await repo.createRun(input());
      await settle(finished.id, 'completed');
      const noStamp = await repo.createRun(input());
      await settle(noStamp.id, 'completed');
      await DataLakeResearchRunModel.updateOne({ _id: noStamp.id }, { $set: { completedAt: null } });

      const rows = await repo.listFinishedBefore(LAKE, { limit: 10 });
      expect(rows.map(r => r.id)).toEqual([finished.id]);
      expect(rows.map(r => r.id)).not.toContain(running.id);
    });
  });
});

describe('listBudgetLedgerRows', () => {
  setupMongoTest();

  it('returns this lake runs created since the cutoff, minus the excluded run', async () => {
    const since = new Date('2026-03-01T00:00:00.000Z');
    const keep = await DataLakeResearchRunModel.create({
      ...input({ levers: levers({ costCeilingMicroUsd: 7_000 }) }),
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
    });
    await DataLakeResearchRunModel.create({ ...input(), createdAt: new Date('2026-02-28T23:59:59.999Z') });
    await DataLakeResearchRunModel.create({ ...input({ dataLakeId: 'other' }), createdAt: since });
    const excluded = await DataLakeResearchRunModel.create({ ...input(), createdAt: new Date('2026-03-05T00:00:00Z') });

    const rows = await repo.listBudgetLedgerRows(LAKE, since, String(excluded._id));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ costCeilingMicroUsd: 7_000, spentMicroUsd: 0 });
    expect(String(keep._id)).toBeTruthy();
    expect(await repo.listBudgetLedgerRows(LAKE, since)).toHaveLength(2);
  });
});
