import { ConflictError, InternalServerError, NotFoundError, TooManyRequestsError } from '@bike4mind/common';
import {
  StatusComponent,
  StatusIncident,
  StatusProbeResult,
  StatusProbeState,
  StatusRunState,
  StatusSnapshot,
  STATUS_RUN_STATE_ID,
  type IStatusProbeResultDoc,
  type IStatusProbeStateDoc,
} from '@bike4mind/database';
import { statusTickMode } from '@bike4mind/server-utils/status/config';
import { createStatusEnvironment } from '@bike4mind/server-utils/status/environment';
import { MANUAL_COOLDOWN_MS, PROBE_LEASE_TTL_MS } from '@bike4mind/server-utils/status/leases';
import { noopMetricSink } from '@bike4mind/server-utils/status/metrics';
import { previewPublicSnapshot } from '@bike4mind/server-utils/status/preview';
import { overridesInForce } from '@bike4mind/server-utils/status/snapshot';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { canSeeSecurityDetail, publishAfterWrite, withoutStorageFields, type StatusRequest } from './shared';

const PROBE_RESULT_ROWS = 50;

/** Counts and freshness for the tab's header: cheap reads only, no probing and no publish. */
export async function getOverview(req: StatusRequest) {
  const now = new Date();
  const live = { retracted: { $exists: false } };
  // Drafts of a security-classified incident are counted only for readers who may see them.
  const draftScope = canSeeSecurityDetail(req) ? {} : { classification: { $ne: 'security' as const } };
  const [runState, summary, components, overrides, active, drafts, autoDrafts, scheduled] = await Promise.all([
    StatusRunState.findOne({ _id: STATUS_RUN_STATE_ID }).lean(),
    StatusSnapshot.findOne({ key: 'summary.json' })
      .select('seq generatedAt probesAsOf publishedAt publishError')
      .lean<{ seq: number; generatedAt: Date; probesAsOf: Date; publishedAt?: Date; publishError?: string }>(),
    StatusComponent.find({ retiredAt: { $exists: false } })
      .select('visibility monitoring')
      .lean<{ visibility: string; monitoring: string }[]>(),
    overridesInForce(now),
    StatusIncident.countDocuments({
      ...live,
      published: true,
      status: { $in: ['investigating', 'identified', 'monitoring'] },
    }),
    StatusIncident.countDocuments({ ...live, published: false, ...draftScope }),
    StatusIncident.countDocuments({ ...live, published: false, source: 'auto_draft', ...draftScope }),
    StatusIncident.countDocuments({ ...live, published: true, kind: 'maintenance', status: 'scheduled' }),
  ]);
  const tally = (field: 'visibility' | 'monitoring') =>
    components.reduce<Record<string, number>>(
      (counts, row) => ({ ...counts, [row[field]]: (counts[row[field]] ?? 0) + 1 }),
      {}
    );
  return {
    generatedAt: now,
    tickMode: statusTickMode(),
    run: runState
      ? {
          seq: runState.seq,
          probesAsOf: runState.probesAsOf ?? null,
          trigger: runState.lastTrigger ?? null,
          lastFinishedAt: runState.lastFinishedAt ?? null,
          lastError: runState.lastError ?? null,
          probeWarnings: runState.probeWarnings ?? [],
          publishWarnings: runState.publishWarnings ?? [],
        }
      : null,
    published: summary
      ? {
          seq: summary.seq,
          generatedAt: summary.generatedAt,
          publishedAt: summary.publishedAt ?? null,
          error: summary.publishError ?? null,
        }
      : null,
    incidents: { active, drafts, autoDrafts, scheduledMaintenance: scheduled },
    components: { total: components.length, byVisibility: tally('visibility'), byMonitoring: tally('monitoring') },
    overrides: overrides.map(override => withoutStorageFields(override)),
  };
}

const PROBE_KEY = /^[A-Za-z0-9._:-]{1,120}$/;

export async function getProbe(probeKey: string) {
  if (!PROBE_KEY.test(probeKey)) throw new NotFoundError('Probe not found');
  const [state, results] = await Promise.all([
    StatusProbeState.findOne({ probeKey }).lean<IStatusProbeStateDoc>(),
    StatusProbeResult.find({ probeKey }).sort({ at: -1 }).limit(PROBE_RESULT_ROWS).lean<IStatusProbeResultDoc[]>(),
  ]);
  if (!state && results.length === 0) throw new NotFoundError('Probe not found');
  return {
    state: state ? withoutStorageFields(state) : null,
    results: results.map(result => withoutStorageFields(result)),
  };
}

export async function getPreview() {
  const runtime = await createStatusEnvironment().publishRuntime();
  return previewPublicSnapshot(runtime);
}

const STATUS_PAGE_TARGET = { kind: 'system', id: 'status-page', displayName: 'Status page' } as const;

/** Publishes what is stored now under the publish lease, without probing. The row says who forced it. */
export async function publishSnapshotNow(req: StatusRequest) {
  const result = await publishAfterWrite();
  await recordAdminActionFromRequest(req, {
    action: 'status.snapshot.force_published',
    target: STATUS_PAGE_TARGET,
    summary: result.published ? 'Published the status page now' : 'Tried to publish the status page now',
    details: { published: result.published, ...(result.published ? {} : { error: result.error }) },
  });
  return result;
}

// Probes plus the publish wait (up to 10s) and capped rollups must finish inside the 60s web Lambda and origin timeouts.
const MANUAL_PROBE_BUDGET_MS = 20_000;
const MANUAL_MAX_ROLLUP_DAYS = 3;
const BUSY_RETRY_AFTER_SECONDS = Math.ceil(PROBE_LEASE_TTL_MS / 1000);
const MANUAL_COOLDOWN_SECONDS = Math.ceil(MANUAL_COOLDOWN_MS / 1000);

/**
 * Runs one manual status tick and waits for it. Only where no cron or worker ticks (statusTickMode manual).
 * Refusals throw: 409 when the mode or settings rule it out, 429 with `retryAfterSeconds` while a run holds the lease or cools down.
 * A run that throws partway (a failed publish or rollup) is audited and answers 500 with reason `run_failed`.
 */
export async function runChecksNow(req: StatusRequest) {
  const refuse = async (reason: string) =>
    recordAdminActionFromRequest(req, {
      action: 'status.probes.manual_run',
      target: STATUS_PAGE_TARGET,
      summary: 'Tried to run the status checks now',
      details: { ran: false, reason },
    });

  if (statusTickMode() === 'scheduled') {
    await refuse('manual_unavailable');
    throw new ConflictError('Checks run on a schedule here; a manual run is not available', {
      reason: 'manual_unavailable',
    });
  }

  const { runStatusTick } = await import('@bike4mind/server-utils/status/tick');
  let result: Awaited<ReturnType<typeof runStatusTick>>;
  try {
    result = await runStatusTick(
      {
        trigger: 'manual',
        actorId: String(req.user.id),
        now: new Date(),
        probeBudgetMs: MANUAL_PROBE_BUDGET_MS,
        maxRollupDays: MANUAL_MAX_ROLLUP_DAYS,
      },
      { metrics: noopMetricSink, notify: null }
    );
  } catch (error) {
    // The 500 below replaces this error, so log it here or its stack is lost.
    req.logger.error('[status] manual check run failed', error);
    const errorClass = error instanceof Error ? error.name : 'UnknownError';
    await recordAdminActionFromRequest(req, {
      action: 'status.probes.manual_run',
      target: STATUS_PAGE_TARGET,
      summary: 'Ran the status checks; the run failed before it finished',
      details: { ran: true, reason: 'run_failed', errorClass },
    });
    // The failed run keeps the manual cooldown it took with the lease, so a retry loop cannot hammer a failing publisher.
    throw new InternalServerError('The check run failed before it finished, so the public page may not have updated', {
      reason: 'run_failed',
      retryAfterSeconds: MANUAL_COOLDOWN_SECONDS,
    });
  }

  if (!result.ran) {
    await refuse(result.reason);
    if (result.reason === 'disabled') throw new ConflictError('The status page is disabled', { reason: 'disabled' });
    if (result.reason === 'manual_unavailable') {
      throw new ConflictError('Checks run on a schedule here; a manual run is not available', {
        reason: 'manual_unavailable',
      });
    }
    const retryAfterSeconds = result.retryAfterSeconds ?? BUSY_RETRY_AFTER_SECONDS;
    throw new TooManyRequestsError(
      result.reason === 'busy' ? 'A status check run is already in progress' : 'Status checks just ran',
      { reason: result.reason, retryAfterSeconds }
    );
  }

  await recordAdminActionFromRequest(req, {
    action: 'status.probes.manual_run',
    target: STATUS_PAGE_TARGET,
    summary: result.published ? 'Ran the status checks and published the page' : 'Ran the status checks',
    details: { ran: true, probesRun: result.probesRun, published: result.published },
  });
  return {
    ran: true as const,
    probesRun: result.probesRun,
    impairmentCount: result.impairmentCount,
    published: result.published,
    publishError: result.publishError ?? null,
    seq: result.seq,
    warningCount: result.warnings.length,
  };
}
