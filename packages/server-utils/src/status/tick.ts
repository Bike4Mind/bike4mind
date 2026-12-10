import type { UpdateQuery } from 'mongoose';
import type { ProbesTrigger, StatusComponentDoc } from '@bike4mind/common/status';
import { isHttpOrHttpsUrl, STATUS_SCHEMA_VERSION } from '@bike4mind/common/status';
import {
  StatusComponent,
  StatusDailyRollup,
  StatusProbeResult,
  StatusProbeState,
  StatusRunState,
  STATUS_PROBE_RESULT_RETENTION_DAYS,
  STATUS_RUN_STATE_ID,
  type IStatusProbeResultDoc,
  type IStatusRunStateDoc,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { runAutoDrafts, type AutoDraftNotifier } from './autoDraft';
import { reconcileBreakGlass, type BreakGlassSource } from './breakglass/reconcile';
import { syncCatalog } from './catalogSync';
import { statusSiteConfigured, statusTickMode } from './config';
import { isVendorProbe } from './componentState';
import { claimDirtyDays, planRollupDays, settleDirtyDays, type RollupPlan } from './dirtyDays';
import { loadListedProducts, productDraftStates, productIntervalEntries } from './ecosystem';
import {
  collectStatusDefinitions,
  type CollectedStatusDefinitions,
  type ExternalCheckFile,
  type ProbeContext,
  type ProbeResult,
  type StatusProbe,
} from './registry';
import type { StatusEnvironment } from './environment';
import { externalCheckAgeSeconds, ingestExternalReading } from './externalIngest';
import { resolveThresholds, stepProbeState, VENDOR_FEED_HYSTERESIS, type ProbeStateRecord } from './hysteresis';
import { recordComponentIntervals } from './intervals';
import {
  acquireProbeLease,
  acquirePublishLeaseWithWait,
  ensureRunState,
  holdsLease,
  newLeaseOwner,
  releaseLease,
} from './leases';
import { runMaintenanceMessages } from './maintenanceMessages';
import { pinnedProductFetch } from './probes/productContract';
import { createTokenResolver } from './productCredentials';
import { runProductProbePhase, type ProductCheckers, type ProductFetch } from './productProbes';
import { runStatusDomainChecks } from './statusDomains';
import {
  EXTERNAL_CHECK_MISSING_AGE_SECONDS,
  externalCheckAgeMetric,
  impairmentMetric,
  noopMetricSink,
  publishSucceededMetric,
  type StatusMetricSink,
} from './metrics';
import type { StatusPublisher } from './publish/types';
import { readExternalReachability } from './probes/externalInput';
import { recomputeDailyRollups } from './rollup';
import { effectiveScheduledAt, selectDueProbes, type TickMode } from './schedule';
import { buildComponentRuntimes, overridesInForce, publishSnapshotInLease } from './snapshot';
import { utcDayKey } from './uptime';

export const PROBE_TIMEOUT_MS = 10_000;
const STATUS_DOMAIN_TIMEOUT_MS = 5_000;
export const DEFAULT_PROBE_BUDGET_MS = 35_000;
const MAX_WARNINGS = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface TickInput {
  trigger: ProbesTrigger;
  /** Admin who started a manual run; stored admin-side only. */
  actorId?: string;
  /** The scheduled time: only probe due-ness and each probe's last scheduled run read it. */
  now: Date;
  /** One deadline for the run's probes from the lease on; each gets the smaller of its own cap and the time left. */
  probeBudgetMs?: number;
  /** Caps how many rollup days a manual run recomputes. */
  maxRollupDays?: number;
}

export interface TickDeps {
  environment?: StatusEnvironment;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  ownerId?: string;
  metrics?: StatusMetricSink;
  notify?: AutoDraftNotifier | null;
  /** Replaces the environment's publishers. */
  publishers?: readonly StatusPublisher[];
  /** Replaces the environment's break-glass source; null skips reconcile. */
  breakGlassSource?: BreakGlassSource | null;
  /** Replaces the catalog derived from the environment. */
  catalog?: CollectedStatusDefinitions;
  tickMode?: TickMode;
  siteConfigured?: boolean;
  /** Starts a timer and returns its canceller; tests replace it to drive timeouts. */
  startTimer?: (fire: () => void, ms: number) => () => void;
  publishWaitMs?: number;
  publishPollMs?: number;
  /** Replace the external product probes' fetch, detail-token lookup and per-mode checkers. */
  productFetch?: ProductFetch;
  resolveProductToken?: (credentialRef: string) => Promise<string | null>;
  productCheckers?: ProductCheckers;
}

export type TickResult =
  | { ran: false; reason: 'disabled' | 'busy' | 'cooldown' | 'manual_unavailable'; retryAfterSeconds?: number }
  | {
      ran: true;
      probesRun: number;
      productProbesRun: number;
      impairmentCount: number;
      autoDraftIncidentId: string | null;
      productDraftIncidentIds: string[];
      published: boolean;
      publishError?: 'busy' | 'failed' | 'skipped';
      seq: number | null;
      rollupsRecomputed: number;
      warnings: string[];
    };

type ProbeRunResult = ProbeResult & { rowId?: string; pageNotice?: 'offline' };
type StoredProbeState = ProbeStateRecord & { lastRowId?: string; pageNotice?: 'offline' };

const patchRunState = (update: UpdateQuery<IStatusRunStateDoc>) =>
  StatusRunState.updateOne({ _id: STATUS_RUN_STATE_ID }, update, { runValidators: true });

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const defaultStartTimer = (fire: () => void, ms: number) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};
const errorClass = (error: unknown) => (error instanceof Error ? error.name : 'UnknownError');

const OUTCOMES: readonly string[] = ['ok', 'degraded', 'fail', 'skipped'];
const isProbeResult = (value: unknown): value is ProbeRunResult =>
  typeof value === 'object' && value !== null && OUTCOMES.includes((value as { outcome?: unknown }).outcome as string);

/**
 * A probe that throws, hangs or answers with anything but a result becomes that probe's failed result,
 * except a hang cut short by the shared deadline, which is a skip.
 */
async function runOneProbe(
  probe: StatusProbe,
  base: Omit<ProbeContext, 'signal'>,
  timeoutMs: number,
  startTimer: (fire: () => void, ms: number) => () => void
): Promise<ProbeRunResult> {
  const controller = new AbortController();
  const shortened = timeoutMs < PROBE_TIMEOUT_MS;
  let cancelTimer: (() => void) | undefined;
  const timedOut = new Promise<ProbeRunResult>(resolve => {
    cancelTimer = startTimer(() => {
      controller.abort();
      resolve(shortened ? { outcome: 'skipped', errorClass: 'budget' } : { outcome: 'fail', errorClass: 'timeout' });
    }, timeoutMs);
  });
  const running = Promise.resolve().then(() => probe.run({ ...base, signal: controller.signal })) as Promise<unknown>;
  running.catch(() => undefined);
  try {
    const result = await Promise.race([running, timedOut]);
    return isProbeResult(result) ? result : { outcome: 'fail', errorClass: 'invalid_result' };
  } catch (error) {
    return { outcome: 'fail', errorClass: errorClass(error) };
  } finally {
    cancelTimer?.();
  }
}

const NOT_WRITTEN = ['_id', '__v', 'createdAt', 'updatedAt', 'lastRowId', 'pageNotice', 'lastRunScheduledAt'] as const;

/** The fields of a stepped record that go into `$set`; the rest are written by their own operators or kept as stored. */
function writableFields(record: StoredProbeState): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...record };
  for (const key of NOT_WRITTEN) delete fields[key];
  return fields;
}

interface ProbePhaseOutcome {
  probes: readonly StatusProbe[];
  probesRun: number;
  productProbesRun: number;
  impairmentCount: number;
  autoDraftIncidentId: string | null;
  productDraftIncidentIds: string[];
  warnings: string[];
  previousTickAt: Date | null;
  components: StatusComponentDoc[];
}

/** A reconcile failure is logged and surfaced as a publish warning; it never blocks the publish. */
async function reconcileBreakGlassSafely(
  source: BreakGlassSource | null,
  linkHosts: readonly string[],
  now: Date
): Promise<string[]> {
  if (!source) return [];
  try {
    await reconcileBreakGlass({ source, now, linkHosts: [...linkHosts] });
    return [];
  } catch (error) {
    Logger.error('[status] break-glass reconcile failed', { errorClass: errorClass(error) });
    return ['breakglass_reconcile_failed'];
  }
}

export async function runStatusTick(input: TickInput, deps: TickDeps = {}): Promise<TickResult> {
  const environment = deps.environment ?? (await import('./environment')).createStatusEnvironment();
  const settings = await environment.settings();
  if (!settings.enabled) return { ran: false, reason: 'disabled' };

  const mode: TickMode = deps.tickMode ?? statusTickMode();
  if (input.trigger === 'manual' && mode === 'scheduled') return { ran: false, reason: 'manual_unavailable' };

  const clock = deps.clock ?? (() => new Date());
  const owner = deps.ownerId ?? newLeaseOwner();
  await ensureRunState();
  const startedAt = clock();
  const lease = await acquireProbeLease(owner, startedAt, { trigger: input.trigger, actorId: input.actorId });
  if (!lease.ok) return { ran: false, reason: lease.reason, retryAfterSeconds: lease.retryAfterSeconds };

  const previousTickAt = lease.state.lastStartedAt ?? null;
  let phase: ProbePhaseOutcome;
  try {
    const marked = planRollupDays({ now: startedAt, dirtyDays: [], previousTickAt, lastTodayRollupAt: null }).marked;
    await patchRunState({
      $max: { lastStartedAt: startedAt },
      ...(marked.length > 0 ? { $addToSet: { dirtyDays: { $each: marked } } } : {}),
    });
    phase = await runProbePhase({
      input,
      deps,
      environment,
      settings,
      clock,
      mode,
      owner,
      startedAt,
      previousTickAt,
      maintenanceCheckedAt: lease.state.maintenanceCheckedAt ?? null,
    });
  } catch (error) {
    await recordRunError(error);
    throw error;
  } finally {
    await releaseLease('probeLease', owner);
  }

  const warnings = [...phase.warnings];
  let published = false;
  let publishError: 'busy' | 'failed' | 'skipped' | undefined;
  let seq: number | null = null;
  let failure: unknown = null;

  const page = environment.page();
  if (!isHttpOrHttpsUrl(page.appUrl)) {
    publishError = 'skipped';
    await patchRunState({ $set: { publishWarnings: ['publish_skipped:app_url_invalid'] } });
  } else {
    const held = await acquirePublishLeaseWithWait(owner, {
      clock,
      sleep: deps.sleep ?? defaultSleep,
      waitMs: deps.publishWaitMs,
      pollMs: deps.publishPollMs,
    });
    if (!held) {
      publishError = 'busy';
    } else {
      try {
        // Before the build, so the incidents it applies and the bumped breakglassAppliedSeq ship in this publish.
        const breakGlassWarnings = await reconcileBreakGlassSafely(
          deps.breakGlassSource !== undefined ? deps.breakGlassSource : environment.breakGlassSource(),
          page.linkHosts,
          clock()
        );
        const result = await publishSnapshotInLease(
          {
            clock,
            publishers: deps.publishers ?? environment.publishers(),
            page,
            probes: phase.probes,
          },
          { warnings: breakGlassWarnings }
        );
        published = true;
        seq = result.seq;
        await emit(deps.metrics, [publishSucceededMetric()]);
      } catch (error) {
        publishError = 'failed';
        failure = error;
        Logger.error('[status] publish failed', { errorClass: errorClass(error) });
      } finally {
        await releaseLease('publishLease', owner);
      }
    }
  }

  const rollups = await recomputeRollups({
    phase,
    now: clock(),
    maxDays: input.maxRollupDays,
    warnings,
  }).catch(error => {
    Logger.error('[status] rollup recompute failed', { errorClass: errorClass(error) });
    failure ??= error;
    return 0;
  });

  const kept = warnings.slice(-MAX_WARNINGS);
  await patchRunState({
    $set: { probeWarnings: kept },
    ...(failure === null
      ? { $unset: { lastError: '' } }
      : { $set: { probeWarnings: kept, lastError: errorClass(failure) } }),
  });
  if (failure !== null) throw failure;

  return {
    ran: true,
    probesRun: phase.probesRun,
    productProbesRun: phase.productProbesRun,
    impairmentCount: phase.impairmentCount,
    autoDraftIncidentId: phase.autoDraftIncidentId,
    productDraftIncidentIds: phase.productDraftIncidentIds,
    published,
    ...(publishError ? { publishError } : {}),
    seq,
    rollupsRecomputed: rollups,
    warnings: kept,
  };
}

async function recordRunError(error: unknown): Promise<void> {
  await patchRunState({ $set: { lastError: errorClass(error) } }).catch(() => undefined);
}

async function emit(sink: StatusMetricSink | undefined, data: Parameters<StatusMetricSink>[0]): Promise<void> {
  try {
    await (sink ?? noopMetricSink)(data);
  } catch (error) {
    Logger.warn('[status] metric emit failed', { errorClass: errorClass(error) });
  }
}

/** A read failure skips ingest for this tick rather than recording an outage nobody observed. */
async function readExternalFile(
  environment: StatusEnvironment,
  warnings: string[]
): Promise<{ file: ExternalCheckFile | null; ingest: boolean }> {
  if (!environment.readExternal) return { file: null, ingest: false };
  try {
    const file = await environment.readExternal();
    if (file && file.schemaVersion !== STATUS_SCHEMA_VERSION) {
      warnings.push('external_schema_mismatch');
      return { file: null, ingest: true };
    }
    return { file, ingest: true };
  } catch (error) {
    warnings.push(`external_read_failed:${errorClass(error)}`);
    return { file: null, ingest: false };
  }
}

async function ingestExternal(file: ExternalCheckFile | null, now: Date, warnings: string[]): Promise<void> {
  try {
    const result = await ingestExternalReading(file, now);
    warnings.push(...result.warnings);
  } catch (error) {
    Logger.warn('[status] external ingest failed', { errorClass: errorClass(error) });
    warnings.push(`external_ingest_failed:${errorClass(error)}`);
  }
}

async function runProbePhase(args: {
  input: TickInput;
  deps: TickDeps;
  environment: StatusEnvironment;
  settings: Awaited<ReturnType<StatusEnvironment['settings']>>;
  clock: () => Date;
  mode: TickMode;
  owner: string;
  startedAt: Date;
  previousTickAt: Date | null;
  maintenanceCheckedAt: Date | null;
}): Promise<ProbePhaseOutcome> {
  const { input, deps, environment, settings, clock, mode, owner, startedAt, previousTickAt, maintenanceCheckedAt } =
    args;
  const sleep = deps.sleep ?? defaultSleep;
  const catalog = deps.catalog ?? collectStatusDefinitions(await environment.deriveContext());
  const warnings: string[] = catalog.rejected.map(r => `rejected_definition:${r.contributorId}:${r.key}`);

  const sync = await syncCatalog(catalog.components, clock());
  warnings.push(...sync.warnings);
  const components = await StatusComponent.find({ retiredAt: { $exists: false } }).lean<StatusComponentDoc[]>();
  const componentByKey = new Map(components.map(component => [component.key, component]));

  const stateDocs = await StatusProbeState.find({}).lean<StoredProbeState[]>();
  const states = new Map<string, StoredProbeState>(stateDocs.map(doc => [doc.probeKey, doc]));
  const rowIds = new Map(stateDocs.flatMap(doc => (doc.lastRowId ? [[doc.probeKey, doc.lastRowId] as const] : [])));

  const scheduledAt = effectiveScheduledAt(mode, null, input.now);
  const due = selectDueProbes(catalog.probes, states, scheduledAt);

  const deadline = startedAt.getTime() + (input.probeBudgetMs ?? DEFAULT_PROBE_BUDGET_MS);
  const startTimer = deps.startTimer ?? defaultStartTimer;
  const probeEnv = environment.probes();
  const external = await readExternalFile(environment, warnings);
  const externalDown = readExternalReachability(external.file, clock().getTime()) === 'down';
  const base: Omit<ProbeContext, 'signal'> = {
    fetch: probeEnv.fetch,
    vendorFetch: probeEnv.vendorFetch,
    nowMs: () => clock().getTime(),
    sleep,
    appHealthUrl: probeEnv.appHealthUrl,
    chatCompletionBaseUrl: probeEnv.chatCompletionBaseUrl,
    wsGatewayHealthUrl: probeEnv.wsGatewayHealthUrl,
    serverStatus: settings.serverStatus,
    vendorFeedsEnabled: settings.vendorFeedsEnabled,
    integrationHealth: {
      latest: name => probeEnv.latestIntegrationHealth(name),
      lastSeenRowId: name => rowIds.get(`integration.${name}`) ?? null,
    },
    external: external.file,
    mail: probeEnv.mail,
    generationJobs: probeEnv.generationJobs,
    files: probeEnv.files,
    agentQueue: probeEnv.agentQueue,
    realtimeAlarms: probeEnv.realtimeAlarms,
    sites: probeEnv.sites,
    oidcDiscoveryUrl: probeEnv.oidcDiscoveryUrl,
    providerKeys: probeEnv.providerKeys,
  };

  let productsLoaded = true;
  const productsLoad = loadListedProducts().catch(error => {
    productsLoaded = false;
    warnings.push(`ecosystem_history_skipped:${errorClass(error)}`);
    return [];
  });
  const productRun = productsLoad
    .then(products =>
      runProductProbePhase({
        products,
        states,
        checkers: deps.productCheckers,
        fetch: deps.productFetch ?? pinnedProductFetch,
        resolveToken: deps.resolveProductToken ?? createTokenResolver(),
        clock,
        startTimer,
        deadline,
        timeoutCapMs: PROBE_TIMEOUT_MS,
        scheduledAt,
        mode,
        warnings,
      })
    )
    .catch(error => {
      warnings.push(`product_probes_failed:${errorClass(error)}`);
      return null;
    });

  const timeoutMs = Math.min(PROBE_TIMEOUT_MS, deadline - clock().getTime());
  const results: (ProbeRunResult | null)[] = await Promise.all(
    due.map(probe => (timeoutMs > 0 ? runOneProbe(probe, base, timeoutMs, startTimer) : null))
  );
  const finishedAt = clock();

  const stored: Parameters<typeof StatusProbeState.bulkWrite>[0] = [];
  const resultRows: IStatusProbeResultDoc[] = [];
  let probesRun = 0;
  let evaluated = 0;
  due.forEach((probe, index) => {
    const result = results[index];
    if (result === null) {
      warnings.push(`probe_not_run:${probe.key}:budget_exhausted`);
      return;
    }
    probesRun += 1;
    const component = componentByKey.get(probe.componentKey);
    const thresholds = isVendorProbe(probe)
      ? VENDOR_FEED_HYSTERESIS
      : resolveThresholds({
          probe,
          componentOverride: component?.hysteresis,
          manualMode: mode === 'manual',
          externalDown,
        });
    const record: StoredProbeState = stepProbeState(states.get(probe.key) ?? null, result, {
      ...(isVendorProbe(probe) ? { kind: 'vendorFeed' as const } : {}),
      ...(probe.skipMeansUnconfigured ? { skipMeansUnconfigured: true } : {}),
      probeKey: probe.key,
      componentKey: probe.componentKey,
      failImpact: probe.failImpact,
      thresholds,
      resultAt: finishedAt,
      scheduledAt,
    });

    const previous = states.get(probe.key);
    const updatesNotice = probe.key === 'server.status' && (result.outcome === 'ok' || result.outcome === 'degraded');
    const pageNotice = updatesNotice ? (result.pageNotice ?? null) : (states.get(probe.key)?.pageNotice ?? null);
    const lastRowId = result.rowId ?? states.get(probe.key)?.lastRowId;
    const next: StoredProbeState = { ...record };
    delete next.pageNotice;
    delete next.lastRowId;
    states.set(probe.key, { ...next, ...(lastRowId ? { lastRowId } : {}), ...(pageNotice ? { pageNotice } : {}) });

    if (result.outcome === 'skipped' && result.errorClass === 'budget')
      warnings.push(`probe_skipped:${probe.key}:budget`);
    if (result.outcome !== 'skipped') evaluated += 1;

    const { lastErrorClass } = record;
    const fields = {
      ...writableFields(record),
      ...(lastErrorClass === undefined ? {} : { lastErrorClass }),
      ...(result.rowId ? { lastRowId: result.rowId } : {}),
      ...(updatesNotice && pageNotice ? { pageNotice } : {}),
    };
    const lastRunScheduledAt = record.lastRunScheduledAt;
    stored.push(
      previous
        ? {
            updateOne: {
              filter: { probeKey: probe.key, lastResultAt: { $not: { $gt: finishedAt } } },
              update: {
                $set: fields,
                $max: { lastRunScheduledAt },
                ...(lastErrorClass === undefined || (updatesNotice && !pageNotice)
                  ? {
                      $unset: {
                        ...(lastErrorClass === undefined ? { lastErrorClass: '' } : {}),
                        ...(updatesNotice && !pageNotice ? { pageNotice: '' } : {}),
                      },
                    }
                  : {}),
              },
            },
          }
        : {
            updateOne: {
              filter: { probeKey: probe.key },
              update: { $setOnInsert: fields, $max: { lastRunScheduledAt } },
              upsert: true,
            },
          }
    );
    if (result.outcome !== 'skipped') {
      resultRows.push({
        probeKey: probe.key,
        componentKey: probe.componentKey,
        tier: probe.tier,
        at: finishedAt,
        scheduledAt,
        outcome: result.outcome,
        ...(result.latencyMs === undefined ? {} : { latencyMs: result.latencyMs }),
        ...(result.statusCode === undefined ? {} : { statusCode: result.statusCode }),
        ...(result.errorClass === undefined ? {} : { errorClass: result.errorClass }),
        ...(result.errorDetail === undefined ? {} : { errorDetail: result.errorDetail.slice(0, 500) }),
        expiresAt: new Date(finishedAt.getTime() + STATUS_PROBE_RESULT_RETENTION_DAYS * DAY_MS),
      });
    }
  });
  if (stored.length > 0) await StatusProbeState.bulkWrite(stored, { ordered: false });
  if (resultRows.length > 0) await StatusProbeResult.insertMany(resultRows, { ordered: false });
  const productPhase = await productRun;
  if (productPhase) {
    for (const [probeKey, record] of productPhase.records) states.set(probeKey, record);
    if (productPhase.ops.length > 0) await StatusProbeState.bulkWrite(productPhase.ops, { ordered: false });
    if (productPhase.rows.length > 0) await StatusProbeResult.insertMany(productPhase.rows, { ordered: false });
  }
  if (environment.readExternal) {
    const ageSeconds = externalCheckAgeSeconds(external.file, finishedAt) ?? EXTERNAL_CHECK_MISSING_AGE_SECONDS;
    await emit(deps.metrics, [externalCheckAgeMetric(ageSeconds)]);
  }
  if (external.ingest) await ingestExternal(external.file, finishedAt, warnings);
  warnings.push(
    ...(await runStatusDomainChecks({
      fetch: probeEnv.vendorFetch,
      statusPage: environment.page().statusPageUrl,
      timeoutMs: Math.min(STATUS_DOMAIN_TIMEOUT_MS, deadline - clock().getTime()),
      now: clock,
    }).catch(error => [`status_domains_failed:${errorClass(error)}`]))
  );

  const now = finishedAt;
  const overrides = await overridesInForce(now);
  const runtimes = buildComponentRuntimes({ components, probes: catalog.probes, states, overrides, now });
  const products = await productsLoad;
  await recordComponentIntervals(
    [
      ...runtimes.map(runtime => ({
        componentKey: runtime.component.key,
        monitoring: runtime.component.monitoring,
        state: runtime.automaticState,
      })),
      ...productIntervalEntries(products, runtimes, productPhase?.views),
    ],
    now
  );

  const drafts = await runAutoDrafts(
    {
      now,
      runtimes,
      probes: catalog.probes,
      probeStates: states,
      // A failed load or product phase leaves no reading at all, so the product drafts are not judged this tick.
      products: productsLoaded && productPhase ? productDraftStates(products, productPhase.views) : undefined,
    },
    {
      notify: deps.notify,
      siteConfigured: deps.siteConfigured ?? statusSiteConfigured(process.env, environment.page().appUrl),
      confirmLease: () => holdsLease('probeLease', owner, clock()),
    }
  );
  await emit(deps.metrics, [impairmentMetric(drafts.impairmentCount)]);

  const scheduled = input.trigger === 'scheduled';
  const maintenance = await runMaintenanceMessages(now, { since: scheduled ? maintenanceCheckedAt : null });
  warnings.push(...maintenance.warnings);
  if (scheduled) await patchRunState({ $max: { maintenanceCheckedAt: now } });

  // Guarded so a run that outlived its lease cannot move probesAsOf (and its trigger) backwards.
  if (evaluated > 0) {
    await StatusRunState.updateOne(
      { _id: STATUS_RUN_STATE_ID, probesAsOf: { $not: { $gt: finishedAt } } },
      { $set: { probesAsOf: finishedAt, lastTrigger: input.trigger } },
      { runValidators: true }
    );
  }
  const kept = warnings.slice(-MAX_WARNINGS);
  await patchRunState({
    $set: { probeWarnings: kept },
    $max: { lastFinishedAt: finishedAt, ...(scheduled ? { lastScheduledFinishedAt: finishedAt } : {}) },
  });

  return {
    probes: catalog.probes,
    probesRun,
    productProbesRun: productPhase?.probesRun ?? 0,
    impairmentCount: drafts.impairmentCount,
    autoDraftIncidentId: drafts.createdIncidentId,
    productDraftIncidentIds: drafts.createdProductIncidentIds,
    warnings: kept,
    previousTickAt,
    components,
  };
}

async function newestTodayRollupAt(components: readonly StatusComponentDoc[], today: string): Promise<Date | null> {
  const probed = components.filter(component => component.monitoring === 'probed').map(component => component.key);
  if (probed.length === 0) return null;
  const row = await StatusDailyRollup.findOne({ componentKey: { $in: probed }, day: today })
    .sort({ computedAt: -1 })
    .select('computedAt')
    .lean<{ computedAt: Date } | null>();
  return row?.computedAt ?? null;
}

/**
 * Runs after the publish lease is released. The day set is claimed before any input is loaded, so an
 * incident edit that lands while the recompute runs re-marks its day and is picked up next tick.
 */
async function recomputeRollups(args: {
  phase: ProbePhaseOutcome;
  now: Date;
  maxDays?: number;
  warnings: string[];
}): Promise<number> {
  const { phase, now, maxDays, warnings } = args;
  const runState = await StatusRunState.findById(STATUS_RUN_STATE_ID)
    .select('dirtyDays')
    .lean<Pick<IStatusRunStateDoc, 'dirtyDays'>>();
  const planned = planRollupDays({
    now,
    dirtyDays: runState?.dirtyDays ?? [],
    previousTickAt: phase.previousTickAt,
    lastTodayRollupAt: await newestTodayRollupAt(phase.components, utcDayKey(now)),
  });
  const plan: RollupPlan =
    maxDays === undefined ? planned : { ...planned, days: planned.days.slice(0, Math.max(0, maxDays)) };

  const claim = claimDirtyDays(plan);
  if (claim.add.length > 0) await patchRunState({ $addToSet: { dirtyDays: { $each: claim.add } } });
  if (claim.pull.length > 0) await patchRunState({ $pull: { dirtyDays: { $in: claim.pull } } });
  if (plan.days.length === 0) return 0;

  const result = await recomputeDailyRollups(phase.components, plan.days, now);
  const settle = settleDirtyDays(plan, result.failedDays);
  if (settle.pull.length > 0) await patchRunState({ $pull: { dirtyDays: { $in: settle.pull } } });

  warnings.push(
    ...result.failures
      .slice(0, 10)
      .map(failure => `rollup_failed:${failure.componentKey}:${failure.day}:${failure.errorClass}`)
  );
  return result.recomputed;
}
