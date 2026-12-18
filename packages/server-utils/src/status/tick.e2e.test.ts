import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStatusHandler } from '@bike4mind/status-kit';
import mongoose from 'mongoose';
import {
  MAX_INCIDENT_UPDATES,
  parsePublicFile,
  STATUS_SCHEMA_VERSION,
  type PublicFileKind,
  type StatusIncidentDoc,
} from '@bike4mind/common/status';
import {
  StatusBreakGlassQuarantine,
  StatusComponent,
  StatusComponentInterval,
  StatusDailyRollup,
  StatusExternalTransition,
  StatusIncident,
  StatusOverride,
  StatusProbeResult,
  StatusProbeState,
  StatusProduct,
  StatusRunState,
  StatusSnapshot,
  STATUS_RUN_STATE_ID,
} from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';
import { runMaintenanceMessages } from './maintenanceMessages';
import type { AutoDraftNotification } from './autoDraft';
import type { StatusEnvironment } from './environment';
import type { BreakGlassSource } from './breakglass/reconcile';
import { breakGlassEntryHash, journalKey } from './breakglass/entryHash';
import { publishNow } from './incidents';
import { acquireProbeLease, acquirePublishLease, ensureRunState, releaseLease } from './leases';
import type { StatusMetricDatum, StatusMetricSink } from './metrics';
import { createMongoPublisher } from './publish/mongoPublisher';
import { createS3Publisher } from './publish/s3Publisher';
import { createMongoSyncState } from './publish/s3SyncState';
import {
  isS3OnlyKind,
  PublishDeadlineError,
  type PublishBatch,
  type PublishContext,
  type StatusPublisher,
} from './publish/types';
import type {
  CollectedStatusDefinitions,
  DeriveContext,
  ProbeResult,
  StatusComponentDefinition,
  StatusProbe,
} from './registry';
import { externalReachabilityProbe } from './probes/externalInput';
import { APP_HEALTH_PROBE_KEY } from './hysteresis';
import { needsFullRun } from './snapshot';
import { runStatusTick, type TickDeps, type TickInput } from './tick';
import { deriveCoreComponents, deriveCoreProbes } from './derive';

vi.mock('../utils/config', () => ({ Config: { STAGE: 'test' } }));

const s3Send = vi.hoisted(() => vi.fn());
vi.mock('@bike4mind/fab-pipeline', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/fab-pipeline')>()),
  createS3Client: () => ({ send: s3Send }),
}));

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const T0 = new Date('2026-03-10T12:00:00Z');
const EPOCH = new Date(0);
let now = T0;
const clock = () => now;
const iso = (date: Date) => date.toISOString().replace('.000Z', 'Z');
const advance = (ms: number) => {
  now = new Date(now.getTime() + ms);
};
const sleep = async (ms: number) => advance(ms);

type Outcome = 'ok' | 'fail' | 'degraded' | 'hang' | 'gated';
const outcomes: Record<string, Outcome> = {};

let gate: Promise<void> = Promise.resolve();
let openGate: () => void = () => undefined;
let gateTaken = false;
const closeGate = () => {
  gateTaken = false;
  gate = new Promise<void>(resolve => {
    openGate = resolve;
  });
};

const definition = (key: string, extra: Partial<StatusComponentDefinition> = {}): StatusComponentDefinition => ({
  key,
  publicSlug: key,
  source: 'core',
  name: key === 'web-app' ? 'Web app' : `Component ${key}`,
  group: 'platform',
  order: 100,
  visibility: 'public',
  monitoring: 'probed',
  externallyMonitored: false,
  probeKeys: [`${key}.check`],
  ...extra,
});

const probeFor = (componentKey: string, hysteresis = { fail: 1, recover: 1 }): StatusProbe => ({
  key: `${componentKey}.check`,
  componentKey,
  tier: 'public',
  intervalSec: 60,
  hysteresis,
  failImpact: 'major',
  async run(): Promise<ProbeResult> {
    const outcome = outcomes[componentKey] ?? 'ok';
    if (outcome === 'hang') return new Promise<ProbeResult>(() => undefined);
    if (outcome === 'gated' && !gateTaken) {
      gateTaken = true;
      await gate;
      return { outcome: 'fail', errorClass: 'http_500' };
    }
    if (outcome === 'gated') return { outcome: 'fail', errorClass: 'http_500' };
    if (outcome === 'ok') return { outcome: 'ok', latencyMs: 5 };
    if (outcome === 'degraded') return { outcome: 'degraded', latencyMs: 900 };
    return { outcome: 'fail', errorClass: 'http_500' };
  },
});

const catalogOf = (
  keys: readonly string[],
  options: { hysteresis?: { fail: number; recover: number }; components?: StatusComponentDefinition[] } = {}
): CollectedStatusDefinitions => ({
  components: options.components ?? keys.map((key, index) => definition(key, { order: 100 + index })),
  probes: keys.map(key => probeFor(key, options.hysteresis)),
  rejected: [],
});

const PAGE = {
  title: 'Status',
  appUrl: 'https://app.example.com',
  statusPageUrl: 'https://status.example.com',
  linkHosts: [],
  supportEmail: null,
};

const probeEnvironment = (): ReturnType<StatusEnvironment['probes']> => ({
  fetch,
  vendorFetch: fetch,
  appHealthUrl: null,
  chatCompletionBaseUrl: null,
  wsGatewayHealthUrl: null,
  mail: null,
  generationJobs: null,
  files: null,
  agentQueue: null,
  realtimeAlarms: null,
  sites: { website: null, docs: null },
  oidcDiscoveryUrl: null,
  providerKeys: null,
  latestIntegrationHealth: async () => null,
});

function environment(overrides: Partial<StatusEnvironment> = {}): StatusEnvironment {
  return {
    settings: async () => ({ enabled: true, vendorFeedsEnabled: false, serverStatus: null }),
    deriveContext: async () => {
      throw new Error('the catalog is injected');
    },
    probes: probeEnvironment,
    page: () => PAGE,
    publishers: () => [createMongoPublisher()],
    breakGlassSource: () => null,
    publishRuntime: async () => {
      throw new Error('not used');
    },
    ...overrides,
  };
}

const run = (input: Partial<TickInput> = {}, deps: TickDeps = {}) =>
  runStatusTick(
    { trigger: 'scheduled', now, ...input },
    {
      environment: environment(),
      clock,
      sleep,
      tickMode: input.trigger === 'manual' ? 'manual' : 'scheduled',
      catalog: catalogOf(['web-app']),
      ownerId: 'tick-owner',
      siteConfigured: false,
      ...deps,
    }
  );

const fakeTimers = () => {
  const started: { fire: () => void; ms: number; cancelled: boolean }[] = [];
  return {
    started,
    startTimer: (fire: () => void, ms: number) => {
      const timer = { fire, ms, cancelled: false };
      started.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    fireLive: () => started.filter(timer => !timer.cancelled).forEach(timer => timer.fire()),
  };
};

const metricSink = () => {
  const emitted: StatusMetricDatum[] = [];
  const sink: StatusMetricSink = async data => {
    emitted.push(...data);
  };
  return { emitted, sink };
};

const recordingPublisher = () => {
  const batches: PublishBatch[] = [];
  const contexts: PublishContext[] = [];
  const publisher: StatusPublisher = {
    name: 'recording',
    async publish(batch, ctx) {
      batches.push(batch);
      contexts.push(ctx);
      return { written: 0, skipped: 0, deleted: 0 };
    },
  };
  return { batches, contexts, publisher };
};

// The ecosystem files publish on every tick; the cadence assertions are about the hub files only.
const isHubKey = (key: string) => !key.startsWith('ecosystem/');
const keysOf = (batch: PublishBatch) => batch.files.map(file => file.key).filter(isHubKey);
const settleIncidents = () =>
  StatusIncident.collection.updateMany({}, { $set: { updatedAt: new Date(T0.getTime() - 3_600_000) } });

interface StoredFile {
  seq: number;
  generatedAt: string;
  probesAsOf: string;
  probesTrigger: string | null;
  status: { indicator: string };
  overall: { notice: string | null };
  components: { slug: string; state: string }[];
  incidents: unknown[];
  activeIncidents: unknown[];
}

const storedFile = async (key: string) => {
  const doc = await StatusSnapshot.findOne({ key }).lean();
  return doc ? (JSON.parse(doc.body) as StoredFile) : null;
};
const runState = () => StatusRunState.findById(STATUS_RUN_STATE_ID).lean();

const incident = (overrides: Record<string, unknown> = {}): Partial<StatusIncidentDoc> => ({
  publicId: 'abcdefghij',
  kind: 'incident',
  published: true,
  firstPublishedAt: T0,
  source: 'admin',
  classification: 'standard',
  title: 'Investigating web app issues',
  status: 'investigating',
  impact: 'minor',
  components: [{ componentKey: 'web-app', impact: 'partial_outage' }],
  startedAt: T0,
  updates: [
    {
      updateId: 'u_first',
      at: T0,
      status: 'investigating',
      body: 'We are looking into it.',
      authorId: 'admin-1',
      editHistory: [],
    },
  ],
  internalNotes: [],
  version: 1,
  createdBy: 'admin-1',
  ...overrides,
});

let database: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  database = await createMongoServer();
  await mongoose.connect(database.getUri(), { autoIndex: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await database.stop();
});

beforeEach(async () => {
  now = T0;
  closeGate();
  for (const key of Object.keys(outcomes)) delete outcomes[key];
  await Promise.all([
    StatusBreakGlassQuarantine.deleteMany({}),
    StatusComponent.deleteMany({}),
    StatusComponentInterval.deleteMany({}),
    StatusDailyRollup.deleteMany({}),
    StatusExternalTransition.deleteMany({}),
    StatusIncident.deleteMany({}),
    StatusOverride.deleteMany({}),
    StatusProbeResult.deleteMany({}),
    StatusProbeState.deleteMany({}),
    StatusProduct.deleteMany({}),
    StatusRunState.deleteMany({}),
    StatusSnapshot.deleteMany({}),
  ]);
});

describe('publishing', () => {
  it('writes the files in order with the summary and status last, each passing the strict parse', async () => {
    const { batches, publisher } = recordingPublisher();
    const result = await run({}, { publishers: [createMongoPublisher(), publisher] });

    expect(result).toMatchObject({ ran: true, published: true, seq: 1, probesRun: 1 });
    const keys = batches[0].files.map(file => file.key);
    expect(keys.slice(-2)).toEqual(['summary.json', 'status.json']);
    expect(keys).toEqual(expect.arrayContaining(['incidents.json', 'uptime.json']));

    const kinds: Record<string, PublicFileKind> = {
      'summary.json': 'summary',
      'status.json': 'statusJson',
      'incidents.json': 'incidents',
      'uptime.json': 'uptime',
    };
    for (const [key, kind] of Object.entries(kinds)) {
      const body = await storedFile(key);
      expect(parsePublicFile(kind, body, 'strict').ok).toBe(true);
    }
    expect((await storedFile('status.json'))?.status.indicator).toBe('none');
  });

  it('advances seq on every publish and the store never takes a lower one', async () => {
    const { batches, publisher } = recordingPublisher();
    for (let i = 0; i < 3; i++) {
      await run({}, { publishers: [createMongoPublisher(), publisher] });
      advance(60_000);
    }
    expect((await storedFile('summary.json'))?.seq).toBe(3);
    expect((await runState())?.seq).toBe(3);

    const outcome = await createMongoPublisher().publish(batches[0], {
      seq: 1,
      now,
      probesAsOf: T0,
      deadlineAt: now.getTime() + 15_000,
      nowMs: () => now.getTime(),
    });
    expect(outcome.written).toBe(0);
    expect((await storedFile('summary.json'))?.seq).toBe(3);
  });

  describe('when another publisher writes a file first', () => {
    const contextFor = (seq: number, overrides: Partial<PublishContext> = {}): PublishContext => ({
      seq,
      now,
      probesAsOf: T0,
      deadlineAt: now.getTime() + 15_000,
      nowMs: () => now.getTime(),
      ...overrides,
    });
    const firstBatch = async () => {
      const { batches, publisher } = recordingPublisher();
      await run({}, { publishers: [publisher] });
      return batches[0];
    };
    // The publisher's own read of the store, taken before the other one wrote.
    const readBeforeTheOtherWrite = () =>
      vi.spyOn(StatusSnapshot, 'find').mockReturnValueOnce({ select: () => ({ lean: async () => [] }) } as never);
    const storedSeqs = async () => (await StatusSnapshot.find().select('seq').lean()).map(doc => doc.seq);
    // The Mongo store leaves the feeds out: the app route builds them from the stored files.
    const storedFiles = (batch: PublishBatch) => batch.files.filter(file => !isS3OnlyKind(file.kind));

    it('keeps the higher sequence when the lower one inserted first', async () => {
      const batch = await firstBatch();
      await createMongoPublisher().publish(batch, contextFor(1));

      const read = readBeforeTheOtherWrite();
      const outcome = await createMongoPublisher().publish(batch, contextFor(2));
      read.mockRestore();

      expect(outcome).toMatchObject({ written: storedFiles(batch).length, skipped: 0 });
      expect(await storedSeqs()).toEqual(storedFiles(batch).map(() => 2));
    });

    it('leaves the higher sequence in place when the lower one arrives late', async () => {
      const batch = await firstBatch();
      await createMongoPublisher().publish(batch, contextFor(2));

      const read = readBeforeTheOtherWrite();
      const outcome = await createMongoPublisher().publish(batch, contextFor(1));
      read.mockRestore();

      expect(outcome).toMatchObject({ written: 0, skipped: storedFiles(batch).length });
      expect(await storedSeqs()).toEqual(storedFiles(batch).map(() => 2));
    });

    it('settles on the higher sequence when two first writes run at once', async () => {
      const batch = await firstBatch();
      await StatusSnapshot.createIndexes();
      try {
        await Promise.all([
          createMongoPublisher().publish(batch, contextFor(1)),
          createMongoPublisher().publish(batch, contextFor(2)),
        ]);
      } finally {
        await StatusSnapshot.collection.dropIndex('key_1');
      }

      expect(await storedSeqs()).toEqual(storedFiles(batch).map(() => 2));
    });

    it('stops before writing once its deadline has passed', async () => {
      const batch = await firstBatch();
      const late = contextFor(1, { nowMs: () => now.getTime() + 15_000 });

      await expect(createMongoPublisher().publish(batch, late)).rejects.toBeInstanceOf(PublishDeadlineError);
      expect(await StatusSnapshot.countDocuments()).toBe(0);
    });
  });

  it('carries probesAsOf forward on a publish-only run', async () => {
    await run();
    advance(300_000);
    const result = await publishNow({
      runtime: { clock, publishers: [createMongoPublisher()], page: PAGE, probes: catalogOf(['web-app']).probes },
      ownerId: () => 'admin-publish',
      sleep,
    });

    expect(result).toEqual({ published: true });
    const summary = await storedFile('summary.json');
    expect(summary?.seq).toBe(2);
    expect(summary?.probesAsOf).toBe(iso(T0));
    expect(summary?.probesTrigger).toBe('scheduled');
    expect(summary?.generatedAt).toBe(iso(now));
  });

  it('records the trigger and only a scheduled run moves the scheduled finish time', async () => {
    await run({ trigger: 'manual', actorId: 'admin-1' });
    let state = await runState();
    expect(state?.lastTrigger).toBe('manual');
    expect(state?.lastManualActorId).toBe('admin-1');
    expect(state?.lastScheduledFinishedAt).toEqual(EPOCH);
    expect((await storedFile('summary.json'))?.probesTrigger).toBe('manual');

    advance(120_000);
    await run();
    state = await runState();
    expect(state?.lastTrigger).toBe('scheduled');
    expect(state?.lastScheduledFinishedAt).toEqual(now);
  });

  it('answers a second manual run inside the cooldown without running probes', async () => {
    await run({ trigger: 'manual', actorId: 'admin-1' });
    advance(10_000);
    const second = await run({ trigger: 'manual', actorId: 'admin-2' });
    expect(second).toMatchObject({ ran: false, reason: 'cooldown' });
    expect((await runState())?.lastManualActorId).toBe('admin-1');
  });

  it('does nothing while the status page is disabled', async () => {
    const result = await run(
      {},
      {
        environment: environment({
          settings: async () => ({ enabled: false, vendorFeedsEnabled: true, serverStatus: null }),
        }),
      }
    );
    expect(result).toEqual({ ran: false, reason: 'disabled' });
    expect(await StatusRunState.countDocuments()).toBe(0);
    expect(await StatusProbeState.countDocuments()).toBe(0);
  });

  it('skips the publish and says why when the app address is not a web url', async () => {
    const result = await run({}, { environment: environment({ page: () => ({ ...PAGE, appUrl: '' }) }) });
    expect(result).toMatchObject({ ran: true, published: false, publishError: 'skipped' });
    expect(await StatusSnapshot.countDocuments()).toBe(0);
    expect((await runState())?.publishWarnings).toEqual(['publish_skipped:app_url_invalid']);
  });

  it('publishes for an app served over plain http', async () => {
    const page = { ...PAGE, appUrl: 'http://localhost:3000', statusPageUrl: 'http://localhost:3000/status' };
    const result = await run({}, { environment: environment({ page: () => page }) });
    expect(result).toMatchObject({ ran: true, published: true });
    const summary = await StatusSnapshot.findOne({ key: 'summary.json' }).lean();
    expect(JSON.parse(String(summary?.body)).page.appUrl).toBe('http://localhost:3000');
    const statusJson = await StatusSnapshot.findOne({ key: 'status.json' }).lean();
    expect(JSON.parse(String(statusJson?.body)).page.url).toBe('http://localhost:3000/status');
  });

  it('rethrows a publisher failure after the store publisher ran and records it', async () => {
    class PublisherDown extends Error {
      name = 'PublisherDown';
    }
    const failing: StatusPublisher = {
      name: 'failing',
      publish: async () => {
        throw new PublisherDown('store unavailable');
      },
    };
    const { emitted, sink } = metricSink();

    await expect(run({}, { publishers: [createMongoPublisher(), failing], metrics: sink })).rejects.toThrow(
      'store unavailable'
    );

    expect(await storedFile('summary.json')).not.toBeNull();
    const state = await runState();
    expect(state?.lastError).toBe('PublisherDown');
    expect(state?.publishLease.until).toEqual(EPOCH);
    expect(state?.dirtyDays).toEqual([]);
    expect(emitted.map(datum => datum.name)).not.toContain('PublishSucceeded');

    advance(60_000);
    await run();
    expect((await runState())?.lastError).toBeUndefined();
  });

  it('emits the publish metric on success and survives a sink that throws', async () => {
    const { emitted, sink } = metricSink();
    await run({}, { metrics: sink });
    expect(emitted).toEqual(
      expect.arrayContaining([
        { name: 'PublishSucceeded', value: 1 },
        { name: 'UnacknowledgedImpairments', value: 0 },
      ])
    );

    advance(60_000);
    const broken: StatusMetricSink = async () => {
      throw new Error('cloudwatch unavailable');
    };
    await expect(run({}, { metrics: broken })).resolves.toMatchObject({ ran: true, published: true });
  });

  it('emits the publish metric while the publish lease is still held', async () => {
    let held: boolean | null = null;
    const sink: StatusMetricSink = async data => {
      if (!data.some(datum => datum.name === 'PublishSucceeded')) return;
      const lease = (await runState())?.publishLease;
      held = lease !== undefined && lease.until.getTime() > now.getTime();
    };

    await run({}, { metrics: sink });

    expect(held).toBe(true);
    expect((await runState())?.publishLease.until).toEqual(EPOCH);
  });

  it('refuses a manual run where ticks are scheduled and runs it where they are not', async () => {
    const refused = await run({ trigger: 'manual', actorId: 'admin-1' }, { tickMode: 'scheduled' });
    expect(refused).toEqual({ ran: false, reason: 'manual_unavailable' });
    expect(await StatusProbeState.countDocuments()).toBe(0);
    expect(await StatusSnapshot.countDocuments()).toBe(0);
    expect(await StatusRunState.countDocuments()).toBe(0);

    const allowed = await run({ trigger: 'manual', actorId: 'admin-1' }, { tickMode: 'manual' });
    expect(allowed).toMatchObject({ ran: true, published: true });
    expect(await run({}, { tickMode: 'manual' })).toMatchObject({ ran: true });
  });

  it('drops a record that fails projection, keeps publishing and reports it to admins', async () => {
    const components = [definition('web-app'), definition('bad-name', { name: 'x'.repeat(200) })];
    await run({}, { catalog: catalogOf(['web-app', 'bad-name'], { components }) });

    const summary = await storedFile('summary.json');
    const slugs = summary?.components.map((component: { slug: string }) => component.slug);
    expect(slugs).toEqual(['web-app']);
    const warnings = (await runState())?.publishWarnings ?? [];
    expect(warnings.some(warning => warning.startsWith('dropped_') && warning.includes('bad-name'))).toBe(true);
  });

  it('deletes the object of a retracted incident on the next publish', async () => {
    await StatusIncident.create(incident());
    await run();
    expect(await storedFile('incidents/abcdefghij.json')).not.toBeNull();

    await StatusIncident.updateOne(
      { publicId: 'abcdefghij' },
      { $set: { retracted: { at: now, by: 'admin-1', reason: 'Posted in error.' } } }
    );
    advance(60_000);
    await run();

    expect(await storedFile('incidents/abcdefghij.json')).toBeNull();
    expect((await storedFile('incidents.json'))?.incidents).toEqual([]);
  });
});

describe('break-glass reconcile', () => {
  const unjournaled = {
    id: 'bgincide01',
    kind: 'incident',
    title: 'Chat replies are slow',
    status: 'investigating',
    impact: 'minor',
    components: [{ slug: 'web-app', impact: 'degraded' }],
    startedAt: '2026-03-10T11:55:00Z',
    resolvedAt: null,
    scheduledStartAt: null,
    scheduledEndAt: null,
    completedEarlyAt: null,
    updatedAt: '2026-03-10T11:55:00Z',
    updateCount: 1,
    latestUpdates: [
      {
        id: 'u_update1',
        at: '2026-03-10T11:55:00Z',
        status: 'investigating',
        body: 'Looking into it.',
        edited: false,
        truncated: false,
      },
    ],
    writtenSeq: 1,
    journalNonce: 'nonce-unknown-journal-entry',
  };
  const source = (read: BreakGlassSource['readBreakglass']): BreakGlassSource => ({
    readBreakglass: read,
    readSummary: async () => null,
    accountId: async () => '0'.repeat(12),
    findJournal: async () => [],
  });
  const file = async () => ({
    status: 200,
    body: JSON.stringify({
      schemaVersion: 1,
      seq: 1,
      updatedAt: iso(T0),
      entries: [unjournaled],
      externalOverride: null,
    }),
  });

  it('reconciles before the build, so the advanced applied seq ships in the same publish', async () => {
    const result = await run({}, { environment: environment({ breakGlassSource: () => source(file) }) });
    expect(result).toMatchObject({ ran: true, published: true });
    expect((await runState())?.breakglassAppliedSeq).toBe(1);
    expect(
      ((await storedFile('summary.json')) as unknown as { breakglassAppliedSeq: number }).breakglassAppliedSeq
    ).toBe(1);
    expect(await StatusBreakGlassQuarantine.find({}, { _id: 0, reason: 1, writtenSeq: 1 }).lean()).toEqual([
      { reason: 'no_journal', writtenSeq: 1 },
    ]);
    expect((await runState())?.publishWarnings).not.toContain('breakglass_reconcile_failed');
  });

  it('ships an applied incident in the same publish when its journal is authentic', async () => {
    const journaled = { ...unjournaled, journalNonce: 'nonce-journaled-entry-0001' };
    const record = {
      entry: journaled,
      entryHash: breakGlassEntryHash(journaled),
      actorId: `${['arn', 'aws'].join(':')}:iam::${'0'.repeat(12)}:user/alice`,
      writtenAt: journaled.updatedAt,
    };
    const authentic: BreakGlassSource = {
      ...source(async () => ({
        status: 200,
        body: JSON.stringify({
          schemaVersion: 1,
          seq: 1,
          updatedAt: iso(T0),
          entries: [journaled],
          externalOverride: null,
        }),
      })),
      findJournal: async () => [
        {
          key: journalKey('alice', new Date(journaled.updatedAt), journaled.journalNonce),
          body: JSON.stringify(record),
        },
      ],
    };
    await run({}, { breakGlassSource: authentic });
    expect(await StatusIncident.findOne({ publicId: 'bgincide01' }).lean()).toMatchObject({
      published: true,
      source: 'break_glass',
    });
    const summary = (await storedFile('summary.json')) as unknown as {
      activeIncidents: { id: string }[];
      breakglassAppliedSeq: number;
    };
    expect(summary.breakglassAppliedSeq).toBe(1);
    expect(summary.activeIncidents.map(incident => incident.id)).toContain('bgincide01');
    expect(await StatusBreakGlassQuarantine.countDocuments()).toBe(0);
  });

  it('skips reconcile when the environment has no break-glass source', async () => {
    const read = vi.fn(file);
    await run({}, { environment: environment({ breakGlassSource: () => null }) });
    await run({}, { environment: environment({ breakGlassSource: () => source(read) }), breakGlassSource: null });
    expect(read).not.toHaveBeenCalled();
    expect((await runState())?.breakglassAppliedSeq ?? 0).toBe(0);
  });

  it('still publishes when reconcile throws and reports it as a publish warning', async () => {
    const failing = source(async () => {
      throw new Error('bucket unavailable');
    });
    const result = await run({}, { breakGlassSource: failing });
    expect(result).toMatchObject({ ran: true, published: true });
    expect(await storedFile('summary.json')).not.toBeNull();
    expect((await runState())?.publishWarnings).toContain('breakglass_reconcile_failed');
  });
});

describe('S3 publisher catch-up', () => {
  const s3Keys = () =>
    s3Send.mock.calls.map(([command]) => String(command.input.Key).replace(/^data\/v1\//, '')).filter(isHubKey);
  const publishers = () => [
    createMongoPublisher(),
    createS3Publisher({ bucket: 'sentinel-bucket', region: 'test-region-1', state: createMongoSyncState() }),
  ];

  beforeEach(() => {
    s3Send.mockReset();
    s3Send.mockResolvedValue({});
  });

  it('completes the per-incident objects on the next publish after the S3 write failed and Mongo succeeded', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    s3Send.mockRejectedValueOnce(new Error('unavailable'));

    await expect(run({}, { publishers: publishers() })).rejects.toThrow('unavailable');
    expect(await storedFile('incidents/abcdefghij.json')).not.toBeNull();

    s3Send.mockClear();
    advance(60_000);
    await run({}, { publishers: publishers() });
    expect(s3Keys()).toEqual(
      expect.arrayContaining(['incidents/abcdefghij.json', 'archive/2026.json', 'incidents.json', 'summary.json'])
    );
    expect(s3Keys().slice(-2)).toEqual(['summary.json', 'status.json']);

    s3Send.mockClear();
    advance(60_000);
    await run({}, { publishers: publishers() });
    expect(s3Keys()).toEqual(['summary.json', 'status.json']);
  });

  it('deletes the object of an incident retracted while S3 was failing on a later publish', async () => {
    await StatusIncident.create(incident());
    await run({}, { publishers: publishers() });
    expect(s3Keys()).toContain('incidents/abcdefghij.json');

    await StatusIncident.updateOne(
      { publicId: 'abcdefghij' },
      { $set: { retracted: { at: now, by: 'admin-1', reason: 'Posted in error.' } } }
    );
    s3Send.mockClear();
    s3Send.mockRejectedValue(new Error('unavailable'));
    advance(60_000);
    await expect(run({}, { publishers: publishers() })).rejects.toThrow('unavailable');
    expect(await storedFile('incidents/abcdefghij.json')).toBeNull();

    s3Send.mockReset();
    s3Send.mockResolvedValue({});
    advance(60_000);
    await run({}, { publishers: publishers() });
    const deleted = s3Send.mock.calls
      .filter(([command]) => command.constructor.name === 'DeleteObjectCommand')
      .map(([command]) => command.input.Key);
    expect(deleted).toEqual(['data/v1/archive/2026.json', 'data/v1/incidents/abcdefghij.json']);
  });

  it('keeps etags with dotted keys in Mongo, ignores an older seq and reads empty for another bucket', async () => {
    const state = createMongoSyncState();
    const at = new Date('2026-03-10T12:00:00Z');
    await state.save(
      'sentinel-bucket',
      { syncedAt: at, etags: new Map([['incidents/abcdefghij.json', 'etag-new']]) },
      10
    );
    await state.save(
      'sentinel-bucket',
      { syncedAt: null, etags: new Map([['incidents/abcdefghij.json', 'etag-old']]) },
      5
    );

    const read = await state.read('sentinel-bucket');
    expect(read.syncedAt).toEqual(at);
    expect([...read.etags]).toEqual([['incidents/abcdefghij.json', 'etag-new']]);
    expect(await state.read('other-sentinel-bucket')).toMatchObject({ syncedAt: null, etags: new Map() });

    await state.save('sentinel-bucket', { syncedAt: at, etags: new Map() }, 11);
    expect((await state.read('sentinel-bucket')).etags.size).toBe(0);
  });

  it('writes every file when the publisher is enabled after Mongo has been publishing', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    await run({}, { publishers: [createMongoPublisher()] });
    advance(60_000);

    await run({}, { publishers: publishers() });

    expect(s3Keys()).toEqual(expect.arrayContaining(['incidents/abcdefghij.json', 'incidents.json', 'uptime.json']));
  });
});

describe('publish cadence', () => {
  const deps = () => {
    const recorder = recordingPublisher();
    return { ...recorder, deps: { publishers: [createMongoPublisher(), recorder.publisher] } };
  };

  it('writes only the summary and status on a plain tick after the first full run', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    const { batches, deps: publishDeps } = deps();

    await run({}, publishDeps);
    advance(60_000);
    await run({}, publishDeps);

    expect(keysOf(batches[0])).toEqual(
      expect.arrayContaining(['incidents/abcdefghij.json', 'incidents.json', 'uptime.json', 'summary.json'])
    );
    expect(keysOf(batches[1])).toEqual(['summary.json', 'status.json']);
    expect((await storedFile('incidents.json'))?.generatedAt).toBe(iso(T0));
    expect((await storedFile('summary.json'))?.generatedAt).toBe(iso(now));
    expect((await storedFile('summary.json'))?.activeIncidents).toHaveLength(1);
  });

  it('takes the full path on the tick after an incident changes, then goes back to summary only', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    const { batches, deps: publishDeps } = deps();

    await run({}, publishDeps);
    advance(60_000);
    await run({}, publishDeps);
    await StatusIncident.collection.updateOne(
      { publicId: 'abcdefghij' },
      { $set: { title: 'Updated title', updatedAt: new Date(T0.getTime() + 30_000) } }
    );
    advance(60_000);
    await run({}, publishDeps);
    advance(60_000);
    await run({}, publishDeps);

    expect(keysOf(batches[2])).toEqual([
      'incidents/abcdefghij.json',
      'archive/2026.json',
      'incidents.json',
      'feed.atom',
      'feed.rss',
      'uptime.json',
      'summary.json',
      'status.json',
    ]);
    expect(keysOf(batches[3])).toEqual(['summary.json', 'status.json']);
  });

  it('rebuilds the index and uptime after ten minutes and rewrites only incidents that changed', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    const { batches, deps: publishDeps } = deps();

    await run({}, publishDeps);
    advance(5 * 60_000);
    await run({}, publishDeps);
    advance(5 * 60_000);
    await run({}, publishDeps);

    expect(keysOf(batches[1])).toEqual(['summary.json', 'status.json']);
    expect(keysOf(batches[2])).toEqual([
      'incidents.json',
      'feed.atom',
      'feed.rss',
      'uptime.json',
      'summary.json',
      'status.json',
    ]);
    expect((await storedFile('incidents.json'))?.generatedAt).toBe(iso(now));
    expect((await storedFile('incidents.json'))?.incidents).toHaveLength(1);
  });

  it('keeps an incident older than the window out of the index and does not rewrite it', async () => {
    const day = 86_400_000;
    await StatusIncident.create([
      incident(),
      incident({
        publicId: 'oldincid01',
        status: 'resolved',
        startedAt: new Date(T0.getTime() - 200 * day),
        resolvedAt: new Date(T0.getTime() - 199 * day),
        updates: [
          {
            updateId: 'u_old_first',
            at: new Date(T0.getTime() - 200 * day),
            status: 'investigating',
            body: 'Looking.',
            authorId: 'admin-1',
            editHistory: [],
          },
          {
            updateId: 'u_old_done',
            at: new Date(T0.getTime() - 199 * day),
            status: 'resolved',
            body: 'Fixed.',
            authorId: 'admin-1',
            editHistory: [],
          },
        ],
      }),
    ]);
    await settleIncidents();
    const { batches, deps: publishDeps } = deps();

    await run({}, publishDeps);
    advance(10 * 60_000);
    await run({}, publishDeps);

    expect(keysOf(batches[0])).toContain('incidents/oldincid01.json');
    expect(keysOf(batches[1])).not.toContain('incidents/oldincid01.json');
    expect(((await storedFile('incidents.json'))?.incidents as { id: string }[]).map(row => row.id)).toEqual([
      'abcdefghij',
    ]);
  });

  it('always takes the full path for an admin publish', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    const { batches, publisher } = recordingPublisher();
    await run();

    advance(60_000);
    const result = await publishNow({
      runtime: {
        clock,
        publishers: [createMongoPublisher(), publisher],
        page: PAGE,
        probes: catalogOf(['web-app']).probes,
      },
      ownerId: () => 'admin-publish',
      sleep,
    });

    expect(result).toEqual({ published: true });
    expect(keysOf(batches[0])).toEqual([
      'incidents.json',
      'feed.atom',
      'feed.rss',
      'uptime.json',
      'summary.json',
      'status.json',
    ]);
  });
});

describe('archives', () => {
  const retract = (publicId: string) =>
    StatusIncident.updateOne(
      { publicId },
      { $set: { retracted: { at: now, by: 'admin-1', reason: 'Posted in error.' } } },
      { runValidators: true }
    );
  const archiveBody = async (year: number) =>
    (await StatusSnapshot.findOne({ key: `archive/${year}.json` }).lean())?.body ?? '';
  const two = () => [incident(), incident({ publicId: 'bcdefghijk', title: 'Another issue' })];

  it('removes the archive of a year when its only incident is retracted', async () => {
    await StatusIncident.create(incident());
    await settleIncidents();
    await run();
    expect(await storedFile('archive/2026.json')).not.toBeNull();

    await retract('abcdefghij');
    advance(60_000);
    await run();

    expect(await storedFile('archive/2026.json')).toBeNull();
    expect(await storedFile('incidents/abcdefghij.json')).toBeNull();
  });

  it('keeps the other incidents of the year and drops the retracted id and title from the stored archive', async () => {
    await StatusIncident.create(two());
    await settleIncidents();
    await run();
    expect(await archiveBody(2026)).toContain('Another issue');

    await retract('bcdefghijk');
    advance(60_000);
    await run();

    const body = await archiveBody(2026);
    expect(body).toContain('abcdefghij');
    expect(body).not.toContain('bcdefghijk');
    expect(body).not.toContain('Another issue');
  });

  it('removes an incident from the old year when its start moves to another year', async () => {
    await StatusIncident.create(two());
    await settleIncidents();
    await run();

    advance(60_000);
    await StatusIncident.collection.updateOne(
      { publicId: 'bcdefghijk' },
      { $set: { startedAt: new Date('2025-06-01T00:00:00Z'), updatedAt: new Date(T0.getTime() + 30_000) } }
    );
    await run();

    expect(await archiveBody(2026)).not.toContain('bcdefghijk');
    expect(await archiveBody(2026)).toContain('abcdefghij');
    expect(await archiveBody(2025)).toContain('bcdefghijk');
  });
});

describe('publish decision', () => {
  const day = 86_400_000;
  const seed = async () => {
    await StatusIncident.create(incident({ startedAt: new Date(T0.getTime() - 200 * day) }));
    await settleIncidents();
    await run();
  };
  const decide = (updatedAt: Date) =>
    needsFullRun({
      now: new Date(T0.getTime() + 60_000),
      since: T0,
      summaryIncidents: [{ publicId: 'abcdefghij', updatedAt }],
    });

  it('upgrades to a full run when an incident the summary shows changed, even where the change check cannot see it', async () => {
    await seed();
    expect(await decide(new Date(T0.getTime() - 3_600_000))).toBe(false);
    expect(await decide(new Date(T0.getTime() + 10_000))).toBe(true);
  });

  it('writes the object again when an incident the summary shows has none stored', async () => {
    await seed();
    await StatusSnapshot.deleteOne({ key: 'incidents/abcdefghij.json' });
    advance(60_000);
    const { batches, publisher } = recordingPublisher();

    await run({}, { publishers: [createMongoPublisher(), publisher] });

    expect(keysOf(batches[0])).toEqual(expect.arrayContaining(['incidents/abcdefghij.json', 'incidents.json']));
    expect(await storedFile('incidents/abcdefghij.json')).not.toBeNull();

    advance(60_000);
    await run({}, { publishers: [createMongoPublisher(), publisher] });
    expect(keysOf(batches[1])).toEqual(['summary.json', 'status.json']);
  });

  it('writes the object of an unchanged incident that has none stored on a scheduled full run', async () => {
    await seed();
    await StatusSnapshot.deleteOne({ key: 'incidents/abcdefghij.json' });
    advance(10 * 60_000);
    const { batches, publisher } = recordingPublisher();

    await run({}, { publishers: [createMongoPublisher(), publisher] });

    expect(keysOf(batches[0])).toEqual(expect.arrayContaining(['incidents/abcdefghij.json', 'incidents.json']));
    expect(await storedFile('incidents/abcdefghij.json')).not.toBeNull();
  });

  it('stays on the summary path while an open incident fails projection and has no object', async () => {
    await seed();
    await StatusIncident.collection.updateOne({ publicId: 'abcdefghij' }, { $set: { title: 'x'.repeat(500) } });
    await StatusSnapshot.deleteOne({ key: 'incidents/abcdefghij.json' });
    advance(60_000);
    const { batches, publisher } = recordingPublisher();

    await run({}, { publishers: [publisher] });

    expect(keysOf(batches[0])).toEqual(['summary.json', 'status.json']);
    const warnings = (await runState())?.publishWarnings ?? [];
    expect(warnings).toContain('dropped_incident:abcdefghij:text_policy');
  });

  it('writes the object and the index row in the same publish as the summary that shows the change', async () => {
    await seed();
    advance(60_000);
    await StatusIncident.collection.updateOne(
      { publicId: 'abcdefghij' },
      { $set: { title: 'Moved on', updatedAt: new Date(T0.getTime() + 30_000) } }
    );
    const { batches, publisher } = recordingPublisher();

    await run({}, { publishers: [createMongoPublisher(), publisher] });

    expect(keysOf(batches[0])).toEqual(expect.arrayContaining(['incidents/abcdefghij.json', 'incidents.json']));
    const summary = await storedFile('summary.json');
    expect(JSON.stringify(summary?.activeIncidents)).toContain('Moved on');
    expect(JSON.stringify((await storedFile('incidents.json'))?.incidents)).toContain('Moved on');
  });
});

describe('leases', () => {
  it('leaves both leases at the epoch after a run', async () => {
    await run();
    const state = await runState();
    expect(state?.probeLease.until).toEqual(EPOCH);
    expect(state?.publishLease.until).toEqual(EPOCH);
  });

  it('keeps a second run out while the probe lease is held and lets it in after release', async () => {
    await ensureRunState();
    expect((await acquireProbeLease('other-owner', now, { trigger: 'scheduled' })).ok).toBe(true);

    expect(await run()).toEqual({ ran: false, reason: 'busy' });
    expect(await StatusProbeState.countDocuments()).toBe(0);

    expect(await releaseLease('probeLease', 'other-owner')).toBe(true);
    expect(await run()).toMatchObject({ ran: true });
  });

  it('releases only for the owner and leaves until at the epoch', async () => {
    await ensureRunState();
    expect(await acquirePublishLease('owner-a', now)).not.toBeNull();

    expect(await releaseLease('publishLease', 'owner-b')).toBe(false);
    expect((await runState())?.publishLease).toMatchObject({ owner: 'owner-a' });
    expect((await runState())?.publishLease.until.getTime()).toBeGreaterThan(now.getTime());

    expect(await releaseLease('publishLease', 'owner-a')).toBe(true);
    expect((await runState())?.publishLease.until).toEqual(EPOCH);
  });

  it('acquires the probe lease on a run state created with only the publish lease', async () => {
    await StatusRunState.collection.insertOne({
      _id: STATUS_RUN_STATE_ID as never,
      publishLease: { owner: '', until: EPOCH },
    });
    await ensureRunState();

    const lease = await acquireProbeLease('tick-owner', now, { trigger: 'scheduled' });
    expect(lease.ok).toBe(true);
    await releaseLease('probeLease', 'tick-owner');

    expect(await run()).toMatchObject({ ran: true, published: true });
  });

  it('fills a lease that has no expiry and keeps its owner', async () => {
    await StatusRunState.collection.insertOne({
      _id: STATUS_RUN_STATE_ID as never,
      probeLease: { owner: 'old-owner' },
      publishLease: { owner: 'old-publisher' },
    });
    await ensureRunState();

    const state = await runState();
    expect(state?.probeLease).toEqual({ owner: 'old-owner', until: EPOCH });
    expect(state?.publishLease).toEqual({ owner: 'old-publisher', until: EPOCH });
  });

  it('clears the recorded admin when a manual run has none', async () => {
    await run({ trigger: 'manual', actorId: 'admin-1' });
    expect((await runState())?.lastManualActorId).toBe('admin-1');

    advance(61_000);
    await run({ trigger: 'manual' });
    expect((await runState())?.lastManualActorId).toBeUndefined();
  });

  it('judges leases on the live clock, so a late scheduled time can neither take one nor move stored times back', async () => {
    await run();
    advance(600_000);
    await run();
    const settled = await runState();
    const probed = await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean();
    expect(probed?.lastRunScheduledAt).toEqual(now);

    advance(30_000);
    await ensureRunState();
    expect((await acquireProbeLease('live-owner', now, { trigger: 'scheduled' })).ok).toBe(true);
    const late = new Date(now.getTime() - 180_000);

    expect(await run({ now: late })).toEqual({ ran: false, reason: 'busy' });
    const afterRefusal = await runState();
    expect(afterRefusal?.probeLease.owner).toBe('live-owner');
    expect(afterRefusal?.lastStartedAt).toEqual(settled?.lastStartedAt);

    await releaseLease('probeLease', 'live-owner');
    expect(await run({ now: late })).toMatchObject({ ran: true, probesRun: 0 });
    expect((await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean())?.lastRunScheduledAt).toEqual(
      probed?.lastRunScheduledAt
    );
    const replayed = await runState();
    expect(replayed?.lastStartedAt).toEqual(now);

    now = new Date(now.getTime() - 120_000);
    await run({ now });
    expect((await runState())?.lastStartedAt).toEqual(replayed?.lastStartedAt);
  });

  it('waits for a held publish lease and gives up after the wait, publishing on the next run', async () => {
    await ensureRunState();
    await acquirePublishLease('other-owner', now);
    const sleeps: number[] = [];
    const counting = async (ms: number) => {
      sleeps.push(ms);
      advance(ms);
    };

    const result = await run({}, { sleep: counting });

    expect(result).toMatchObject({ ran: true, published: false, publishError: 'busy', seq: null });
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(10_000);
    expect((await runState())?.probesAsOf).toBeDefined();
    expect((await runState())?.seq).toBe(0);
  });

  it('publishes as soon as a held publish lease frees inside the wait', async () => {
    await ensureRunState();
    await acquirePublishLease('other-owner', now);
    let polls = 0;
    const freeing = async (ms: number) => {
      polls += 1;
      advance(ms);
      if (polls === 3) await releaseLease('publishLease', 'other-owner');
    };

    expect(await run({}, { sleep: freeing })).toMatchObject({ ran: true, published: true });
    expect(polls).toBe(3);
  });

  it('answers busy from a publish-only run that cannot get the lease', async () => {
    await ensureRunState();
    await acquirePublishLease('other-owner', now);

    const result = await publishNow({
      runtime: { clock, publishers: [createMongoPublisher()], page: PAGE, probes: [] },
      sleep,
      waitMs: 2_000,
      pollMs: 500,
    });

    expect(result).toEqual({ published: false, error: 'busy' });
    expect(await StatusSnapshot.countDocuments()).toBe(0);
  });
});

describe('probes', () => {
  describe('timeouts', () => {
    const hung = async (input: Partial<TickInput>, deps: TickDeps = {}) => {
      outcomes['web-app'] = 'hang';
      const timers = fakeTimers();
      const pending = run(input, { catalog: catalogOf(['web-app', 'files']), startTimer: timers.startTimer, ...deps });
      await vi.waitFor(() => expect(timers.started).toHaveLength(2));
      await vi.waitFor(() => expect(timers.started.filter(timer => !timer.cancelled)).toHaveLength(1));
      timers.fireLive();
      return { result: await pending, timers };
    };

    it('caps a probe at its own limit under the default budget and records the hung one as a timeout', async () => {
      const { result, timers } = await hung({});

      expect(result).toMatchObject({ ran: true, probesRun: 2, published: true });
      expect(timers.started.map(timer => timer.ms)).toEqual([10_000, 10_000]);
      expect(timers.started.every(timer => timer.cancelled)).toBe(true);
      expect(await StatusProbeResult.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
        outcome: 'fail',
        errorClass: 'timeout',
      });
      expect(await StatusProbeResult.findOne({ probeKey: 'files.check' }).lean()).toMatchObject({ outcome: 'ok' });
    });

    it('caps every probe at a smaller budget a caller passes', async () => {
      const { timers } = await hung({ probeBudgetMs: 300 });
      expect(timers.started.map(timer => timer.ms)).toEqual([300, 300]);
    });

    it('gives each probe only what is left of the shared deadline', async () => {
      const { timers } = await hung(
        {},
        {
          environment: environment({
            probes: () => {
              advance(30_000);
              return probeEnvironment();
            },
          }),
        }
      );
      expect(timers.started.map(timer => timer.ms)).toEqual([5_000, 5_000]);
    });

    it('records a timeout the shared deadline cut short as a skip that leaves the counters alone', async () => {
      const { result } = await hung({ probeBudgetMs: 300 });

      expect(result).toMatchObject({ ran: true, probesRun: 2 });
      if (result.ran) expect(result.warnings).toContain('probe_skipped:web-app.check:budget');
      expect(await StatusProbeResult.countDocuments({ probeKey: 'web-app.check' })).toBe(0);
      expect(await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
        state: 'operational',
        fails: 0,
      });
    });

    it('does not turn a component red or draft an incident for a truncated timeout in a one-strike manual run', async () => {
      outcomes['web-app'] = 'hang';
      const timers = fakeTimers();
      const pending = run({ trigger: 'manual', probeBudgetMs: 300 }, { startTimer: timers.startTimer });
      await vi.waitFor(() => expect(timers.started).toHaveLength(1));
      timers.fireLive();

      expect(await pending).toMatchObject({ ran: true, impairmentCount: 0, autoDraftIncidentId: null });
      expect(await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
        state: 'operational',
      });
      expect(await StatusIncident.countDocuments({ source: 'auto_draft' })).toBe(0);
      expect((await storedFile('summary.json'))?.components[0].state).not.toBe('major_outage');
    });

    it('still fails a probe that used its whole own cap, and a one-strike manual run drafts it', async () => {
      outcomes['web-app'] = 'hang';
      const timers = fakeTimers();
      const pending = run({ trigger: 'manual' }, { startTimer: timers.startTimer });
      await vi.waitFor(() => expect(timers.started).toHaveLength(1));
      timers.fireLive();

      const result = await pending;
      expect(timers.started[0].ms).toBe(10_000);
      expect(result).toMatchObject({ ran: true, impairmentCount: 1 });
      expect(await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
        state: 'major_outage',
      });
      expect(await StatusIncident.countDocuments({ source: 'auto_draft' })).toBe(1);
    });

    it('starts no probe and records nothing for it once the deadline has passed', async () => {
      const timers = fakeTimers();
      const result = await run(
        { probeBudgetMs: 1_000 },
        {
          startTimer: timers.startTimer,
          environment: environment({
            probes: () => {
              advance(2_000);
              return probeEnvironment();
            },
          }),
        }
      );

      expect(result).toMatchObject({ ran: true, probesRun: 0 });
      if (result.ran) expect(result.warnings).toContain('probe_not_run:web-app.check:budget_exhausted');
      expect(timers.started).toHaveLength(0);
      expect(await StatusProbeState.countDocuments()).toBe(0);
    });
  });

  it('turns a probe that throws before returning a promise, or returns no result, into its own failed result', async () => {
    const throwing: StatusProbe = {
      ...probeFor('files'),
      run: (() => {
        throw new TypeError('not a promise');
      }) as unknown as StatusProbe['run'],
    };
    const empty: StatusProbe = { ...probeFor('cache'), run: (() => undefined) as unknown as StatusProbe['run'] };
    const base = catalogOf(['web-app', 'files', 'cache']);
    const timers = fakeTimers();

    const result = await run(
      {},
      { catalog: { ...base, probes: [base.probes[0], throwing, empty] }, startTimer: timers.startTimer }
    );

    expect(result).toMatchObject({ ran: true, probesRun: 3, published: true });
    expect(await StatusProbeResult.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({ outcome: 'ok' });
    expect(await StatusProbeResult.findOne({ probeKey: 'files.check' }).lean()).toMatchObject({
      outcome: 'fail',
      errorClass: 'TypeError',
    });
    expect(await StatusProbeResult.findOne({ probeKey: 'cache.check' }).lean()).toMatchObject({
      outcome: 'fail',
      errorClass: 'invalid_result',
    });
    expect(timers.started).toHaveLength(3);
    expect(timers.started.every(timer => timer.cancelled)).toBe(true);
  });

  it('applies the scheduled thresholds in scheduled mode and one-strike in manual mode', async () => {
    outcomes['web-app'] = 'fail';
    const slow = catalogOf(['web-app'], { hysteresis: { fail: 3, recover: 5 } });

    await run({}, { catalog: slow, tickMode: 'scheduled' });
    expect(await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
      state: 'operational',
      fails: 1,
    });

    await StatusProbeState.deleteMany({});
    advance(120_000);
    await run({}, { catalog: slow, tickMode: 'manual' });
    expect(await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
      state: 'major_outage',
    });
  });

  it('only runs probes that are due', async () => {
    const first = await run();
    advance(20_000);
    const second = await run();
    advance(40_000);
    const third = await run();

    expect(first).toMatchObject({ probesRun: 1 });
    expect(second).toMatchObject({ probesRun: 0 });
    expect(third).toMatchObject({ probesRun: 1 });
  });

  it('keeps the latest integration row and the offline notice on the probe state', async () => {
    const integration: StatusProbe = {
      key: 'integration.slack',
      componentKey: 'web-app',
      tier: 'admin',
      intervalSec: 60,
      hysteresis: { fail: 1, recover: 1 },
      failImpact: 'partial',
      run: async ctx =>
        ({ outcome: 'ok', rowId: ctx.integrationHealth.lastSeenRowId('slack') ?? 'row-1' }) as ProbeResult,
    };
    const server: StatusProbe = {
      key: 'server.status',
      componentKey: 'web-app',
      tier: 'public',
      intervalSec: 60,
      hysteresis: { fail: 1, recover: 1 },
      failImpact: 'major',
      run: async () => ({ outcome: 'ok', pageNotice: 'offline' }) as ProbeResult,
    };
    const catalog = { ...catalogOf(['web-app']), probes: [integration, server] };

    await run({}, { catalog });
    expect(await StatusProbeState.findOne({ probeKey: 'integration.slack' }).lean()).toMatchObject({
      lastRowId: 'row-1',
    });
    expect(await StatusProbeState.findOne({ probeKey: 'server.status' }).lean()).toMatchObject({
      pageNotice: 'offline',
    });
    expect((await storedFile('summary.json'))?.overall.notice).toBe('offline');
  });
});

describe('stored run times', () => {
  const newer = new Date(T0.getTime() + 600_000);

  it('leaves a probe state alone when a newer result is already stored and never moves lastFinishedAt back', async () => {
    await run();
    await StatusProbeState.collection.updateOne(
      { probeKey: 'web-app.check' },
      { $set: { lastResultAt: newer, state: 'operational', fails: 0 } }
    );
    await StatusRunState.collection.updateOne(
      { _id: STATUS_RUN_STATE_ID as never },
      { $set: { lastFinishedAt: newer } }
    );
    outcomes['web-app'] = 'fail';

    advance(60_000);
    await run();

    expect(await StatusProbeState.findOne({ probeKey: 'web-app.check' }).lean()).toMatchObject({
      lastResultAt: newer,
      state: 'operational',
      fails: 0,
    });
    expect((await runState())?.lastFinishedAt).toEqual(newer);
  });

  it('never moves probesAsOf or its trigger back when a newer probe run already stored them', async () => {
    await run();
    await StatusRunState.collection.updateOne(
      { _id: STATUS_RUN_STATE_ID as never },
      { $set: { probesAsOf: newer, lastTrigger: 'manual' } }
    );

    advance(60_000);
    await run();

    const state = await runState();
    expect(state?.probesAsOf).toEqual(newer);
    expect(state?.lastTrigger).toBe('manual');
  });

  it('moves probesAsOf and the trigger only when a probe was evaluated', async () => {
    let skip = false;
    const probe: StatusProbe = {
      ...probeFor('web-app'),
      run: async () => (skip ? { outcome: 'skipped' } : { outcome: 'ok' }),
    };
    const catalog = { ...catalogOf(['web-app']), probes: [probe] };

    await run({}, { catalog });
    expect((await runState())?.probesAsOf).toEqual(T0);

    advance(20_000);
    expect(await run({ trigger: 'manual' }, { catalog })).toMatchObject({ ran: true, probesRun: 0 });
    let state = await runState();
    expect(state?.probesAsOf).toEqual(T0);
    expect(state?.lastTrigger).toBe('scheduled');

    skip = true;
    advance(61_000);
    expect(await run({ trigger: 'manual' }, { catalog })).toMatchObject({ ran: true, probesRun: 1 });
    state = await runState();
    expect(state?.probesAsOf).toEqual(T0);
    expect(state?.lastTrigger).toBe('scheduled');

    skip = false;
    advance(61_000);
    await run({}, { catalog });
    state = await runState();
    expect(state?.probesAsOf).toEqual(now);
    expect(state?.lastTrigger).toBe('scheduled');
  });
});

describe('stored probe details', () => {
  const server = (verdict: () => Promise<ProbeResult>): StatusProbe => ({
    key: 'server.status',
    componentKey: 'web-app',
    tier: 'public',
    intervalSec: 60,
    hysteresis: { fail: 1, recover: 1 },
    failImpact: 'major',
    run: verdict,
  });
  const integration = (verdict: () => Promise<ProbeResult>): StatusProbe => ({
    key: 'integration.slack',
    componentKey: 'web-app',
    tier: 'admin',
    intervalSec: 60,
    hysteresis: { fail: 1, recover: 1 },
    failImpact: 'partial',
    run: verdict,
  });
  const catalogWith = (probes: StatusProbe[]) => ({ ...catalogOf(['web-app']), probes });
  const stored = async (key: string) => StatusProbeState.findOne({ probeKey: key }).lean();

  it('keeps the page notice and row id when the probes are skipped, time out or fail, and clears the notice only on a real answer', async () => {
    let answer: 'offline' | 'skipped' | 'hang' | 'live' = 'offline';
    const verdict = async (): Promise<ProbeResult> => {
      if (answer === 'hang') return new Promise<ProbeResult>(() => undefined);
      if (answer === 'skipped') return { outcome: 'skipped' };
      if (answer === 'live') return { outcome: 'ok' };
      return { outcome: 'ok', pageNotice: 'offline', rowId: 'row-1' } as ProbeResult;
    };
    const catalog = catalogWith([server(verdict), integration(verdict)]);

    await run({}, { catalog });
    expect(await stored('server.status')).toMatchObject({ pageNotice: 'offline' });
    expect(await stored('integration.slack')).toMatchObject({ lastRowId: 'row-1' });

    answer = 'skipped';
    advance(60_000);
    await run({}, { catalog });

    answer = 'hang';
    advance(60_000);
    const timers = fakeTimers();
    const pending = run({}, { catalog, startTimer: timers.startTimer });
    await vi.waitFor(() => expect(timers.started).toHaveLength(2));
    timers.fireLive();
    await pending;
    expect(await StatusProbeResult.countDocuments({ errorClass: 'timeout' })).toBe(2);
    expect(await stored('server.status')).toMatchObject({ pageNotice: 'offline' });
    expect(await stored('integration.slack')).toMatchObject({ lastRowId: 'row-1' });

    answer = 'live';
    advance(60_000);
    await run({}, { catalog });
    expect((await stored('server.status'))?.pageNotice).toBeUndefined();
    expect(await stored('integration.slack')).toMatchObject({ lastRowId: 'row-1' });
  });
});

describe('catalog', () => {
  it('skips a row the database refuses for a duplicate slug, warns, and carries on with the tick', async () => {
    await StatusComponent.collection.createIndex({ publicSlug: 1 }, { unique: true });
    await StatusComponent.collection.insertOne({
      ...definition('legacy', { publicSlug: 'files' }),
      createdAt: T0,
      updatedAt: T0,
    });

    const result = await run({}, { catalog: catalogOf(['web-app', 'files']) });

    expect(result).toMatchObject({ ran: true, published: true, probesRun: 2 });
    if (result.ran) expect(result.warnings).toContain('catalog_sync_duplicate_key:files');
    expect(await StatusComponent.findOne({ key: 'web-app' }).lean()).not.toBeNull();
    expect(await StatusComponent.findOne({ key: 'files' }).lean()).toBeNull();
    expect((await runState())?.probeWarnings).toContain('catalog_sync_duplicate_key:files');
  });

  it('inserts components with timestamps and leaves admin edits alone', async () => {
    await run();
    const created = await StatusComponent.findOne({ key: 'web-app' }).lean();
    expect(created?.createdAt).toBeInstanceOf(Date);

    await StatusComponent.updateOne({ key: 'web-app' }, { $set: { name: 'Renamed by an admin', visibility: 'admin' } });
    advance(60_000);
    await run(
      {},
      { catalog: catalogOf(['web-app'], { components: [definition('web-app', { name: 'Catalog name' })] }) }
    );

    expect(await StatusComponent.findOne({ key: 'web-app' }).lean()).toMatchObject({
      name: 'Renamed by an admin',
      visibility: 'admin',
    });
  });

  it('retires a component the catalog no longer derives and restores it when it returns', async () => {
    await run({}, { catalog: catalogOf(['web-app', 'files']) });
    advance(60_000);
    await run({}, { catalog: catalogOf(['web-app']) });
    expect((await StatusComponent.findOne({ key: 'files' }).lean())?.retiredAt).toEqual(now);

    advance(60_000);
    await run({}, { catalog: catalogOf(['web-app', 'files']) });
    expect((await StatusComponent.findOne({ key: 'files' }).lean())?.retiredAt).toBeUndefined();
  });
});

describe('intervals and rollups', () => {
  it('records the raw automatic state even while a pin shows something else', async () => {
    await StatusOverride.create({
      componentKey: 'web-app',
      kind: 'pin',
      state: 'operational',
      from: new Date(T0.getTime() - 3_600_000),
      to: new Date(T0.getTime() + 86_400_000),
      reason: 'planned',
      actorId: 'admin-1',
    });
    outcomes['web-app'] = 'fail';

    await run();

    const rows = await StatusComponentInterval.find({ componentKey: 'web-app' }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('major_outage');
    const web = (await storedFile('summary.json'))?.components[0];
    expect(web?.state).toBe('operational');
  });

  it('claims dirty days before recomputing and settles the ones that recomputed', async () => {
    await run({}, { catalog: catalogOf(['web-app']) });
    await StatusComponent.collection.updateMany({}, { $set: { createdAt: new Date('2026-01-01T00:00:00Z') } });
    await StatusRunState.updateOne(
      { _id: STATUS_RUN_STATE_ID },
      { $set: { dirtyDays: ['2026-03-08', '2026-03-07:claimed'] } }
    );

    advance(60_000);
    const capped = await run({ maxRollupDays: 0 });
    expect(capped).toMatchObject({ rollupsRecomputed: 0 });
    expect((await runState())?.dirtyDays).toEqual(expect.arrayContaining(['2026-03-08', '2026-03-07:claimed']));

    advance(60_000);
    const full = await run();
    expect(full).toMatchObject({ ran: true });
    if (full.ran) expect(full.rollupsRecomputed).toBeGreaterThan(0);
    expect((await runState())?.dirtyDays).toEqual([]);
    expect(await StatusDailyRollup.countDocuments({ componentKey: 'web-app', day: '2026-03-10' })).toBe(1);
  });

  it('marks the days since the previous tick on the first tick of a new day', async () => {
    await run();
    await StatusRunState.updateOne(
      { _id: STATUS_RUN_STATE_ID },
      { $set: { lastStartedAt: new Date('2026-03-07T10:00:00Z') } }
    );

    advance(60_000);
    await run({ maxRollupDays: 0 });

    expect((await runState())?.dirtyDays).toEqual(expect.arrayContaining(['2026-03-07', '2026-03-08', '2026-03-09']));
  });
});

describe('early failures', () => {
  class ProbesDown extends Error {
    name = 'ProbesDown';
  }

  it('keeps yesterday dirty when the first tick of a day dies in the probe phase', async () => {
    await run();
    advance(13 * 3_600_000);
    expect(iso(now)).toBe('2026-03-11T01:00:00Z');

    await expect(
      run(
        {},
        {
          environment: environment({
            probes: () => {
              throw new ProbesDown('probes down');
            },
          }),
        }
      )
    ).rejects.toThrow('probes down');

    const state = await runState();
    expect(state?.dirtyDays).toEqual(['2026-03-10']);
    expect(state?.lastError).toBe('ProbesDown');
    expect(state?.probeLease.until).toEqual(EPOCH);
  });

  it('releases the lease and records the error class when the catalog cannot be derived', async () => {
    await expect(
      run(
        {},
        {
          catalog: undefined,
          environment: environment({
            deriveContext: async () => {
              throw new ProbesDown('derive failed');
            },
          }),
        }
      )
    ).rejects.toThrow('derive failed');

    const state = await runState();
    expect(state?.probeLease.until).toEqual(EPOCH);
    expect(state?.lastError).toBe('ProbesDown');
    expect(await run()).toMatchObject({ ran: true });
  });
});

describe('concurrent runs', () => {
  const failing = () => {
    outcomes['web-app'] = 'gated';
  };
  const drafts = () => StatusIncident.countDocuments({ source: 'auto_draft' });

  it('lets exactly one of two ticks run the probe phase and leaves one draft', async () => {
    failing();
    const first = run({}, { ownerId: 'tick-a' });
    await vi.waitFor(async () => expect((await runState())?.probeLease.owner).toBe('tick-a'));

    expect(await run({}, { ownerId: 'tick-b' })).toEqual({ ran: false, reason: 'busy' });
    openGate();

    expect(await first).toMatchObject({ ran: true, probesRun: 1 });
    expect(await drafts()).toBe(1);
    expect(await StatusProbeResult.countDocuments()).toBe(1);
  });

  it('creates no draft when the probe lease was taken over before the draft step', async () => {
    const takeover: StatusProbe = {
      ...probeFor('web-app'),
      async run() {
        await StatusRunState.updateOne(
          { _id: STATUS_RUN_STATE_ID },
          { $set: { probeLease: { owner: 'tick-b', until: new Date(now.getTime() + 55_000) } } },
          { runValidators: true }
        );
        return { outcome: 'fail', errorClass: 'http_500' };
      },
    };

    const result = await run({}, { catalog: { ...catalogOf(['web-app']), probes: [takeover] } });

    expect(result).toMatchObject({ ran: true, autoDraftIncidentId: null });
    expect(await drafts()).toBe(0);
    expect((await runState())?.probeLease.owner).toBe('tick-b');
  });

  it('keeps seq strictly increasing when an admin publish races a tick, and the summary holds the highest', async () => {
    const tick = recordingPublisher();
    const admin = recordingPublisher();
    const realSleep = () => new Promise<void>(resolve => setTimeout(resolve, 5));

    const [ticked, published] = await Promise.all([
      run({}, { publishers: [createMongoPublisher(), tick.publisher] }),
      publishNow({
        runtime: {
          clock,
          publishers: [createMongoPublisher(), admin.publisher],
          page: PAGE,
          probes: catalogOf(['web-app']).probes,
        },
        ownerId: () => 'admin-publish',
        sleep: realSleep,
        waitMs: 30_000,
        pollMs: 5,
      }),
    ]);

    expect(ticked).toMatchObject({ ran: true, published: true });
    expect(published).toEqual({ published: true });
    const seqs = [tick.contexts[0].seq, admin.contexts[0].seq];
    expect([...seqs].sort()).toEqual([1, 2]);
    expect((await storedFile('summary.json'))?.seq).toBe(2);
    expect((await runState())?.seq).toBe(2);
  });
});

describe('auto-drafts', () => {
  const failing = () => {
    outcomes['web-app'] = 'fail';
    outcomes.files = 'fail';
  };
  const catalog = () => catalogOf(['web-app', 'files']);

  it('creates one draft for every newly impaired component and never publishes it', async () => {
    failing();
    const { emitted, sink } = metricSink();

    const first = await run({}, { catalog: catalog(), metrics: sink });
    advance(60_000);
    const second = await run({}, { catalog: catalog(), metrics: sink });

    expect(first).toMatchObject({ impairmentCount: 2 });
    if (first.ran) expect(first.autoDraftIncidentId).not.toBeNull();
    if (second.ran) expect(second.autoDraftIncidentId).toBeNull();
    const drafts = await StatusIncident.find({ source: 'auto_draft' }).lean();
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ published: false, kind: 'incident', status: 'investigating' });
    expect(drafts[0].components.map(c => c.componentKey).sort()).toEqual(['files', 'web-app']);
    expect(drafts[0].title).toContain('Investigating');

    expect((await storedFile('incidents.json'))?.incidents).toEqual([]);
    expect(await storedFile(`incidents/${drafts[0].publicId}.json`)).toBeNull();
    const counts = emitted.filter(d => d.name === 'UnacknowledgedImpairments').map(d => d.value);
    expect(counts).toEqual([2, 2]);
  });

  it('alarm metric values', async () => {
    failing();
    const { emitted, sink } = metricSink();
    const counts = () => emitted.filter(datum => datum.name === 'UnacknowledgedImpairments').map(datum => datum.value);

    await run({}, { catalog: catalog(), metrics: sink });
    expect(counts()).toEqual([2]);

    await StatusIncident.create(
      incident({
        components: [
          { componentKey: 'web-app', impact: 'major_outage' },
          { componentKey: 'files', impact: 'major_outage' },
        ],
      })
    );
    advance(60_000);
    await run({}, { catalog: catalog(), metrics: sink });
    expect(counts()).toEqual([2, 0]);
  });

  it('does not count an unpublished admin draft as coverage', async () => {
    await StatusIncident.create(incident({ publicId: 'admindraft', published: false, source: 'admin' }));
    outcomes['web-app'] = 'fail';

    const result = await run({}, { catalog: catalog() });

    expect(result).toMatchObject({ ran: true, impairmentCount: 1 });
    expect(await StatusIncident.countDocuments({ source: 'auto_draft' })).toBe(1);
  });

  it('keeps a single recovered or impaired note on the draft however often it flaps', async () => {
    const flaps = async () => {
      const draft = await StatusIncident.findOne({ source: 'auto_draft' }).lean();
      return (draft?.internalNotes ?? []).filter(
        note => note.body.startsWith('auto_draft.') && !note.body.includes('ping')
      );
    };
    outcomes['web-app'] = 'fail';
    await run({}, { catalog: catalog() });
    for (let round = 0; round < 3; round++) {
      outcomes['web-app'] = 'ok';
      advance(60_000);
      await run({}, { catalog: catalog() });
      expect(await flaps()).toHaveLength(1);
      expect((await flaps())[0].body).toBe('auto_draft.recovered');
      outcomes['web-app'] = 'fail';
      advance(60_000);
      await run({}, { catalog: catalog() });
      expect(await flaps()).toHaveLength(1);
      expect((await flaps())[0].body).toBe('auto_draft.impaired');
    }
  });

  it('retries a created ping that failed until it lands, then re-pings at ten and twenty minutes and stops', async () => {
    failing();
    const notifications: AutoDraftNotification[] = [];
    let slackUp = false;
    const notify = async (notification: AutoDraftNotification) => {
      notifications.push(notification);
      if (!slackUp) throw new Error('slack unavailable');
    };
    const deps = { catalog: catalog(), notify, siteConfigured: true };

    await run({}, deps);
    advance(60_000);
    await run({}, deps);
    slackUp = true;
    advance(60_000);
    await run({}, deps);
    advance(60_000);
    await run({}, deps);
    expect(notifications.map(n => n.kind)).toEqual(['created', 'created', 'created']);

    advance(10 * 60_000);
    await run({}, deps);
    advance(10 * 60_000);
    await run({}, deps);
    advance(10 * 60_000);
    await run({}, deps);

    expect(notifications.map(n => n.kind)).toEqual(['created', 'created', 'created', 'reping', 'reping']);
  });

  it('leaves a pinned component out of the draft', async () => {
    await StatusOverride.create({
      componentKey: 'web-app',
      kind: 'pin',
      state: 'operational',
      from: new Date(T0.getTime() - 3_600_000),
      to: new Date(T0.getTime() + 86_400_000),
      reason: 'planned',
      actorId: 'admin-1',
    });
    outcomes['web-app'] = 'fail';

    const result = await run({}, { catalog: catalog() });
    expect(result).toMatchObject({ autoDraftIncidentId: null, impairmentCount: 0 });
    expect(await StatusIncident.countDocuments({ source: 'auto_draft' })).toBe(0);
  });

  it('pings Slack on creation and again at ten and twenty minutes where a status site is configured', async () => {
    failing();
    const notifications: AutoDraftNotification[] = [];
    const notify = async (notification: AutoDraftNotification) => {
      notifications.push(notification);
    };
    const deps = { catalog: catalog(), notify, siteConfigured: true };

    await run({}, deps);
    advance(10 * 60_000);
    await run({}, deps);
    advance(10 * 60_000);
    await run({}, deps);
    advance(10 * 60_000);
    await run({}, deps);

    expect(notifications.map(n => [n.kind, n.minutesOpen])).toEqual([
      ['created', 0],
      ['reping', 10],
      ['reping', 20],
    ]);
  });

  it('skips the Slack ping where no status site is configured but still drafts', async () => {
    failing();
    const notify = vi.fn(async () => undefined);

    await run({}, { catalog: catalog(), notify, siteConfigured: false });

    expect(notify).not.toHaveBeenCalled();
    expect(await StatusIncident.countDocuments({ source: 'auto_draft' })).toBe(1);
  });

  it('discards an unpublished draft an hour after recovery', async () => {
    failing();
    await run({}, { catalog: catalog() });
    delete outcomes['web-app'];
    delete outcomes.files;

    advance(60_000);
    await run({}, { catalog: catalog() });
    expect((await StatusIncident.findOne({ source: 'auto_draft' }).lean())?.retracted).toBeUndefined();

    advance(61 * 60_000);
    await run({}, { catalog: catalog() });
    const draft = await StatusIncident.findOne({ source: 'auto_draft' }).lean();
    expect(draft?.retracted).toMatchObject({ by: 'system' });
  });

  it('leaves a draft an admin has edited for them to publish or retract', async () => {
    failing();
    await run({}, { catalog: catalog() });
    delete outcomes['web-app'];
    delete outcomes.files;
    advance(60_000);
    await run({}, { catalog: catalog() });
    await StatusIncident.updateOne({ source: 'auto_draft' }, { $set: { title: 'Edited' }, $inc: { version: 1 } });

    advance(61 * 60_000);
    await run({}, { catalog: catalog() });
    const draft = await StatusIncident.findOne({ source: 'auto_draft' }).lean();
    expect(draft).toMatchObject({ title: 'Edited', version: 2 });
    expect(draft?.retracted).toBeUndefined();
  });
});

describe('maintenance messages', () => {
  const maintenance = (overrides: Record<string, unknown> = {}) =>
    incident({
      publicId: 'maint00001',
      kind: 'maintenance',
      status: 'scheduled',
      title: 'Scheduled maintenance',
      scheduledStartAt: new Date(T0.getTime() - 30_000),
      scheduledEndAt: new Date(T0.getTime() + 3_600_000),
      plannedMessages: { start: 'Maintenance has started.', end: 'Maintenance is complete.' },
      updates: [],
      ...overrides,
    });

  it('posts the start message once at the edge', async () => {
    await StatusIncident.create(maintenance());

    await run();
    advance(60_000);
    await run();

    const doc = await StatusIncident.findOne({ publicId: 'maint00001' }).lean();
    expect(doc?.updates.map(u => u.updateId)).toEqual(['u_maintenance_start']);
    expect(doc?.updates[0]).toMatchObject({ status: 'scheduled', authorId: 'system' });
  });

  it('posts an edge that fell between two scheduled runs 70 seconds apart', async () => {
    await StatusIncident.create(maintenance({ scheduledStartAt: new Date(T0.getTime() + 5_000) }));

    await run();
    advance(70_000);
    await run();
    advance(60_000);
    await run();

    const doc = await StatusIncident.findOne({ publicId: 'maint00001' }).lean();
    expect(doc?.updates.map(u => u.updateId)).toEqual(['u_maintenance_start']);
  });

  it('keeps the 60 second rule for manual runs and reports the older edge to admins', async () => {
    await StatusIncident.create(maintenance({ scheduledStartAt: new Date(T0.getTime() + 5_000) }));

    await run({ trigger: 'manual', actorId: 'admin-1' });
    advance(70_000);
    await run({ trigger: 'manual', actorId: 'admin-1' });

    const doc = await StatusIncident.findOne({ publicId: 'maint00001' }).lean();
    expect(doc?.updates).toEqual([]);
    expect((await runState())?.probeWarnings).toContain('maintenance_message_not_posted:maint00001:start');
  });

  it('posts every edge after the previous run once, and reports one at or before it', async () => {
    await StatusIncident.create(
      maintenance({
        scheduledStartAt: new Date(T0.getTime() - 3_600_000),
        scheduledEndAt: new Date(T0.getTime() - 120_000),
      })
    );
    const since = new Date(T0.getTime() - 300_000);

    const first = await runMaintenanceMessages(now, { since });
    const again = await runMaintenanceMessages(now, { since });

    expect(first).toEqual({ posted: 1, warnings: ['maintenance_message_not_posted:maint00001:start'] });
    expect(again.posted).toBe(0);
    const doc = await StatusIncident.findOne({ publicId: 'maint00001' }).lean();
    expect(doc?.updates.map(u => u.updateId)).toEqual(['u_maintenance_end']);
    expect(doc?.status).toBe('completed');
  });

  it('posts an edge that fell between a good run and one that failed before the maintenance step', async () => {
    await StatusIncident.create(maintenance({ scheduledStartAt: new Date(T0.getTime() + 30_000) }));

    await run();
    advance(70_000);
    await expect(
      run(
        {},
        {
          environment: environment({
            probes: () => {
              throw new Error('probes down');
            },
          }),
        }
      )
    ).rejects.toThrow('probes down');
    expect((await runState())?.maintenanceCheckedAt).toEqual(T0);

    advance(70_000);
    await run();

    const doc = await StatusIncident.findOne({ publicId: 'maint00001' }).lean();
    expect(doc?.updates.map(u => u.updateId)).toEqual(['u_maintenance_start']);
    expect((await runState())?.maintenanceCheckedAt).toEqual(now);
  });

  it('warns instead of posting when the incident updates are at their cap', async () => {
    await StatusIncident.collection.insertOne({
      publicId: 'maintcap01',
      kind: 'maintenance',
      published: true,
      status: 'scheduled',
      plannedMessages: { start: 'Maintenance has started.' },
      scheduledStartAt: new Date(T0.getTime() - 30_000),
      scheduledEndAt: new Date(T0.getTime() + 3_600_000),
      updates: Array.from({ length: MAX_INCIDENT_UPDATES }, (_, index) => ({
        updateId: `u_${index}`,
        at: T0,
        status: 'scheduled',
        body: 'Note.',
        authorId: 'admin-1',
        editHistory: [],
      })),
    });

    const result = await runMaintenanceMessages(now, { since: new Date(T0.getTime() - 60_000) });

    expect(result).toEqual({ posted: 0, warnings: ['maintenance_message_updates_at_cap:maintcap01:start'] });
  });

  it('reports an edge that passed before the tick instead of posting it', async () => {
    await StatusIncident.create(maintenance({ scheduledStartAt: new Date(T0.getTime() - 10 * 60_000) }));

    const result = await runMaintenanceMessages(now);

    expect(result).toEqual({ posted: 0, warnings: ['maintenance_message_not_posted:maint00001:start'] });
    expect((await StatusIncident.findOne({ publicId: 'maint00001' }).lean())?.updates).toEqual([]);
  });
});

describe('ecosystem rows', () => {
  const createProduct = (overrides: Record<string, unknown> = {}) =>
    StatusProduct.create({
      key: 'example-app',
      publicSlug: 'example-app',
      name: 'Example App',
      order: 1,
      lifecycle: 'published',
      hosting: 'hub',
      monitoring: 'derived',
      dependsOn: ['web-app'],
      sites: [],
      createdBy: 'admin-1',
      ...overrides,
    });
  const productState = async () =>
    (await storedFile('ecosystem/products/example-app.json')) as unknown as { product: { state: string } } | null;
  const openInterval = () => StatusComponentInterval.findOne({ componentKey: 'product:example-app', to: null }).lean();

  it('turns a derived row major when a dependency probe fails and records it in history', async () => {
    await createProduct();
    outcomes['web-app'] = 'fail';

    await run();

    expect((await productState())?.product.state).toBe('major_outage');
    expect((await openInterval())?.state).toBe('major_outage');
  });

  it('stamps the hub summary staleness thresholds on the published product file and index', async () => {
    await createProduct();

    await run();

    const summary = (await storedFile('summary.json')) as unknown as Record<string, unknown>;
    const thresholds = {
      staleAfterSeconds: summary.staleAfterSeconds,
      hardStaleAfterSeconds: summary.hardStaleAfterSeconds,
    };
    expect(thresholds.staleAfterSeconds).toEqual(expect.any(Number));
    expect(thresholds.hardStaleAfterSeconds).toEqual(expect.any(Number));
    expect(await storedFile('ecosystem/products/example-app.json')).toMatchObject(thresholds);
    expect(await storedFile('ecosystem/index.json')).toMatchObject(thresholds);
  });

  it('shows a pin on a dependency but keeps history operational', async () => {
    await createProduct();
    await StatusOverride.create({
      componentKey: 'web-app',
      kind: 'pin',
      state: 'major_outage',
      from: new Date(T0.getTime() - 3_600_000),
      to: new Date(T0.getTime() + 86_400_000),
      reason: 'planned',
      actorId: 'admin-1',
    });

    await run();

    expect((await productState())?.product.state).toBe('major_outage');
    expect((await openInterval())?.state).toBe('operational');
  });

  it('lists a published product in the index while the hub summary ignores it', async () => {
    await createProduct({ hosting: 'external', monitoring: 'manual', dependsOn: [] });
    await createProduct({ key: 'draft-app', publicSlug: 'draft-app', lifecycle: 'pending' });

    await run();

    const index = (await storedFile('ecosystem/index.json')) as unknown as { products: { slug: string }[] };
    expect(index.products.map(row => row.slug)).toEqual(['example-app']);
    const summary = await storedFile('summary.json');
    expect(summary?.components.map(row => row.slug)).toEqual(['web-app']);
    expect(JSON.stringify(summary)).not.toContain('example-app');
    expect(await StatusComponentInterval.countDocuments({ componentKey: /^product:/ })).toBe(0);
  });

  it('removes the summary of a product that is no longer published', async () => {
    await createProduct();
    await run();
    expect(await productState()).not.toBeNull();

    await StatusProduct.updateOne({ key: 'example-app' }, { $set: { lifecycle: 'pending' } });
    advance(60_000);
    await run();

    expect(await productState()).toBeNull();
  });
  describe('durable ecosystem deletion recovery', () => {
    const productKey = 'ecosystem/products/example-app.json';
    const objectKey = `data/v1/${productKey}`;
    const newerKey = 'ecosystem/products/newer-app.json';
    type ObjectCommand = { constructor: { name: string }; input: { Key?: unknown; Body?: unknown } };
    type DeleteFailure = 'before-effect' | 'after-effect' | null;

    const publishers = () => [
      createMongoPublisher(),
      createS3Publisher({ bucket: 'sentinel-bucket', region: 'test-region-1', state: createMongoSyncState() }),
    ];
    const journalUpdate = (update: unknown, operator: '$set' | '$pull'): boolean => {
      if (typeof update !== 'object' || update === null || Array.isArray(update)) return false;
      const fields: unknown = Reflect.get(update, operator);
      return typeof fields === 'object' && fields !== null && Object.hasOwn(fields, 'pendingEcosystemDeleteKeys');
    };
    const objectStore = () => {
      const objects = new Map<string, string>();
      const failure = new Error('product delete unavailable');
      let nextDeleteFailure: DeleteFailure = null;
      s3Send.mockImplementation(async (command: ObjectCommand) => {
        const key = String(command.input.Key);
        if (command.constructor.name === 'PutObjectCommand') {
          if (typeof command.input.Body !== 'string') throw new Error('fixture expected a serialized string');
          objects.set(key, command.input.Body);
        } else if (command.constructor.name === 'DeleteObjectCommand') {
          const mode = key === objectKey ? nextDeleteFailure : null;
          if (mode) nextDeleteFailure = null;
          if (mode === 'before-effect') throw failure;
          objects.delete(key);
          if (mode === 'after-effect') throw failure;
        }
        return {};
      });
      return { objects, failure, failNextDelete: (mode: Exclude<DeleteFailure, null>) => (nextDeleteFailure = mode) };
    };
    const deletedKeys = () =>
      s3Send.mock.calls
        .filter(([command]) => command.constructor.name === 'DeleteObjectCommand')
        .map(([command]) => String(command.input.Key));
    const putKeys = () =>
      s3Send.mock.calls
        .filter(([command]) => command.constructor.name === 'PutObjectCommand')
        .map(([command]) => String(command.input.Key));
    const unpublish = async () => {
      await StatusProduct.updateOne(
        { key: 'example-app' },
        { $set: { lifecycle: 'pending' } },
        { runValidators: true }
      );
      advance(60_000);
      s3Send.mockClear();
    };
    const publishedFixture = async () => {
      const store = objectStore();
      await createProduct();
      await run({}, { publishers: publishers() });
      expect(store.objects.has(objectKey)).toBe(true);
      return store;
    };
    const pendingFixture = async () => {
      const store = await publishedFixture();
      await unpublish();
      store.failNextDelete('before-effect');
      await expect(run({}, { publishers: publishers() })).rejects.toBe(store.failure);
      expect(await productState()).toBeNull();
      return store;
    };

    beforeEach(() => {
      s3Send.mockReset();
      s3Send.mockResolvedValue({});
    });

    it.each(['before-effect', 'after-effect'] as const)(
      'retries a removed product after Mongo deletion and a failed S3 delete %s',
      async mode => {
        const store = await publishedFixture();
        await unpublish();
        store.failNextDelete(mode);
        await expect(run({}, { publishers: publishers() })).rejects.toBe(store.failure);
        expect(await productState()).toBeNull();
        const pendingAfterFailure = (await runState())?.pendingEcosystemDeleteKeys;

        // Fresh publisher instances rule out an in-memory retry cache. Assert the public effect
        // BEFORE the new-field assertion so the original implementation fails on the actual bug.
        s3Send.mockClear();
        advance(60_000);
        await run({}, { publishers: publishers() });
        expect(deletedKeys()).toContain(objectKey);
        expect(store.objects.has(objectKey)).toBe(false);
        expect(pendingAfterFailure).toContain(productKey);
        expect((await runState())?.pendingEcosystemDeleteKeys ?? []).toEqual([]);
      }
    );

    it('writes product feeds to the bucket only, and deletes them with the product', async () => {
      const feedKeys = ['data/v1/ecosystem/products/example-app.atom', 'data/v1/ecosystem/products/example-app.rss'];
      const store = await publishedFixture();
      expect(putKeys()).toEqual(expect.arrayContaining(feedKeys));
      expect(store.objects.get(feedKeys[0])).toContain('<title>Example App status</title>');
      expect(await storedFile('ecosystem/products/example-app.atom')).toBeNull();

      await unpublish();
      await run({}, { publishers: publishers() });
      expect(deletedKeys()).toEqual(expect.arrayContaining([objectKey, ...feedKeys]));
      for (const key of feedKeys) expect(store.objects.has(key)).toBe(false);
    });

    it('cancels old deletion intent when the same slug is published again', async () => {
      const store = await pendingFixture();
      await StatusProduct.updateOne(
        { key: 'example-app' },
        { $set: { lifecycle: 'published', name: 'Republished App' } },
        { runValidators: true }
      );
      s3Send.mockClear();
      advance(60_000);
      await run({}, { publishers: publishers() });
      expect(deletedKeys()).not.toContain(objectKey);
      expect(JSON.parse(store.objects.get(objectKey) ?? '{}').product.name).toBe('Republished App');
      expect(await productState()).not.toBeNull();
      expect((await runState())?.pendingEcosystemDeleteKeys ?? []).toEqual([]);
    });

    it('retains pending deletes while the registry read rejects, and still publishes hub files', async () => {
      await pendingFixture();
      const originalFind = StatusProduct.find.bind(StatusProduct);
      const failure = new Error('registry unavailable');
      const find = vi.spyOn(StatusProduct, 'find').mockImplementation((...args) =>
        originalFind(...args).pre(async () => {
          throw failure;
        })
      );
      s3Send.mockClear();
      advance(60_000);
      try {
        // Query execution rejects asynchronously: loadListedProducts().catch still gets a promise.
        await run({}, { publishers: publishers() });
      } finally {
        find.mockRestore();
      }
      expect(deletedKeys()).not.toContain(objectKey);
      expect(putKeys()).toContain('data/v1/summary.json');
      expect(putKeys().some(key => key.startsWith('data/v1/ecosystem/'))).toBe(false);
      expect((await runState())?.pendingEcosystemDeleteKeys).toContain(productKey);
      s3Send.mockClear();
      advance(60_000);
      await run({}, { publishers: publishers() });
      expect(deletedKeys()).toContain(objectKey);
      expect((await runState())?.pendingEcosystemDeleteKeys ?? []).toEqual([]);
    });

    it('does not call any publisher when committing deletion intent fails', async () => {
      const store = await publishedFixture();
      await unpublish();
      const originalUpdate = StatusRunState.updateOne.bind(StatusRunState);
      const failure = new Error('journal staging unavailable');
      const update = vi.spyOn(StatusRunState, 'updateOne').mockImplementation((...args) => {
        const query = originalUpdate(...args);
        const document = query.getUpdate();
        return journalUpdate(document, '$set')
          ? query.pre(async () => {
              throw failure;
            })
          : query;
      });
      try {
        await expect(run({}, { publishers: publishers() })).rejects.toBe(failure);
      } finally {
        update.mockRestore();
      }
      expect(s3Send).not.toHaveBeenCalled();
      expect(await productState()).not.toBeNull();
      expect(store.objects.has(objectKey)).toBe(true);
      advance(60_000);
      await run({}, { publishers: publishers() });
      expect(deletedKeys()).toContain(objectKey);
    });

    it('keeps the journal after a successful delete whose journal acknowledgement fails', async () => {
      const store = await publishedFixture();
      await unpublish();
      const originalUpdate = StatusRunState.updateOne.bind(StatusRunState);
      const failure = new Error('journal acknowledgement unavailable');
      const update = vi.spyOn(StatusRunState, 'updateOne').mockImplementation((...args) => {
        const query = originalUpdate(...args);
        const document = query.getUpdate();
        return journalUpdate(document, '$pull')
          ? query.pre(async () => {
              throw failure;
            })
          : query;
      });
      try {
        await expect(run({}, { publishers: publishers() })).rejects.toBe(failure);
      } finally {
        update.mockRestore();
      }
      expect(store.objects.has(objectKey)).toBe(false);
      expect((await runState())?.pendingEcosystemDeleteKeys).toContain(productKey);
      s3Send.mockClear();
      advance(60_000);
      await run({}, { publishers: publishers() });
      expect(deletedKeys()).toContain(objectKey);
      expect((await runState())?.pendingEcosystemDeleteKeys ?? []).toEqual([]);
    });

    it('cannot stage over the journal of a newer publish sequence', async () => {
      await publishedFixture();
      await unpublish();
      const originalUpdate = StatusRunState.updateOne.bind(StatusRunState);
      let advanced = false;
      const update = vi.spyOn(StatusRunState, 'updateOne').mockImplementation((...args) => {
        const query = originalUpdate(...args);
        const document = query.getUpdate();
        if (!journalUpdate(document, '$set') || advanced) return query;
        advanced = true;
        return query.pre(async () => {
          await originalUpdate(
            { _id: STATUS_RUN_STATE_ID },
            { $inc: { seq: 1 }, $set: { pendingEcosystemDeleteKeys: [newerKey] } }
          );
        });
      });
      try {
        await expect(run({}, { publishers: publishers() })).rejects.toThrow('sequence changed before deletion staging');
      } finally {
        update.mockRestore();
      }
      expect(s3Send).not.toHaveBeenCalled();
      expect(await productState()).not.toBeNull();
      expect((await runState())?.pendingEcosystemDeleteKeys).toEqual([newerKey]);
    });

    it('cannot acknowledge or replace warnings for a newer publish sequence', async () => {
      await publishedFixture();
      await unpublish();
      const superseding: StatusPublisher = {
        name: 'superseding-sequence',
        async publish() {
          await StatusRunState.updateOne(
            { _id: STATUS_RUN_STATE_ID },
            {
              $inc: { seq: 1 },
              $set: { pendingEcosystemDeleteKeys: [productKey, newerKey], publishWarnings: ['newer-warning'] },
            }
          );
          return { written: 0, skipped: 0, deleted: 0 };
        },
      };
      await expect(run({}, { publishers: [...publishers(), superseding] })).rejects.toThrow(
        'sequence changed before deletion acknowledgement'
      );
      expect(deletedKeys()).toContain(objectKey);
      expect((await runState())?.pendingEcosystemDeleteKeys).toEqual([productKey, newerKey]);
      expect((await runState())?.publishWarnings).toEqual(['newer-warning']);
    });

    it.each(['before', 'after'] as const)(
      'still attempts independent stores when another publisher fails %s them',
      async order => {
        const store = await publishedFixture();
        await unpublish();
        const failure = new Error('independent publisher unavailable');
        const broken: StatusPublisher = {
          name: 'broken',
          publish: async () => {
            throw failure;
          },
        };
        const writes = publishers();
        await expect(
          run({}, { publishers: order === 'before' ? [broken, ...writes] : [...writes, broken] })
        ).rejects.toBe(failure);
        expect(deletedKeys()).toContain(objectKey);
        expect(store.objects.has(objectKey)).toBe(false);
        expect(await productState()).toBeNull();
        expect((await runState())?.pendingEcosystemDeleteKeys).toContain(productKey);
        advance(60_000);
        await run({}, { publishers: publishers() });
        expect((await runState())?.pendingEcosystemDeleteKeys ?? []).toEqual([]);
      }
    );

    it('retains intent with no writers and clears it after a Mongo-only delivery', async () => {
      await publishedFixture();
      await unpublish();
      await run({}, { publishers: [] });
      expect((await runState())?.pendingEcosystemDeleteKeys).toContain(productKey);
      expect(await productState()).not.toBeNull();
      expect(s3Send).not.toHaveBeenCalled();
      advance(60_000);
      await run({}, { publishers: [createMongoPublisher()] });
      expect(await productState()).toBeNull();
      expect((await runState())?.pendingEcosystemDeleteKeys ?? []).toEqual([]);
    });

    it('does not stage a journal update for an ordinary empty ecosystem tick', async () => {
      const originalUpdate = StatusRunState.updateOne.bind(StatusRunState);
      let staged = 0;
      const update = vi.spyOn(StatusRunState, 'updateOne').mockImplementation((...args) => {
        const query = originalUpdate(...args);
        if (journalUpdate(query.getUpdate(), '$set')) staged += 1;
        return query;
      });
      try {
        await run({}, { publishers: publishers() });
      } finally {
        update.mockRestore();
      }
      expect(staged).toBe(0);
    });
  });
});

describe('product probes', () => {
  const createProduct = (overrides: Record<string, unknown> = {}) =>
    StatusProduct.create({
      key: 'acme',
      publicSlug: 'acme',
      name: 'Acme',
      order: 0,
      lifecycle: 'published',
      hosting: 'external',
      monitoring: 'contract',
      egress: { checkUrl: 'https://status.acme.example/status', allowedHosts: ['acme.example'] },
      createdBy: 'a'.repeat(24),
      ...overrides,
    });

  it('runs a listed product under product:<key>, turns it major after two failing ticks and records its history', async () => {
    await createProduct();
    const checker = vi.fn(async () => ({ outcome: 'fail' as const, errorClass: 'http_500' }));
    const deps: TickDeps = { productCheckers: { contract: checker } };

    expect((await run({}, deps)).ran).toBe(true);
    expect(await StatusProbeState.findOne({ probeKey: 'product:acme' }).lean()).toMatchObject({
      componentKey: 'product:acme',
      state: 'operational',
      fails: 1,
    });
    advance(300_000);
    await run({ now }, deps);

    expect(checker).toHaveBeenCalledTimes(2);
    expect(await StatusProbeState.findOne({ probeKey: 'product:acme' }).lean()).toMatchObject({
      state: 'major_outage',
    });
    expect(await StatusProbeResult.countDocuments({ probeKey: 'product:acme', outcome: 'fail', tier: 'admin' })).toBe(
      2
    );
    expect(
      await StatusComponentInterval.findOne({ componentKey: 'product:acme' }).sort({ from: -1 }).lean()
    ).toMatchObject({ state: 'major_outage' });
  });

  it('holds the outage behind an unknown reading in the stored state, so the next fail stays major', async () => {
    await createProduct();
    const unknown = { outcome: 'skipped' as const, unknown: true, errorClass: 'schema_mismatch' };
    const fail = { outcome: 'fail' as const, errorClass: 'http_502' };
    const results = [fail, fail, unknown, fail];
    const deps: TickDeps = { productCheckers: { contract: vi.fn(async () => results.shift()!) } };
    const stored = () => StatusProbeState.findOne({ probeKey: 'product:acme' }).lean();

    await run({}, deps);
    for (let i = 0; i < 2; i += 1) {
      advance(300_000);
      await run({ now }, deps);
    }
    expect(await stored()).toMatchObject({ state: 'unknown', heldState: 'major_outage' });
    advance(300_000);
    await run({ now }, deps);
    const after = await stored();
    expect(after).toMatchObject({ state: 'major_outage' });
    expect(after?.heldState).toBeUndefined();
  });

  it('leaves a pending product alone and does not run a product again before it is due', async () => {
    await createProduct({ key: 'draft', publicSlug: 'draft', lifecycle: 'pending' });
    await createProduct();
    const checker = vi.fn(async () => ({ outcome: 'ok' as const }));
    const deps: TickDeps = { productCheckers: { contract: checker } };

    await run({}, deps);
    advance(60_000);
    await run({ now }, deps);

    expect(checker).toHaveBeenCalledTimes(1);
    expect(await StatusProbeState.exists({ probeKey: 'product:draft' })).toBeNull();
  });

  it('checks a contract product against a real status-kit handler with the default checker', async () => {
    await createProduct();
    let down = false;
    const handler = createStatusHandler({
      cacheMs: 0,
      checks: [{ name: 'api', critical: true, timeoutMs: 1000, run: () => (down ? 'down' : 'ok') }],
    });
    const deps: TickDeps = { productFetch: (url, init) => handler(new Request(url, init)) };

    await run({}, deps);
    expect(await StatusProbeResult.findOne({ probeKey: 'product:acme' }).lean()).toMatchObject({
      outcome: 'ok',
      statusCode: 200,
    });
    down = true;
    for (let tick = 0; tick < 2; tick += 1) {
      advance(300_000);
      await run({ now }, deps);
    }
    expect(await StatusProbeState.findOne({ probeKey: 'product:acme' }).lean()).toMatchObject({
      state: 'major_outage',
    });
  });

  it('publishes the child checks of a contract product and clears them on an unknown reading', async () => {
    await createProduct();
    const handler = createStatusHandler({
      cacheMs: 0,
      detailToken: 'detail-token',
      checks: [
        { name: 'queue', critical: false, timeoutMs: 1000, run: () => 'ok' },
        { name: 'api', critical: true, timeoutMs: 1000, run: () => 'ok' },
      ],
    });
    const deps: TickDeps = {
      productFetch: (url, init) => handler(new Request(url, init)),
      resolveProductToken: async () => 'detail-token',
    };
    await StatusProduct.updateOne({ key: 'acme' }, { $set: { 'egress.credentialRef': 'acme' } });

    await run({}, deps);
    const checks = [
      { name: 'api', state: 'operational' },
      { name: 'queue', state: 'operational' },
    ];
    expect(await StatusProbeState.findOne({ probeKey: 'product:acme' }).lean()).toMatchObject({ checks });
    const file = (await storedFile('ecosystem/products/acme.json')) as unknown as {
      product: { state: string; checks: unknown };
    } | null;
    expect(file?.product).toMatchObject({ state: 'operational', checks });

    advance(300_000);
    await run({ now }, { ...deps, resolveProductToken: async () => null });
    expect(await StatusProbeState.findOne({ probeKey: 'product:acme' }).lean()).toMatchObject({
      state: 'unknown',
      lastErrorClass: 'token_unavailable',
      checks: [],
    });
  });

  it('opens a separate auto-draft for an impaired product, apart from the hub draft of the same tick', async () => {
    await createProduct();
    outcomes['web-app'] = 'fail';
    const deps: TickDeps = {
      tickMode: 'manual',
      productCheckers: {
        contract: async () => ({ outcome: 'fail', errorClass: 'http_500', failImpact: 'major' }),
      },
    };

    const first = await run({}, deps);

    const drafts = await StatusIncident.find({ source: 'auto_draft' }).sort({ title: 1 }).lean();
    expect(drafts.map(draft => draft.components.map(c => c.componentKey))).toEqual([['product:acme'], ['web-app']]);
    expect(first).toMatchObject({ productProbesRun: 1, productDraftIncidentIds: [drafts[0].publicId] });
    expect(drafts[0]).toMatchObject({
      title: 'Investigating issues with Acme',
      published: false,
      detection: { probeKeys: ['product:acme'] },
    });

    advance(300_000);
    await run({ now }, deps);
    expect(await StatusIncident.countDocuments({ source: 'auto_draft' })).toBe(2);
  });

  const productDraft = () => StatusIncident.findOne({ 'components.componentKey': 'product:acme' }).lean();

  it('discards a product draft an hour after its product stops being probed', async () => {
    await createProduct();
    const deps: TickDeps = {
      tickMode: 'manual',
      productCheckers: { contract: async () => ({ outcome: 'fail', errorClass: 'http_500' }) },
    };
    await run({}, deps);
    expect(await productDraft()).toMatchObject({ published: false });

    await StatusProduct.updateOne({ key: 'acme' }, { $set: { retiredAt: now } });
    advance(60_000);
    await run({ now }, deps);
    expect((await productDraft())?.retracted).toBeUndefined();

    advance(61 * 60_000);
    await run({ now }, deps);
    expect((await productDraft())?.retracted).toMatchObject({ by: 'system' });
  });

  it('leaves a product draft alone while the product list cannot be loaded', async () => {
    await createProduct();
    const deps: TickDeps = {
      tickMode: 'manual',
      productCheckers: { contract: async () => ({ outcome: 'fail', errorClass: 'http_500' }) },
    };
    await run({}, deps);
    const find = vi.spyOn(StatusProduct, 'find').mockImplementation((() => {
      throw new Error('product load failed');
    }) as never);
    try {
      for (const step of [60_000, 61 * 60_000]) {
        advance(step);
        await run({ now }, deps);
      }
    } finally {
      find.mockRestore();
    }
    const draft = await productDraft();
    expect(draft?.retracted).toBeUndefined();
    expect(draft?.internalNotes.map(note => note.body)).not.toContain('auto_draft.recovered');
  });

  it('leaves a product draft alone while the product phase fails', async () => {
    await createProduct();
    await run(
      {},
      { tickMode: 'manual', productCheckers: { contract: async () => ({ outcome: 'fail', errorClass: 'http_500' }) } }
    );
    const failing: TickDeps = {
      tickMode: 'manual',
      productCheckers: new Proxy({} as NonNullable<TickDeps['productCheckers']>, {
        get: () => {
          throw new Error('product phase failed');
        },
      }),
    };
    let last: Awaited<ReturnType<typeof run>> | undefined;
    for (const step of [60_000, 61 * 60_000]) {
      advance(step);
      last = await run({ now }, failing);
    }
    expect(last).toMatchObject({
      warnings: expect.arrayContaining([expect.stringMatching(/^product_probes_failed:/)]),
    });
    const draft = await productDraft();
    expect(draft?.retracted).toBeUndefined();
    expect(draft?.internalNotes.map(note => note.body)).not.toContain('auto_draft.recovered');
  });
});

describe('external check ingest', () => {
  const downFile = (since: Date) => ({
    schemaVersion: STATUS_SCHEMA_VERSION,
    seq: 1,
    state: 'down',
    since: since.toISOString(),
    checkedAt: new Date(now.getTime() - 30_000).toISOString(),
  });
  const externalCatalog: CollectedStatusDefinitions = {
    components: [
      definition('web-app', { externallyMonitored: true, probeKeys: ['web-app.check', externalReachabilityProbe.key] }),
    ],
    probes: [probeFor('web-app'), externalReachabilityProbe],
    rejected: [],
  };
  const ageMetrics = (emitted: StatusMetricDatum[]) => emitted.filter(d => d.name === 'ExternalCheckAgeSeconds');

  it('records the reading, emits the file age and shows the reading to admins', async () => {
    const { emitted, sink } = metricSink();
    await run({}, { environment: environment({ readExternal: async () => downFile(T0) }), metrics: sink });

    expect(ageMetrics(emitted)).toEqual([{ name: 'ExternalCheckAgeSeconds', value: 30 }]);
    expect(await StatusExternalTransition.find({}).lean()).toMatchObject([{ state: 'down', at: T0 }]);
    expect((await runState())?.externalReading).toMatchObject({ state: 'down', seq: 1 });
  });

  it('reports a missing file as a stale age so the alarm fires before the watcher ever writes', async () => {
    const { emitted, sink } = metricSink();
    await run({}, { environment: environment({ readExternal: async () => null }), metrics: sink });
    expect(ageMetrics(emitted)).toEqual([{ name: 'ExternalCheckAgeSeconds', value: 86_400 }]);
    expect(await StatusExternalTransition.countDocuments()).toBe(0);
  });

  it('reports a failed read to admins, records nothing and reports a stale age', async () => {
    const { emitted, sink } = metricSink();
    const readExternal = async () => {
      throw new Error('denied');
    };
    await run({}, { environment: environment({ readExternal }), metrics: sink });

    expect(ageMetrics(emitted)).toEqual([{ name: 'ExternalCheckAgeSeconds', value: 86_400 }]);
    expect(await StatusExternalTransition.countDocuments()).toBe(0);
    expect((await runState())?.probeWarnings).toContain('external_read_failed:Error');
  });

  it('ignores a file from another schema version and does nothing where no watcher runs', async () => {
    const readExternal = async () => ({ ...downFile(T0), schemaVersion: STATUS_SCHEMA_VERSION + 1 });
    const mismatch = metricSink();
    await run({}, { environment: environment({ readExternal }), metrics: mismatch.sink });
    expect((await runState())?.probeWarnings).toContain('external_schema_mismatch');
    expect(ageMetrics(mismatch.emitted)).toEqual([{ name: 'ExternalCheckAgeSeconds', value: 86_400 }]);
    expect(await StatusExternalTransition.countDocuments()).toBe(0);

    await StatusRunState.deleteMany({});
    const { emitted, sink } = metricSink();
    await run({}, { metrics: sink });
    expect(ageMetrics(emitted)).toEqual([]);
    expect((await runState())?.externalReading).toBeUndefined();
  });

  it('leaves public state unchanged when only the external check says down', async () => {
    const publicFiles = async (external: boolean) => {
      await mongoose.connection.dropDatabase();
      now = T0;
      const { batches, publisher } = recordingPublisher();
      const readExternal = async () => (external ? downFile(new Date(T0.getTime() + 60_000)) : null);
      for (let tick = 0; tick < 12; tick += 1) {
        await run(
          {},
          {
            catalog: externalCatalog,
            environment: environment({ readExternal }),
            publishers: [createMongoPublisher(), publisher],
          }
        );
        advance(60_000);
      }
      const latest = (key: string) =>
        batches
          .flatMap(batch => batch.files)
          .filter(file => file.key === key)
          .at(-1);
      return { files: ['summary.json', 'status.json', 'uptime.json'].map(latest), batches: batches.length };
    };

    const withoutExternal = await publicFiles(false);
    const withExternalDown = await publicFiles(true);
    expect(await StatusExternalTransition.countDocuments({ state: 'down' })).toBe(1);
    expect(withoutExternal.files.every(file => file !== undefined)).toBe(true);
    expect(withExternalDown).toEqual(withoutExternal);
  });

  it('flips app.health on its first failure while the external check says down', async () => {
    const appHealthCatalog: CollectedStatusDefinitions = {
      components: [
        definition('web-app', {
          externallyMonitored: true,
          probeKeys: [APP_HEALTH_PROBE_KEY, externalReachabilityProbe.key],
        }),
      ],
      probes: [
        { ...probeFor('web-app', { fail: 3, recover: 5 }), key: APP_HEALTH_PROBE_KEY },
        externalReachabilityProbe,
      ],
      rejected: [],
    };
    const afterOneFailure = async (external: boolean) => {
      await mongoose.connection.dropDatabase();
      now = T0;
      outcomes['web-app'] = 'fail';
      const readExternal = async () => (external ? downFile(T0) : null);
      await run({}, { catalog: appHealthCatalog, environment: environment({ readExternal }) });
      const probe = await StatusProbeState.findOne({ probeKey: APP_HEALTH_PROBE_KEY }).lean();
      return { probeState: probe?.state, indicator: (await storedFile('status.json'))?.status.indicator };
    };

    expect(await afterOneFailure(false)).toEqual({ probeState: 'operational', indicator: 'none' });
    const withExternalDown = await afterOneFailure(true);
    expect(withExternalDown.probeState).toBe('major_outage');
    expect(withExternalDown.indicator).not.toBe('none');
  });
});

describe('provider key probes', () => {
  const ctx: DeriveContext = {
    selfHost: false,
    signInStrategies: [],
    integrations: [],
    modelBackends: ['openai'],
    billingConfigured: false,
    mediaConfigured: false,
    notificationsConfigured: false,
    mailProbed: false,
    filesProbed: false,
    agentQueueProbed: false,
    realtimeAlarmsProbed: false,
    probedSites: [],
    signInProviderProbed: false,
  };

  it('turns the derived provider row red for admins after two rejected key checks, leaving the public files alone', async () => {
    const catalog = { components: deriveCoreComponents(ctx), probes: deriveCoreProbes(ctx), rejected: [] };
    let status = 200;
    const check = vi.fn(async (): Promise<{ status: number } | null> => ({ status }));
    const env = environment({ probes: () => ({ ...probeEnvironment(), providerKeys: { check } }) });
    const tick = () => run({}, { catalog, environment: env });

    await tick();
    const healthy = await storedFile('summary.json');
    expect(await StatusProbeState.findOne({ probeKey: 'provider.openai' }).lean()).toMatchObject({
      componentKey: 'provider-openai',
      state: 'operational',
    });

    status = 401;
    advance(240_000);
    await tick();
    advance(240_000);
    await tick();

    expect(check).toHaveBeenCalledWith('openai', expect.anything());
    expect(await StatusProbeState.findOne({ probeKey: 'provider.openai' }).lean()).toMatchObject({
      state: 'partial_outage',
      lastErrorClass: 'key_rejected',
    });
    expect((await storedFile('summary.json'))?.components).toEqual(healthy?.components);

    check.mockResolvedValue(null);
    advance(240_000);
    await tick();
    expect(await StatusProbeState.findOne({ probeKey: 'provider.openai' }).lean()).toMatchObject({
      state: 'unknown',
      fails: 0,
      lastErrorClass: 'not_configured',
    });
    expect((await storedFile('summary.json'))?.components).toEqual(healthy?.components);
  });

  it('stores a never-configured provider as unknown and not configured', async () => {
    const catalog = { components: deriveCoreComponents(ctx), probes: deriveCoreProbes(ctx), rejected: [] };
    const env = environment({ probes: () => ({ ...probeEnvironment(), providerKeys: { check: async () => null } }) });
    await run({}, { catalog, environment: env });
    expect(await StatusProbeState.findOne({ probeKey: 'provider.openai' }).lean()).toMatchObject({
      state: 'unknown',
      lastErrorClass: 'not_configured',
    });
  });

  it('drops the stored error class when a later degraded result carries none', async () => {
    let result: ProbeResult = { outcome: 'fail', errorClass: 'key_rejected' };
    const probe: StatusProbe = {
      key: 'custom.classless',
      componentKey: 'provider-openai',
      tier: 'admin',
      intervalSec: 240,
      hysteresis: { fail: 1, recover: 1 },
      failImpact: 'partial',
      run: async () => result,
    };
    const catalog = { components: deriveCoreComponents(ctx), probes: [probe], rejected: [] };
    const tick = () => run({}, { catalog, environment: environment() });

    await tick();
    expect(await StatusProbeState.findOne({ probeKey: probe.key }).lean()).toMatchObject({
      lastErrorClass: 'key_rejected',
    });
    result = { outcome: 'degraded', latencyMs: 5_000 };
    advance(240_000);
    await tick();
    const stored = await StatusProbeState.findOne({ probeKey: probe.key }).lean();
    expect(stored?.state).toBe('degraded');
    expect(stored?.lastErrorClass).toBeUndefined();
  });
});

describe('status domain checks', () => {
  const createProduct = (statusDomains: Record<string, unknown>[]) =>
    StatusProduct.create({
      key: 'example-app',
      publicSlug: 'example-app',
      name: 'Example App',
      order: 1,
      lifecycle: 'published',
      hosting: 'external',
      monitoring: 'manual',
      dependsOn: [],
      sites: [],
      statusDomains,
      createdBy: 'admin-1',
    });
  const redirect = (headers: Record<string, string>) => async () => new Response(null, { status: 302, headers });
  const VERIFIED = {
    location: 'https://status.example.com/products/example-app',
    'x-b4m-status-product': 'example-app',
  };
  const withFetch = (vendorFetch: typeof fetch) =>
    environment({ probes: () => ({ ...probeEnvironment(), vendorFetch }) });
  const storedDomain = async () => (await StatusProduct.findOne({ key: 'example-app' }).lean())?.statusDomains?.[0];

  it('marks a domain that answers the contract verified', async () => {
    await createProduct([{ host: 'status.example.org', addedAt: T0 }]);

    await run({}, { environment: withFetch(redirect(VERIFIED)) });

    expect((await storedDomain())?.lastCheck).toMatchObject({ verified: true, redirectsHere: true });
    expect((await runState())?.probeWarnings ?? []).not.toContainEqual(expect.stringMatching(/^status_domain/));
  });

  it('warns with the reason when a listed domain stops redirecting', async () => {
    await createProduct([{ host: 'status.example.org', addedAt: T0 }]);

    await run({}, { environment: withFetch(async () => new Response('gone', { status: 404 })) });

    expect((await storedDomain())?.lastCheck).toMatchObject({
      verified: false,
      reason: 'not_redirect',
      redirectsHere: false,
    });
    expect((await runState())?.probeWarnings).toContain(
      'status_domain_unverified:example-app:status.example.org:not_redirect'
    );
  });

  it('warns while a removed domain still redirects here, even without the marker', async () => {
    await createProduct([{ host: 'status.example.org', addedAt: T0, removedAt: T0 }]);

    await run({}, { environment: withFetch(redirect({ location: VERIFIED.location })) });

    expect((await storedDomain())?.lastCheck).toMatchObject({ reason: 'missing_marker', redirectsHere: true });
    expect((await runState())?.probeWarnings).toContain(
      'status_domain_removed_redirecting:example-app:status.example.org'
    );
  });

  it('records an unreachable host without failing the tick', async () => {
    await createProduct([{ host: 'status.example.org', addedAt: T0 }]);

    const result = await run(
      {},
      {
        environment: withFetch(async () => {
          throw new Error('getaddrinfo ENOTFOUND');
        }),
      }
    );

    expect(result.ran).toBe(true);
    expect((await storedDomain())?.lastCheck).toMatchObject({ reason: 'unreachable', redirectsHere: false });
  });

  it('skips the checks when no hosted status site is configured', async () => {
    await createProduct([{ host: 'status.example.org', addedAt: T0 }]);
    const vendorFetch = vi.fn(redirect(VERIFIED));

    await run(
      {},
      {
        environment: environment({
          page: () => ({ ...PAGE, statusPageUrl: 'https://app.example.com/status' }),
          probes: () => ({ ...probeEnvironment(), vendorFetch }),
        }),
      }
    );

    expect(vendorFetch).not.toHaveBeenCalled();
    expect((await runState())?.probeWarnings).toContain('status_domains_skipped:no_status_site');
  });
});
