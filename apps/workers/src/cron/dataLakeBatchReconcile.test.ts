import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  queueResourceThrows: false,
  findStuck: vi.fn(),
  reconcile: vi.fn(),
  findStuckTaxonomy: vi.fn(),
  reconcileTaxonomy: vi.fn(),
  recordForced: vi.fn(),
  recordGauge: vi.fn(),
  recordRun: vi.fn(),
  recordRescue: vi.fn(),
  enqueueTaxonomyAnalysisIfWanted: vi.fn(),
  getSettingsValue: vi.fn(),
  getSettingsMap: vi.fn(),
  fabFileFind: vi.fn(),
  runRepairSweep: vi.fn(),
  sendToQueue: vi.fn(),
  // Hoisted rather than left inside the observability mock's closure: an SST cron's return value is
  // discarded by EventBridge, so this log line is the only actionable output the rescue sweep's
  // per-file catch produces. Unexposed, deleting that logger.error call is undetectable.
  loggerError: vi.fn(),
  // Spied (not a bare stub) so a test can assert the cron passes BOTH the age cutoff and the
  // stale-claim cutoff: a one-arg call silently turns the stale-claim rescue arm back off. The third
  // parameter is here for the same reason - dropping it silently strands paused files (#2120).
  runSweep: vi.fn(async () => ({ outcome: 'swept' as const, enqueued: 0, failed: 0 })),
  runModerationSweep: vi.fn(async () => ({ rescanned: 0 })),
  buildStrandedFilter: vi.fn((cutoff: Date, _staleClaimBefore?: Date) => ({
    vectorizeEnqueueFailedAt: { $lt: cutoff },
  })),
}));

vi.mock('@bike4mind/database', () => ({
  connectDB: vi.fn().mockResolvedValue(undefined),
  dataLakeBatchRepository: { findStuck: h.findStuck, findStuckTaxonomy: h.findStuckTaxonomy },
  dataLakeRepository: {},
  dataLakeAccessGrantRepository: {},
  fabFileRepository: {},
  // getSettingsValue for this cron's own flags, plus the retention pair the config-audit
  // resolver reads - one declaration serving both consumers (see lakeConfigAuditDb).
  adminSettingsRepository: {
    getSettingsValue: h.getSettingsValue,
    findBySettingNames: vi.fn().mockResolvedValue([]),
    findAll: vi.fn().mockResolvedValue([]),
  },
  // Wired by this cron now that it records the auto-activate it can cause. Stubbed rather than
  // omitted: this mock replaces the whole module, so an unlisted export fails at import time.
  lakeConfigChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  FabFile: { find: h.fabFileFind },
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository,
  };
});
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    DEFAULT_STUCK_BATCH_TIMEOUT_MS: 180 * 60 * 1000,
    reconcileStuckBatches: h.reconcile,
    DEFAULT_STUCK_TAXONOMY_TIMEOUT_MS: 10 * 60 * 1000,
    reconcileStuckTaxonomy: h.reconcileTaxonomy,
  },
}));
vi.mock('@bike4mind/observability', () => {
  const mockLogger: Record<string, unknown> = { info: vi.fn(), warn: vi.fn(), error: h.loggerError, log: vi.fn() };
  mockLogger.withMetadata = vi.fn(() => mockLogger);
  return {
    Logger: vi.fn(function () {
      return mockLogger;
    }),
  };
});
vi.mock('@bike4mind/server-utils/utils/config', () => ({
  Config: { MONGODB_URI: 'mongodb://localhost:27017/%STAGE%', STAGE: 'dev' },
}));
vi.mock('sst', () => ({
  Resource: {
    App: { stage: 'dev' },
    // A getter, so a test can fault the RESOURCE READ itself - the thing that used to be swallowed
    // once per candidate. Defaults to the working url.
    get fabFileChunkQueue() {
      if (h.queueResourceThrows) throw new Error('Resource "fabFileChunkQueue" is not linked');
      return { url: 'http://sqs/fabFileChunkQueue' };
    },
  },
}));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: (...a: unknown[]) => h.sendToQueue(...a) }));
vi.mock('@workers/s3/chunkRescueSweep', () => ({
  runChunkRescueSweep: (...a: unknown[]) => h.runSweep(...(a as [])),
}));
vi.mock('@workers/s3/vectorRepairSweep', () => ({
  runVectorRepairSweep: (...a: unknown[]) => h.runRepairSweep(...(a as [])),
}));
vi.mock('@workers/s3/moderationRescueSweep', () => ({
  runModerationRescueSweep: (...a: unknown[]) => h.runModerationSweep(...(a as [])),
}));
// Only the stranded-vectorize filter is stubbed (so the call args are assertable); the real
// age/stale cutoff constants stay real so these tests pin the actual windows the cron uses.
vi.mock('@workers/s3/chunkScan', async importActual => ({
  ...(await importActual<typeof import('@workers/s3/chunkScan')>()),
  buildStrandedVectorizeScanFilter: (...a: unknown[]) => h.buildStrandedFilter(...(a as [Date, Date])),
}));
vi.mock('@bike4mind/server-utils/utils/cloudwatch', () => ({
  recordReconcilerForcedTerminal: (...a: unknown[]) => h.recordForced(...a),
  recordStuckBatchGauge: (...a: unknown[]) => h.recordGauge(...a),
  recordReconcileRun: (...a: unknown[]) => h.recordRun(...a),
  recordChunkRescueSweep: (...a: unknown[]) => h.recordRescue(...a),
}));
vi.mock('@bike4mind/server-utils/dataLakes/dataLakeBatchProgress', () => ({
  enqueueTaxonomyAnalysisIfWanted: (...a: unknown[]) => h.enqueueTaxonomyAnalysisIfWanted(...a),
}));
// Keep the real getSettingsValue (spread), stub only getSettingsMap - so a test can fault the
// moderation-enabled settings read and prove it degrades (P2) instead of aborting the tick.
vi.mock('@bike4mind/utils', async importActual => ({
  ...(await importActual<typeof import('@bike4mind/utils')>()),
  getSettingsMap: (...a: unknown[]) => h.getSettingsMap(...a),
}));

import { handler } from './dataLakeBatchReconcile';

const TIMEOUT = 180 * 60 * 1000;

describe('dataLakeBatchReconcile cron handler', () => {
  beforeEach(() => {
    h.queueResourceThrows = false;
    vi.clearAllMocks();
    h.recordRun.mockResolvedValue(undefined);
    h.recordForced.mockResolvedValue(undefined);
    h.recordGauge.mockResolvedValue(undefined);
    h.recordRescue.mockResolvedValue(undefined);
    h.findStuckTaxonomy.mockResolvedValue([]);
    h.runRepairSweep.mockResolvedValue(0);
    h.reconcileTaxonomy.mockResolvedValue([]);
    h.enqueueTaxonomyAnalysisIfWanted.mockResolvedValue(undefined);
    // Rescue sweep defaults: auto-chunk off, no candidates, sends succeed. The send stub is reset
    // explicitly because clearAllMocks() clears calls but NOT implementations - without this a test
    // that makes sendToQueue reject leaks that into every test after it in file order.
    h.getSettingsValue.mockResolvedValue(false);
    h.getSettingsMap.mockResolvedValue({});
    h.sendToQueue.mockResolvedValue(undefined);
    // Same reason as sendToQueue above, and the same leak: a test that makes the un-chunked sweep
    // reject otherwise leaves that rejection in place for every test after it in file order, which
    // shows up as a stray 'un-chunked rescue sweep failed' line in an unrelated test's log assertions.
    h.runSweep.mockResolvedValue({ outcome: 'swept', enqueued: 0, failed: 0 });
    h.fabFileFind.mockReturnValue({
      select: () => ({ limit: () => ({ lean: async () => [] }) }),
    });
  });

  it('runs the missing-vector repair pass with the daily cap and reports what it sent', async () => {
    h.findStuck.mockResolvedValue([]);
    h.reconcile.mockResolvedValue([]);
    h.runRepairSweep.mockResolvedValue(4);

    const res = await handler();

    expect(h.runRepairSweep).toHaveBeenCalledWith(expect.objectContaining({ limit: 500 }));
    expect(JSON.parse(res.body).repairedVectorFiles).toBe(4);
  });

  it('scans with a cutoff ~ now-timeout and a bounded limit, reconciles, and heartbeats', async () => {
    h.findStuck.mockResolvedValue([{ id: 'b1', dataLakeId: 'lake1' }]);
    h.reconcile.mockResolvedValue(['b1']);

    const before = Date.now();
    const res = await handler();
    const after = Date.now();

    expect(h.findStuck).toHaveBeenCalledTimes(1);
    const [cutoff, limit] = h.findStuck.mock.calls[0] as [Date, number];
    expect(limit).toBe(500);
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - TIMEOUT - 5000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - TIMEOUT + 5000);

    expect(h.reconcile).toHaveBeenCalledWith(
      [{ id: 'b1', dataLakeId: 'lake1' }],
      TIMEOUT,
      expect.objectContaining({
        // The config-audit repos, named rather than covered by expect.anything(): this sweep forces
        // terminal exactly the batches that never reached finalizeBatchIfComplete, so it is the only
        // path that can activate those lakes. Both keys are optional on the service, so a sweep that
        // stopped spreading lakeConfigAuditDb would record nothing and still pass every other
        // assertion in this file.
        db: expect.objectContaining({
          lakeConfigChangeEvents: expect.objectContaining({ record: expect.any(Function) }),
          adminSettings: expect.objectContaining({ findBySettingNames: expect.any(Function) }),
        }),
        metrics: expect.objectContaining({
          emitForcedTerminal: expect.any(Function),
          emitStuckGauge: expect.any(Function),
        }),
      })
    );
    expect(h.recordRun).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      candidates: 1,
      forced: 1,
      taxonomyCandidates: 0,
      taxonomyForced: 0,
      rescuedChunkFiles: 0,
      rescuedVectorizeFiles: 0,
      rescueFailures: 0,
      rescueOutcome: 'swept',
      rescannedModerationFiles: 0,
      repairedVectorFiles: 0,
    });
  });

  it('heartbeats even when nothing is stuck (zero-work run)', async () => {
    h.findStuck.mockResolvedValue([]);
    h.reconcile.mockResolvedValue([]);
    const res = await handler();
    expect(h.recordRun).toHaveBeenCalledTimes(1);
    expect(JSON.parse(res.body)).toEqual({
      candidates: 0,
      forced: 0,
      taxonomyCandidates: 0,
      taxonomyForced: 0,
      rescuedChunkFiles: 0,
      rescuedVectorizeFiles: 0,
      rescueFailures: 0,
      rescueOutcome: 'swept',
      rescannedModerationFiles: 0,
      repairedVectorFiles: 0,
    });
  });

  it('wires metric hooks that route to the CloudWatch helpers and swallow a rejecting helper', async () => {
    h.findStuck.mockResolvedValue([]);
    h.reconcile.mockResolvedValue([]);
    await handler();

    // The hooks are passed to reconcile but only invoked BY the reconciler, so capture and drive
    // them here to prove they route to the right helper and don't escape on a rejected emit.
    const { metrics } = (h.reconcile.mock.calls[0] as unknown[])[2] as {
      metrics: {
        emitForcedTerminal: (batch: { id: string; dataLakeId: string }) => Promise<void>;
        emitStuckGauge: (n: number) => Promise<void>;
      };
    };
    const forcedBatch = { id: 'b1', dataLakeId: 'lake1', wantsTaxonomy: true };
    await metrics.emitForcedTerminal(forcedBatch);
    await metrics.emitStuckGauge(3);
    expect(h.recordForced).toHaveBeenCalledTimes(1);
    expect(h.recordGauge).toHaveBeenCalledWith(3);
    // Backstops the taxonomy enqueue for a batch that never reached upload-complete.
    expect(h.enqueueTaxonomyAnalysisIfWanted).toHaveBeenCalledWith(forcedBatch, expect.anything());

    h.recordForced.mockRejectedValueOnce(new Error('cloudwatch down'));
    await expect(metrics.emitForcedTerminal({ id: 'b2', dataLakeId: 'lake2' })).resolves.toBeUndefined();
  });

  describe('un-chunked rescue sweep (#1420)', () => {
    // The sweep itself lives in @workers/s3/chunkRescueSweep.ts and is covered there, by the same
    // suite that covers the self-host driver - that shared function is why the two can no longer
    // drift. What is the CRON's own business, and all this block asserts, is that it calls the sweep
    // with the hosted budget, folds both counts into its response, and isolates a failure.
    beforeEach(() => {
      h.findStuck.mockResolvedValue([]);
      h.reconcile.mockResolvedValue([]);
      h.runSweep.mockResolvedValue({ outcome: 'swept', enqueued: 0, failed: 0 });
    });

    it('calls the shared sweep with the hosted per-run budget', async () => {
      // 500/day here vs 50/tick on self-host: the one thing the two drivers differ on, so passing the
      // wrong one (or letting the sweep hardcode it) is the regression worth pinning.
      await handler();

      expect(h.runSweep).toHaveBeenCalledTimes(1);
      expect(h.runSweep.mock.calls[0][0]).toEqual(expect.objectContaining({ limit: 500 }));
    });

    it('folds BOTH counts into the response body', async () => {
      // `failed` is not decoration: a tick where every send failed used to report as an idle install.
      h.runSweep.mockResolvedValue({ enqueued: 2, failed: 3 });

      const body = JSON.parse((await handler()).body);

      expect(body.rescuedChunkFiles).toBe(2);
      expect(body.rescueFailures).toBe(3);
    });

    it('a rescue failure is isolated: the run still heartbeats and reports zero', async () => {
      h.runSweep.mockRejectedValue(new Error('mongo down'));

      const body = JSON.parse((await handler()).body);

      expect(body.rescuedChunkFiles).toBe(0);
      expect(body.rescueFailures).toBe(0);
      expect(h.recordRun).toHaveBeenCalled();
    });

    it('emits the counts as metrics alongside the outcome that explains them', async () => {
      h.runSweep.mockResolvedValue({ outcome: 'swept', enqueued: 2, failed: 3 });

      await handler();

      expect(h.recordRescue).toHaveBeenCalledWith('swept', 2, 3, 'dev');
    });

    it('reports a GATED-OFF sweep as disabled, not as a clean idle run', async () => {
      // The whole point of the outcome field: enableAutoChunk being off, the sweep finding nothing,
      // and the sweep throwing all enqueue zero. Without a discriminator an operator watching the
      // counters cannot tell a switched-off rescue from a healthy one with no backlog.
      h.runSweep.mockResolvedValue({ outcome: 'disabled', enqueued: 0, failed: 0 });

      const body = JSON.parse((await handler()).body);

      expect(h.recordRescue).toHaveBeenCalledWith('disabled', 0, 0, 'dev');
      expect(body.rescueOutcome).toBe('disabled');
    });

    it('reports a THROWN sweep as failed, distinct from both disabled and swept', async () => {
      h.runSweep.mockRejectedValue(new Error('mongo down'));

      const body = JSON.parse((await handler()).body);

      expect(h.recordRescue).toHaveBeenCalledWith('failed', 0, 0, 'dev');
      expect(body.rescueOutcome).toBe('failed');
    });

    it('a swept-but-idle tick still emits, so absence of data means the cron itself stopped', async () => {
      h.runSweep.mockResolvedValue({ outcome: 'swept', enqueued: 0, failed: 0 });

      await handler();

      expect(h.recordRescue).toHaveBeenCalledWith('swept', 0, 0, 'dev');
    });

    it('a rejecting rescue-metric helper never breaks the run', async () => {
      h.recordRescue.mockRejectedValue(new Error('cloudwatch down'));

      const res = await handler();

      expect(res.statusCode).toBe(200);
    });
  });

  describe('stranded-vectorize rescue sweep', () => {
    const findResult = (docs: unknown[]) => ({ select: () => ({ limit: () => ({ lean: async () => docs }) }) });
    const routeFind = (stranded: unknown[]) => h.fabFileFind.mockReturnValue(findResult(stranded));

    beforeEach(() => {
      h.findStuck.mockResolvedValue([]);
      h.reconcile.mockResolvedValue([]);
      routeFind([]);
    });

    it('lets an unlinked queue fail the sweep ONCE rather than per candidate', async () => {
      // The resource read used to sit inside the per-file `try`, so a config fault was caught once per
      // candidate and `sent` stayed 0 - a hard misconfiguration arriving as a run of ordinary-looking
      // send failures. Hoisted above the fan-out, it escapes the sweep instead. MUST STAY IN SYNC with
      // the self-host twin's identical case in chunkRescueSweep.test.ts.
      h.queueResourceThrows = true;
      routeFind([
        { _id: 'ff1', userId: 'u1' },
        { _id: 'ff2', userId: 'u2' },
        { _id: 'ff3', userId: 'u3' },
      ]);

      const res = await handler();

      // ONE aggregate line from the sweep's own `.catch`, not one per candidate. That is the whole
      // point: three identical per-file lines made a config fault look like ordinary send failures.
      expect(h.loggerError).toHaveBeenCalledTimes(1);
      expect(h.loggerError).toHaveBeenCalledWith(expect.stringContaining('stranded-vectorize rescue sweep failed'));
      expect(h.sendToQueue).not.toHaveBeenCalled();
      // The run still heartbeats and reports, so the rest of the cron is unaffected.
      expect(JSON.parse(res.body).rescuedVectorizeFiles).toBe(0);
      expect(h.recordRun).toHaveBeenCalled();
    });

    it('re-enqueues files whose vectorize hand-off was stranded, regardless of auto-chunk', async () => {
      // Those files are already chunked, so the auto-chunk setting has no bearing on finishing
      // the hand-off - and no other sweep can see them (this one selects on the failure stamp).
      routeFind([{ _id: 'ff9', userId: 'u9' }]);

      const res = await handler();

      expect(h.sendToQueue).toHaveBeenCalledWith('http://sqs/fabFileChunkQueue', {
        fabFileId: 'ff9',
        userId: 'u9',
        repair: true,
      });
      expect(JSON.parse(res.body).rescuedVectorizeFiles).toBe(1);

      // Both cutoffs, same as the un-chunked sweep: a one-arg call drops the stale-claim arm, and a
      // file left claimed by a worker killed inside resumeVectorizeEnqueue would have no way back.
      const [cutoff, staleClaimBefore] = h.buildStrandedFilter.mock.calls[0] as [Date, Date];
      expect(cutoff).toBeInstanceOf(Date);
      expect(staleClaimBefore).toBeInstanceOf(Date);
      expect(staleClaimBefore.getTime()).toBeLessThan(cutoff.getTime());
    });

    it('a failed send costs only itself: the candidates behind it still go out', async () => {
      // A recovery sweep runs precisely when the queue is under the stress that makes a transient
      // send failure likely, so a rejection escaping the loop would abandon every file behind it and
      // report zero. The reported count is what was SENT, so a partial tick is visible in the log.
      routeFind([
        { _id: 'ff1', userId: 'u1' },
        { _id: 'ff2', userId: 'u2' },
        { _id: 'ff3', userId: 'u3' },
      ]);
      h.sendToQueue.mockRejectedValueOnce(new Error('throttled'));

      const res = await handler();

      expect(h.sendToQueue).toHaveBeenCalledTimes(3);
      expect(h.sendToQueue).toHaveBeenLastCalledWith('http://sqs/fabFileChunkQueue', {
        fabFileId: 'ff3',
        userId: 'u3',
        repair: true,
      });
      expect(JSON.parse(res.body).rescuedVectorizeFiles).toBe(2);
    });

    it('attempts every candidate across concurrency waves, not just the first wave', async () => {
      // The fan-out runs in fixed-size waves; an off-by-one in the slice window would silently drop
      // the tail of a full run, which is indistinguishable from "the backlog was small" in the log.
      routeFind(Array.from({ length: 25 }, (_, i) => ({ _id: `ff${i}`, userId: `u${i}` })));

      const res = await handler();

      expect(h.sendToQueue).toHaveBeenCalledTimes(25);
      expect(JSON.parse(res.body).rescuedVectorizeFiles).toBe(25);
    });

    it('never has more than ENQUEUE_CONCURRENCY sends in flight', async () => {
      // This is the LAST of three sweeps in one 10-minute Lambda, so a sequential run against a
      // degraded queue is what cuts the tail off - and the bound must stay pinned as a number,
      // since a sequential loop (peak 1) and an unbounded Promise.all (peak 25) both keep every
      // other assertion here green. Each send holds open across a macrotask so the overlap is
      // observable at all; an immediately-resolving stub reports a peak of 1 either way.
      routeFind(Array.from({ length: 25 }, (_, i) => ({ _id: `ff${i}`, userId: `u${i}` })));
      let inFlight = 0;
      let peak = 0;
      h.sendToQueue.mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 0));
        inFlight -= 1;
      });

      const res = await handler();

      expect(peak).toBe(10);
      expect(JSON.parse(res.body).rescuedVectorizeFiles).toBe(25);
    });

    it('sends a stranded file UNSTAMPED, so the kill switch cannot route it into the rebuild door', async () => {
      // The inverse of the un-chunked sweep's rule (#2309), and the asymmetry is the point. These
      // files are already chunked, and the handler's halt branch sits above the already-chunked
      // resume: an `origin: convergence` stamp would make the switch write
      // `chunkStallReason: 'rechunkPaused'` over committed passages, null `chunkRebuildRequestedAt`,
      // and throw - so the resume never runs, `vectorizeEnqueueFailedAt` is never cleared, and this
      // sweep (whose filter has no paused-file exclusion) re-sends every tick until each message has
      // burned its retry ladder into the DLQ. Asserting the exact payload rather than just the
      // absence of `origin`, so re-adding the stamp cannot pass here.
      routeFind([{ _id: 'ff9', userId: 'u9' }]);

      await handler();

      expect(h.sendToQueue).toHaveBeenCalledWith('http://sqs/fabFileChunkQueue', {
        fabFileId: 'ff9',
        userId: 'u9',
        repair: true,
      });
      expect(h.sendToQueue.mock.calls[0][1]).not.toHaveProperty('origin');
    });

    it('a rescue failure is isolated: the run still heartbeats and reports 0', async () => {
      h.fabFileFind.mockImplementation(() => {
        throw new Error('mongo down');
      });

      const res = await handler();

      expect(h.recordRun).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
      // BOTH counts, not just the rescued one: the outer catch has to return a whole
      // {enqueued, failed}, and a fallback that omits `failed` reports nothing at all here -
      // JSON.stringify drops the undefined key, so the field silently vanishes from the body.
      const body = JSON.parse(res.body);
      expect(body.rescuedChunkFiles).toBe(0);
      expect(body.rescueFailures).toBe(0);
      expect(body.rescuedVectorizeFiles).toBe(0);
    });
  });

  describe('moderation rescue sweep settings read (P2 isolation)', () => {
    beforeEach(() => {
      h.findStuck.mockResolvedValue([]);
      h.reconcile.mockResolvedValue([]);
    });

    it('defaults ImageModerationEnabled to on when the setting is absent', async () => {
      h.getSettingsMap.mockResolvedValue({}); // no ImageModerationEnabled key
      await handler();
      expect(h.runModerationSweep).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    });

    it('a settings-read failure degrades instead of aborting the tick', async () => {
      // The read is awaited as an ARGUMENT to the sweep; without the .catch(() => ({})) guard its
      // rejection propagates before the sweep is even called and takes the whole tick down.
      h.getSettingsMap.mockRejectedValueOnce(new Error('settings/db blip'));

      const res = await handler();

      expect(h.runModerationSweep).toHaveBeenCalledTimes(1);
      expect(h.runModerationSweep).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
      expect(res.statusCode).toBe(200);
      expect(h.recordRun).toHaveBeenCalled();
    });
  });
});
